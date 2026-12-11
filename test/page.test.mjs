/**
 * Structure tests for the Settings page: what it renders, what each control
 * says, when it is disabled, and which Host call a press makes.
 *
 * These run the real `client.js` through `test/harness-view.mjs`, so a page that
 * would show a broken label, an always-disabled Save, or a destructive action
 * without a confirmation fails here rather than in the browser. Layout, CSS and
 * focus behaviour are outside what this can see.
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { loadBundle, textOf, button, byRole, elementsOf, press, type } from './harness-view.mjs'

/** The account list the stub Host returns. */
const ACCOUNTS = [
  { org: 'ExampleOrg', hasToken: true },
  { org: 'SecondOrg', hasToken: true },
]

/** A settled reading for one account. */
const snapshotOf = (overrides = {}) => ({
  org: 'ExampleOrg',
  credits: {
    used: 5546.55, total: 7166, remaining: 1396.52, freeze: 222.93, actual: 5769.48, percent: 80.51,
  },
  dev: { used: 1163.574, total: 17600, freeze: 21.001, actual: 1184.575, remaining: 16415.425 },
  ci: { used: 109.054, total: 160, freeze: 0, actual: 109.054, remaining: 50.946 },
  ...overrides,
})

/** The two results a healthy stub read reports. */
const RESULTS = [
  { org: 'ExampleOrg', ok: true, snapshot: snapshotOf() },
  {
    org: 'SecondOrg', ok: true,
    snapshot: snapshotOf({
      org: 'SecondOrg',
      credits: {
        used: 0, total: 7166, remaining: 6920.48, freeze: 245.52, actual: 245.52, percent: 3.426,
      },
      dev: { used: 0.171, total: 17600, freeze: 0, actual: 0.171, remaining: 17599.829 },
      ci: { used: 0.466, total: 160, freeze: 0, actual: 0.466, remaining: 159.534 },
    }),
  },
]

/**
 * Build a Host stub that answers a read with the given accounts and results.
 * @param {{ accounts?: unknown[], results?: unknown[], readFail?: string }} [options] - what to answer.
 * @returns {(body: Record<string, any>) => Promise<Record<string, any>>} the stub.
 */
const hostStub = (options = {}) => async body => {
  const accounts = options.accounts ?? ACCOUNTS
  if (body.op === 'read') {
    if (options.readFail !== undefined) return { ok: false, code: options.readFail }
    return { ok: true, readAt: Date.UTC(2026, 10, 29, 8, 0, 0), accounts, results: options.results ?? RESULTS }
  }
  if (body.op === 'save') return { ok: true, org: body.org || 'ExampleOrg', accounts }
  if (body.op === 'remove') return { ok: true, accounts: accounts.filter(entry => entry.org !== body.org) }
  return { ok: false, code: 'unknown-operation' }
}

/**
 * Load the page and render it, settling the mount read.
 * @param {(body: Record<string, any>) => Promise<Record<string, any>>} [respond] - Host stub.
 * @returns {Promise<{ tree: unknown, calls: Array<Record<string, any>>, rerender: () => Promise<unknown> }>} the settled page.
 */
async function mountPage(respond = hostStub()) {
  const { section, runtime, calls, injected } = await loadBundle(respond)
  // The shell binds the translator from the registered inject face, so render
  // with that face rather than a stand-in: these assertions read real copy.
  const rerender = () => runtime.mount(section, injected)
  const tree = await rerender()
  return { tree, calls, rerender }
}

/**
 * @param {unknown} tree - expanded tree.
 * @param {string} org - the organization the card carries.
 * @returns {Record<string, any> | undefined} that card.
 */
const cardOf = (tree, org) => elementsOf(tree).find(element => element.props['data-org'] === org)

/** @param {unknown} tree - expanded tree. @returns {Array<Record<string, any>>} the inputs of a subtree. */
const inputsOf = tree => elementsOf(tree).filter(element => element.type === 'input')

test('the page renders one card per account, titled by its organization', async () => {
  const { tree } = await mountPage()
  const cards = elementsOf(tree).filter(element => element.props['data-org'] !== undefined)
  assert.deepEqual(cards.map(card => card.props['data-org']), ['ExampleOrg', 'SecondOrg'])
  assert.ok(textOf(cards[0]).includes('ExampleOrg'))
  assert.ok(textOf(cards[1]).includes('SecondOrg'))
})

test('a card states the whole allowance on one line, the bar naming its own reading', async () => {
  const { tree } = await mountPage()
  const text = textOf(cardOf(tree, 'ExampleOrg')).join(' ')
  // One row, in one order, and every figure named once: what is gone (已用 plus
  // 冻结), the whole (总额度), and what is left.
  assert.match(text, /已用\s*5,?546\.55/, text)
  assert.match(text, /冻结\s*222\.93/, text)
  assert.match(text, /总额度\s*7,?166/, text)
  assert.match(text, /剩余\s*1,?396\.52/, text)
  assert.match(text, /80\.5%/, text)
  assert.doesNotMatch(text, /结算中/)
  // The one figure the row does not print is the actual usage: it is named by
  // the bar instead, so the same amount is never labelled twice.
  assert.equal((text.match(/实际用量/g) ?? []).length, 1, text)
})

test('the percentage on a card is the actual share, not the booked one', async () => {
  const { tree } = await mountPage()
  const card = cardOf(tree, 'ExampleOrg')
  const text = textOf(card).join(' ')
  // 5,546.55 / 7,166 = 77.4%; 5,769.48 / 7,166 = 80.5%. Only the latter is
  // shown, so the number beside the bar always matches the bar.
  assert.doesNotMatch(text, /77\.4%/, text)
  const bar = elementsOf(card).find(element => element.props.role === 'progressbar')
  assert.ok(bar, 'the card has no usage bar')
  assert.equal(bar.props['aria-valuetext'], '80.5%', String(bar.props['aria-valuetext']))
  assert.equal(bar.props['aria-valuenow'], 81, String(bar.props['aria-valuenow']))
  // The bar says which reading it draws, so it cannot be taken for 已用.
  assert.match(bar.props['aria-label'], /实际用量/, String(bar.props['aria-label']))
})

test('a card with nothing frozen states one used figure and no frozen chip', async () => {
  // With no freeze the booked and actual figures are the same amount, so the row
  // prints it once: a 冻结 label would announce nothing was frozen.
  const { tree } = await mountPage(hostStub({
    results: [{
      org: 'ExampleOrg', ok: true,
      snapshot: snapshotOf({
        credits: {
          used: 10, total: 100, remaining: 90, freeze: 0, actual: 10, percent: 10,
        },
      }),
    }],
  }))
  const text = textOf(cardOf(tree, 'ExampleOrg')).join(' ')
  assert.match(text, /已用\s*10/, text)
  assert.equal(/冻结/.test(text), false, `a zero freeze was named: ${text}`)
  assert.match(text, /总额度\s*100/, text)
  assert.match(text, /剩余\s*90/, text)
  assert.match(text, /10%/, text)
})

test('a card reports numbers and never judges them with a status word', async () => {
  const { tree } = await mountPage()
  const text = textOf(tree).join(' ')
  for (const word of ['正常', '偏高', '接近上限', '用量在途', '未开通额度', '尚未读取']) {
    assert.equal(text.includes(word), false, `the page still says "${word}"`)
  }
  // The reading itself is still there; only the verdict is gone.
  assert.match(text, /已用/)
  assert.match(text, /80\.5%/)
})

test('an account whose credits are all frozen still shows its numbers', async () => {
  // booked 0 with credits frozen is a real reading, not an error and not a
  // state: the card shows it the same way it shows any other reading.
  const { tree } = await mountPage()
  const text = textOf(cardOf(tree, 'SecondOrg')).join(' ')
  assert.match(text, /已用\s*0/, text)
  assert.match(text, /总额度\s*7,?166/, text)
  assert.match(text, /冻结\s*245\.52/, text)
  // Nothing is booked, yet 3.4% of the allowance is gone — the bar says so.
  assert.match(text, /3\.4%/, text)
  assert.match(text, /剩余\s*6,?920\.48/, text)
})

test('dev and CI core-hours read the actual amount, frozen time included', async () => {
  const { tree } = await mountPage()
  const text = textOf(cardOf(tree, 'ExampleOrg')).join(' ')
  // 1,163.574 booked + 21.001 frozen = 1,184.575 dev core-hours; CI is all
  // booked. Both are printed against their allowance, not against the whole.
  assert.match(text, /开发核时\s*1,?184\.58\s*\/\s*17,?600/, text)
  assert.match(text, /CI 核时\s*109\.05\s*\/\s*160/, text)
  // The booked figures must not be what the row prints: 1,163.57 is not shown.
  assert.doesNotMatch(text, /1,?163\.57/, text)
})

test('a failed account carries its own reason and a retry, and the others still report', async () => {
  const { tree } = await mountPage(hostStub({
    results: [
      { org: 'ExampleOrg', ok: false, code: 'forbidden', readAt: Date.now() },
      { org: 'SecondOrg', ok: true, snapshot: snapshotOf({ org: 'SecondOrg' }) },
    ],
  }))
  const failed = cardOf(tree, 'ExampleOrg')
  assert.ok(textOf(failed).join(' ').includes('令牌无效或无权读取该组织额度'), textOf(failed).join(' '))
  assert.ok(button(failed, '重试'), 'a failed card offers no retry')
  assert.equal(button(cardOf(tree, 'SecondOrg'), '重试'), undefined)
})

test('a failed first read says the list could not be read and offers a retry', async () => {
  const { tree } = await mountPage(hostStub({ readFail: 'network' }))
  assert.ok(textOf(tree).includes('无法读取账号列表'))
  assert.ok(button(tree, '重试'))
})

test('the page title stands alone and the list actions live in the totals card', async () => {
  const { tree } = await mountPage()
  const page = elementsOf(tree).find(element => element.props.role === 'region')
  const head = page.children.find(child => child !== null && String(child.props?.className).includes('cbcr-head'))
  assert.ok(head, 'the page has no title block')
  assert.deepEqual(textOf(head), ['CNB 额度'], 'the title row carries more than the title')
  // The count and the two page actions belong to the list, so they are inside
  // its own head rather than a toolbar of their own.
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  assert.ok(summary, 'the page has no totals card')
  assert.ok(textOf(summary).join(' ').includes('2 个账号'), textOf(summary).join(' '))
  assert.ok(button(summary, '刷新'))
  assert.ok(button(summary, '添加账号'))
})

test('the totals card sums both readings and subtracts the actual one', async () => {
  const { tree } = await mountPage()
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  const text = textOf(summary).join(' ')
  // 5,546.55 + 0 booked, 222.93 + 245.52 frozen, so 6,015 of 14,332 is really
  // gone and 8,317 remains. 已用 keeps the booked sum; the actual sum is named
  // by the bar rather than printed a second time.
  assert.match(text, /已用\s*5,?546\.55/, text)
  assert.match(text, /冻结\s*468\.45/, text)
  assert.match(text, /总额度\s*14,?332/, text)
  assert.match(text, /剩余\s*8,?317/, text)
  assert.match(text, /42%/, text)
})

test('the totals card carries one bar, and it draws the actual share', async () => {
  const { tree } = await mountPage()
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  const bar = elementsOf(summary).find(element => element.props.role === 'progressbar')
  assert.ok(bar, 'the totals card has no usage bar')
  // 6,015 of 14,332 — the figure on the actual line, not the booked sum.
  assert.equal(bar.props['aria-valuenow'], 42, String(bar.props['aria-valuenow']))
  // 42 is a whole share, so it prints without a decimal place.
  assert.equal(bar.props['aria-valuetext'], '42%', String(bar.props['aria-valuetext']))
  // The bar names what it measures, so a screen reader cannot take it for 已用.
  assert.match(bar.props['aria-label'], /实际用量/, String(bar.props['aria-label']))
})

test('the totals bar is left out when there is nothing to measure', async () => {
  const { tree } = await mountPage(async body => {
    if (body.op === 'read') {
      return {
        ok: true, readAt: Date.UTC(2026, 10, 29, 8, 0, 0), accounts: ACCOUNTS,
        results: ACCOUNTS.map(account => ({
          org: account.org,
          ok: true,
          snapshot: snapshotOf({
            org: account.org,
            credits: { used: 0, total: 0, remaining: 0, freeze: 0, percent: 0 },
          }),
        })),
      }
    }
    return hostStub()(body)
  })
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  assert.equal(elementsOf(summary).some(element => element.props.role === 'progressbar'), false)
})

test('the totals card counts only the accounts whose reading landed', async () => {
  const { tree } = await mountPage(hostStub({
    results: [
      { org: 'ExampleOrg', ok: true, snapshot: snapshotOf() },
      { org: 'SecondOrg', ok: false, code: 'forbidden', readAt: Date.now() },
    ],
  }))
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  const text = textOf(summary).join(' ')
  // A failed account is not silently summed as zero: the count says so.
  assert.match(text, /1\/2 个账号已读取/, text)
  assert.match(text, /总额度\s*7,?166/, text)
})

test('with no reading at all the totals card says so instead of showing zeros', async () => {
  const { tree } = await mountPage(async body => {
    if (body.op === 'read') {
      return {
        ok: true, readAt: Date.UTC(2026, 10, 29, 8, 0, 0), accounts: ACCOUNTS,
        results: ACCOUNTS.map(account => ({ org: account.org, ok: false, code: 'forbidden' })),
      }
    }
    return hostStub()(body)
  })
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  const text = textOf(summary).join(' ')
  assert.ok(text.includes('暂无可用的额度读数'), text)
  assert.equal(/总额度/.test(text), false, `a zero total was invented: ${text}`)
})

test('the add dialog shows only the token field, and Save starts disabled', async () => {
  const { tree, rerender } = await mountPage()
  press(button(tree, '添加账号'))
  const dialog = byRole(await rerender(), 'dialog')
  assert.ok(dialog, 'add opened no dialog')
  const inputs = inputsOf(dialog)
  assert.equal(inputs.length, 1, 'the collapsed form shows more than the token field')
  assert.equal(inputs[0].props.type, 'password')
  assert.equal(inputs[0].props['data-modal-autofocus'], true, 'the token field is not the initial focus target')
  const save = button(dialog, '保存')
  assert.ok(save, 'the dialog offers no Save')
  assert.equal(save.props.disabled, true, 'Save is enabled before anything changed')
  assert.ok(elementsOf(dialog).find(element => element.props['aria-label'] === '关闭'), 'no close control')
})

test('typing a token enables Save and submitting sends that token alone', async () => {
  const { tree, calls, rerender } = await mountPage()
  press(button(tree, '添加账号'))
  const dialog = byRole(await rerender(), 'dialog')
  type(inputsOf(dialog)[0], 'tokentokentoken')
  const typed = await rerender()
  const form = elementsOf(typed).find(element => element.type === 'form')
  assert.ok(form, 'the dialog renders no form')
  assert.equal(button(typed, '保存').props.disabled, false, 'Save stayed disabled with a token typed')
  form.props.onSubmit({ preventDefault() {} })
  const saves = calls.filter(body => body.op === 'save')
  assert.deepEqual(saves, [{ op: 'save', org: '', token: 'tokentokentoken' }])
})

test('the add dialog requires a token rather than silently saving nothing', async () => {
  const { tree, calls, rerender } = await mountPage()
  press(button(tree, '添加账号'))
  const dialog = byRole(await rerender(), 'dialog')
  // Force the submit: the Save button is disabled, but Enter in a form is not.
  elementsOf(dialog).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
  const still = byRole(await rerender(), 'dialog')
  assert.ok(still, 'the dialog closed on an empty submit')
  assert.ok(textOf(still).join(' ').includes('请填写 CNB 个人访问令牌'), textOf(still).join(' '))
  assert.equal(calls.filter(body => body.op === 'save').length, 0)
})

test('an edit dialog keeps the stored token and hides the organization behind a disclosure', async () => {
  const { tree, rerender } = await mountPage()
  press(button(cardOf(tree, 'SecondOrg'), '编辑'))
  const dialog = byRole(await rerender(), 'dialog')
  assert.ok(dialog, 'edit opened no dialog')
  assert.ok(textOf(dialog).join(' ').includes('正在编辑「SecondOrg」'), textOf(dialog).join(' '))
  assert.ok(textOf(dialog).join(' ').includes('留空则保留当前令牌'), 'an edit does not say the stored token is kept')
  const disclosure = elementsOf(dialog).find(element => element.props['aria-expanded'] === 'false')
  assert.ok(disclosure, 'the dialog has no disclosure for the organization')
  // Collapsed means the organization field is absent, not merely hidden.
  assert.deepEqual(inputsOf(dialog).map(input => input.props.id), ['dsh-cnb-credits-field-token'])
  press(disclosure)
  const expanded = byRole(await rerender(), 'dialog')
  assert.deepEqual(
    inputsOf(expanded).map(input => input.props.id),
    ['dsh-cnb-credits-field-token', 'dsh-cnb-credits-field-org'],
  )
  // The organization input is pre-filled with the account it edits.
  assert.equal(inputsOf(expanded)[1].props.value, 'SecondOrg')
})

test('an edit with nothing changed cannot be saved', async () => {
  const { tree, rerender } = await mountPage()
  press(button(cardOf(tree, 'ExampleOrg'), '编辑'))
  const dialog = byRole(await rerender(), 'dialog')
  assert.equal(button(dialog, '保存').props.disabled, true, 'Save is enabled before anything changed')
})

test('an edit sends the organization it replaces', async () => {
  const { tree, calls, rerender } = await mountPage()
  press(button(cardOf(tree, 'SecondOrg'), '编辑'))
  const dialog = byRole(await rerender(), 'dialog')
  type(inputsOf(dialog)[0], 'newtokentoken')
  const typed = await rerender()
  elementsOf(typed).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
  const saves = calls.filter(body => body.op === 'save')
  assert.deepEqual(saves, [{ op: 'save', org: 'SecondOrg', token: 'newtokentoken', replaces: 'SecondOrg' }])
})

test('a rename drops the old organization\'s stale reading', async () => {
  const renamedAccounts = [
    { org: 'ExampleOrg', hasToken: true },
    { org: 'Renamed', hasToken: true },
  ]
  const stub = async body => {
    if (body.op === 'save') return { ok: true, org: 'Renamed', accounts: renamedAccounts }
    if (body.op === 'read' && body.org === 'Renamed') {
      // Deliberately answer with no result for Renamed: if the page reused the
      // old organization's reading, its numbers would still appear on the card.
      return { ok: true, readAt: Date.UTC(2026, 10, 29, 8, 0, 0), accounts: renamedAccounts,
        results: [{ org: 'Renamed', ok: false, code: 'org-not-found' }] }
    }
    return hostStub()(body)
  }
  const { tree, rerender } = await mountPage(stub)
  press(button(cardOf(tree, 'SecondOrg'), '编辑'))
  const dialog = byRole(await rerender(), 'dialog')
  // The organization field lives behind the disclosure.
  press(elementsOf(dialog).find(element => element.props['aria-expanded'] === 'false'))
  const expanded = byRole(await rerender(), 'dialog')
  type(inputsOf(expanded)[1], 'Renamed')
  const typed = await rerender()
  elementsOf(typed).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
  await rerender()
  const renamed = cardOf(await rerender(), 'Renamed')
  const text = textOf(renamed).join(' ')
  assert.ok(!text.includes('5546.55'), `a stale reading survived the rename: ${text}`)
  assert.ok(!text.includes('1163.574'), `a stale reading survived the rename: ${text}`)
})

test('removing an account asks for confirmation, names the consequence, and focuses Cancel', async () => {
  const { tree, calls, rerender } = await mountPage()
  press(button(cardOf(tree, 'SecondOrg'), '移除'))
  const dialog = byRole(await rerender(), 'dialog')
  assert.ok(dialog, 'remove opened no confirmation')
  assert.ok(textOf(dialog).join(' ').includes('移除「SecondOrg」？'), textOf(dialog).join(' '))
  assert.ok(textOf(dialog).join(' ').includes('这个账号的 CNB 令牌会一并删除'), textOf(dialog).join(' '))
  const cancel = button(dialog, '取消')
  assert.ok(cancel, 'the confirmation offers no Cancel')
  assert.equal(cancel.props['data-modal-autofocus'], true, 'Cancel is not the initial focus')
  // Opening the confirmation must not itself remove anything.
  assert.equal(calls.filter(body => body.op === 'remove').length, 0)
})

test('confirming a removal calls the Host and drops the card', async () => {
  const { tree, calls, rerender } = await mountPage()
  press(button(cardOf(tree, 'SecondOrg'), '移除'))
  press(button(byRole(await rerender(), 'dialog'), '移除'))
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls.filter(body => body.op === 'remove'), [{ op: 'remove', org: 'SecondOrg' }])
  const cards = elementsOf(await rerender()).filter(element => element.props['data-org'] !== undefined)
  assert.deepEqual(cards.map(entry => entry.props['data-org']), ['ExampleOrg'])
})

test('a failed confirmation reports on the dialog instead of closing it', async () => {
  let removals = 0
  const { tree, rerender } = await mountPage(async body => {
    if (body.op === 'remove') {
      removals += 1
      return { ok: false, error: 'account-not-found' }
    }
    return hostStub()(body)
  })
  press(button(cardOf(tree, 'SecondOrg'), '移除'))
  press(button(byRole(await rerender(), 'dialog'), '移除'))
  await new Promise(resolve => setImmediate(resolve))
  const dialog = byRole(await rerender(), 'dialog')
  assert.equal(removals, 1)
  assert.ok(dialog, 'a failed removal closed its dialog')
  assert.ok(textOf(dialog).join(' ').includes('账号不存在'), textOf(dialog).join(' '))
})

test('every dialog can be dismissed without writing anything', async () => {
  for (const label of ['添加账号', null]) {
    const { tree, calls, rerender } = await mountPage()
    if (label === null) press(button(cardOf(tree, 'ExampleOrg'), '编辑'))
    else press(button(tree, label))
    const dialog = byRole(await rerender(), 'dialog')
    assert.ok(dialog, 'no dialog to dismiss')
    press(button(dialog, '取消'))
    const closed = await rerender()
    assert.equal(byRole(closed, 'dialog'), undefined, 'Cancel left the dialog open')
    assert.equal(calls.filter(body => body.op === 'save' || body.op === 'remove').length, 0)
  }
})

test('an empty list offers the add action in place of a toolbar', async () => {
  const { tree, rerender } = await mountPage(hostStub({ accounts: [], results: [] }))
  assert.ok(textOf(tree).includes('还没有添加 CNB 账号'))
  // One add affordance, inside the empty state, not a header button above it.
  const addButtons = elementsOf(tree).filter(
    element => element.type === 'button' && textOf(element).join('').trim() === '添加账号',
  )
  assert.equal(addButtons.length, 1)
  press(addButtons[0])
  assert.ok(byRole(await rerender(), 'dialog'), 'the empty-state add action opens no dialog')
})

test('the nav icon is a 16-unit card, matching the shipped glyph convention', async () => {
  const { icon, runtime } = await loadBundle(hostStub())
  assert.equal(typeof icon, 'function')
  const svg = await runtime.mount(icon, { size: 16 })
  assert.equal(svg.props.viewBox, '0 0 16 16')
  assert.equal(svg.props.width, 16)
  assert.equal(svg.props.strokeWidth, 1.3)
  assert.equal(svg.props.stroke, 'currentColor')
})

test('the page renders the wording the current model uses', async () => {
  const { tree } = await mountPage()
  const text = textOf(tree).join(' ')
  assert.doesNotMatch(text, /结算中/)
})

/* ------------------------------------------------ reading a share that overruns */

test('a share above 100 reads as full, and never prints past the whole', async () => {
  // `已用 + 冻结` can pass 总额度 when a run books against an allowance that has
  // since been lowered. The bar answers "how much of this allowance is spoken
  // for", and there is no 110% of a whole, so a share past the top reads as full
  // in words, in the bar and in the aria range alike.
  for (const percent of [110, 123.9, 1235]) {
    const { tree } = await mountPage(hostStub({
      results: [{
        org: 'ExampleOrg', ok: true,
        snapshot: snapshotOf({
          credits: { used: 110, total: 100, remaining: -10, freeze: 0, actual: 110, percent },
        }),
      }],
    }))
    const card = cardOf(tree, 'ExampleOrg')
    const text = textOf(card).join(' ')
    assert.match(text, /100%/, text)
    // The overrun itself is not hidden: 剩余 goes negative and says so.
    assert.match(text, /-10/, text)
    const bar = elementsOf(card).find(element => element.props.role === 'progressbar')
    assert.equal(bar.props['aria-valuenow'], 100, `a share of ${percent} left the aria range`)
    assert.equal(bar.props['aria-valuetext'], '100%', String(bar.props['aria-valuetext']))
    assert.equal(bar.children[0].props.style.width, '100%')
    assert.equal(bar.children[0].props['data-tone'], 'danger')
  }
})

test('a whole share prints without a decimal place, and a fraction keeps one', async () => {
  // 42 is a whole share, so "42%" — the trailing .0 announced a precision the
  // reading did not have, and it is the longest text the column has to hold.
  for (const [percent, shown] of [[0, '0%'], [42, '42%'], [100, '100%'], [42.5, '42.5%'], [99.94, '99.9%'], [3.4261, '3.4%']]) {
    const { tree } = await mountPage(hostStub({
      results: [{
        org: 'ExampleOrg', ok: true,
        snapshot: snapshotOf({
          credits: { used: percent, total: 100, remaining: 100 - percent, freeze: 0, actual: percent, percent },
        }),
      }],
    }))
    const card = cardOf(tree, 'ExampleOrg')
    const bar = elementsOf(card).find(element => element.props.role === 'progressbar')
    assert.equal(bar.props['aria-valuetext'], shown, `percent=${percent}`)
    assert.match(textOf(card).join(' '), new RegExp(`\\b${shown.replace('.', '\\.')}`), `percent=${percent}`)
  }
})

test('a share that is not a number still renders a page', async () => {
  // The share crosses the Host seam as JSON, so a string or a non-finite value
  // must not reach `toFixed` and take the whole page down with it.
  for (const percent of ['42.5', undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -5]) {
    const { tree } = await mountPage(hostStub({
      results: [{
        org: 'ExampleOrg', ok: true,
        snapshot: snapshotOf({
          credits: { used: 10, total: 100, remaining: 90, freeze: 0, actual: 10, percent },
        }),
      }],
    }))
    const card = cardOf(tree, 'ExampleOrg')
    const text = textOf(card).join(' ')
    assert.doesNotMatch(text, /NaN|Infinity|undefined/, `percent=${String(percent)} printed: ${text}`)
    const bar = elementsOf(card).find(element => element.props.role === 'progressbar')
    assert.ok(bar, `percent=${String(percent)} dropped the bar`)
    assert.ok(Number.isFinite(bar.props['aria-valuenow']), String(bar.props['aria-valuenow']))
  }
})

test('a snapshot missing its core-hour sections does not throw', async () => {
  const { tree } = await mountPage(hostStub({
    results: [{
      org: 'ExampleOrg', ok: true,
      snapshot: { org: 'ExampleOrg', credits: { used: 10, total: 100, remaining: 90, freeze: 0, actual: 10, percent: 10 } },
    }],
  }))
  const card = cardOf(tree, 'ExampleOrg')
  assert.match(textOf(card).join(' '), /已用\s*10/, textOf(card).join(' '))
  // The absent sections read as dashes rather than inventing a zero allowance.
  assert.match(textOf(card).join(' '), /开发核时\s*—\s*\/\s*—/, textOf(card).join(' '))
  assert.equal(/CI 核时/.test(textOf(card).join(' ')), false)
})

test('a card whose reading has no credits object is left out of the totals sum', async () => {
  const { tree } = await mountPage(hostStub({
    results: [
      { org: 'ExampleOrg', ok: true, snapshot: { org: 'ExampleOrg' } },
      { org: 'SecondOrg', ok: true, snapshot: snapshotOf({ org: 'SecondOrg' }) },
    ],
  }))
  const summary = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-summary'))
  const text = textOf(summary).join(' ')
  // One of the two settled, so the count says so and the sum covers only it.
  assert.match(text, /1\/2/, text)
  assert.match(text, /已用\s*5,?546\.55/, text)
})

/* ---------------------------------------------------- the call-chain panel states */

/** A configured pool the relay answered normally. */
const POOL_OK = {
  baseUrl: 'https://relay.example.com', hasKey: true, configured: true,
}

/**
 * A Host stub for the pool subject alone.
 * @param {Record<string, any>} answer - the `pool` read response.
 * @returns {(body: Record<string, any>) => Promise<Record<string, any>>} the stub.
 */
const poolStub = answer => async body => (body.op === 'pool' ? answer : hostStub()(body))

test('a configured pool whose read failed offers retry once and 修改接入 once', async () => {
  // Both states already had a 修改接入 control (the head has one for a configured
  // pool); printing it again in the body read as two different actions.
  const { tree } = await mountPage(poolStub({
    ok: true, configured: true, pool: POOL_OK, viewError: 'pool-network',
  }))
  const panel = elementsOf(tree).find(element => String(element.props.className).includes('cbcr-pool'))
  assert.ok(panel, 'the page has no call-chain panel')
  const labels = elementsOf(panel)
    .filter(element => element.type === 'button')
    .map(element => textOf(element).join('').trim())
  assert.deepEqual(labels, ['修改接入', '移除接入', '重试'], JSON.stringify(labels))
  // The failure is still named, and it is still retryable.
  assert.match(textOf(panel).join(' '), /读取调用链路失败/, textOf(panel).join(' '))
})

test('a relay address with a path names the field instead of a generic failure', async () => {
  // The Host refuses the address; the code it returns has to be one the page can
  // turn into the field's own sentence, or the dialog says "something failed".
  // `pool-url-invalid` is what src/pool.mjs emits — the page's dictionary and its
  // field map are keyed on exactly that spelling.
  const { tree, rerender } = await mountPage(async body => {
    if (body.op !== 'pool') return hostStub()(body)
    if (body.action === 'save') return { ok: false, error: 'pool-url-invalid', field: 'baseUrl', pool: POOL_OK }
    return {
      ok: true, configured: true, pool: POOL_OK,
      view: { active: 'a', accounts: [{ account: 'a', org: 'A', priority: 1, active: true, registered: true }] },
    }
  })
  press(button(tree, '修改接入'))
  const dialog = byRole(await rerender(), 'dialog')
  assert.ok(dialog, 'the edit dialog did not open')
  const address = elementsOf(dialog).find(element => element.type === 'input')
  type(address, 'https://a.example/deeper')
  const typed = await rerender()
  elementsOf(typed).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  const next = byRole(await rerender(), 'dialog')
  const fieldError = elementsOf(next).find(element => String(element.props.className).includes('cbcr-fieldError'))
  assert.ok(fieldError, 'the address field reported nothing')
  // The field's own sentence, not the generic "操作失败，请重试".
  assert.match(textOf(fieldError).join(''), /https/, textOf(fieldError).join(''))
  assert.doesNotMatch(textOf(next).join(' '), /操作失败/, textOf(next).join(' '))
})

test('the pool form keeps the stored key when only the address changes', async () => {
  // The browser never receives the key, so the dialog must not require it again.
  const { tree, calls, rerender } = await mountPage(poolStub({ ok: true, configured: true, pool: POOL_OK, view: { active: 'a', accounts: [] } }))
  press(button(tree, '修改接入'))
  const dialog = byRole(await rerender(), 'dialog')
  const [address] = elementsOf(dialog).filter(element => element.type === 'input')
  type(address, 'https://relay2.example.com')
  const typed = await rerender()
  elementsOf(typed).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  const save = calls.find(body => body.op === 'pool' && body.action === 'save')
  assert.ok(save, 'no pool save was sent')
  // The key field was left blank; blank has to reach the Host as "keep it".
  assert.equal(save.key, '')
  assert.equal(save.baseUrl, 'https://relay2.example.com')
})

/* --------------------------------------------------------- refusals and overlap */

test('a non-2xx answer is named by the code it carries, not blamed on the network', async () => {
  // The route answers `unknown-operation` with a status *and* a body. Treating
  // every non-2xx as "unreachable" told the reader to check their connection
  // when the real cause was a mismatched plugin build.
  for (const [status, code, expected] of [
    [400, 'unknown-operation', /本机服务不认识这个操作/],
    [405, 'method-not-allowed', /拒绝了这个请求方式/],
    [400, 'bad-json', /请求内容无法解析/],
  ]) {
    const { tree } = await mountPage(async body => ({ status, body: { ok: false, error: code } }))
    const text = textOf(tree).join(' ')
    assert.match(text, expected, `${code}: ${text}`)
    assert.doesNotMatch(text, /无法连接本机服务/, `${code} was blamed on the network: ${text}`)
  }
})

test('a first read that fails on the transport says so', async () => {
  const { tree } = await mountPage(async body => ({ status: 502, body: { ok: false, error: 'gateway' } }))
  // A status the page has no sentence for is still not silently dropped: the
  // generic line appears rather than a page stuck on "reading".
  assert.match(textOf(tree).join(' '), /操作失败|无法连接/, textOf(tree).join(' '))
})

test('the answer body decides what a 503 means, not the status alone', async () => {
  // 503 is two different stories: the admission fence did not admit the request
  // (busy, try again) and there is no credential store (nothing will fix itself).
  // Both used to render as "the service is starting or busy", which sent a reader
  // with a missing credential store looking for a startup they cannot trigger.
  const denied = await mountPage(async () => ({ status: 503, body: { ok: false, error: 'no-credentials' } }))
  assert.match(textOf(denied.tree).join(' '), /凭据库/, textOf(denied.tree).join(' '))
  assert.doesNotMatch(textOf(denied.tree).join(' '), /正在启动或繁忙/, textOf(denied.tree).join(' '))

  // A 503 no body explains is a service that is not up yet, and that still says
  // so: the body outranks the status only when there is a body.
  const bare = await mountPage(async () => ({ status: 503, body: undefined }))
  assert.match(textOf(bare.tree).join(' '), /正在启动或繁忙/, textOf(bare.tree).join(' '))
})

test('a refresh that fails keeps the readings the page already had', async () => {
  // A failed refresh is a stale page, not an empty one: the cards the reader was
  // looking at must survive, with the banner saying the numbers are not current.
  const { section, runtime, injected, calls } = await loadBundle(hostStub())
  const settled = await runtime.mount(section, injected)
  assert.ok(cardOf(settled, 'ExampleOrg'), 'the page started with no card')
  // From here the transport itself fails, which is not an answer the route can
  // send: `fetch` rejects, and the page has to name that without losing its data.
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body)
    if (body.op === 'read') throw new Error('offline')
    return { ok: true, status: 200, json: async () => await hostStub()(body) }
  }
  const summary = elementsOf(settled).find(element => String(element.props.className).includes('cbcr-summary'))
  press(button(summary, '刷新'))
  await new Promise(resolve => setImmediate(resolve))
  const after = await runtime.mount(section, injected)
  const card = cardOf(after, 'ExampleOrg')
  assert.ok(card, 'a failed refresh wiped the account cards')
  assert.match(textOf(card).join(' '), /7,166/, 'a failed refresh wiped the prior card readings')
  assert.match(textOf(after).join(' '), /无法连接本机服务/, textOf(after).join(' '))
})

/* ---------------------------------------- failures that had no way to be seen */

test('a pool write started from the page reports its failure on the page', async () => {
  // 改用 and drag-reorder write straight from the page, where there is no dialog
  // to carry an error line. Before this, a refused write did nothing at all: the
  // rows kept their order, no text appeared, and pressing again re-sent the same
  // failing request with no sign anything had happened.
  const entries = [
    { account: 'a', org: 'A', priority: 1, active: true, registered: true },
    { account: 'b', org: 'B', priority: 2, active: false, registered: true },
  ]
  const { tree, rerender } = await mountPage(async body => {
    if (body.op !== 'pool') return hostStub()(body)
    if (body.action === 'select' || body.action === 'order') {
      return { ok: false, error: 'pool-unauthorized', pool: POOL_OK, configured: true }
    }
    return { ok: true, configured: true, pool: POOL_OK, view: { active: 'a', accounts: entries } }
  })
  const select = button(tree, '改用')
  assert.ok(select, 'the panel offers no way to make an entry active')
  press(select)
  await new Promise(resolve => setImmediate(resolve))
  const after = await rerender()
  const alerts = elementsOf(after).filter(element => element.props.role === 'alert')
  assert.ok(alerts.length > 0, 'a refused page-level pool write reported nothing')
  // The page banner carries it — the same sink a failed refresh uses.
  const banner = elementsOf(after).find(element => String(element.props.className).includes('cbcr-banner'))
  assert.ok(banner, 'no banner was raised for the refused write')
  assert.match(textOf(banner).join(' '), /API Key 无效/, textOf(banner).join(' '))
})

test('an organization error opens the field that holds the answer', async () => {
  // The organization field lives behind a disclosure. `duplicate-org` and
  // `org-undiscoverable` both name that field, so a dialog that stays folded
  // shows a pristine form and no explanation of why the save failed.
  for (const code of ['duplicate-org', 'org-undiscoverable']) {
    const { tree, rerender } = await mountPage(async body => {
      if (body.op === 'save') return { ok: false, error: code, field: 'org', accounts: ACCOUNTS }
      return hostStub()(body)
    })
    press(button(tree, '添加账号'))
    const dialog = byRole(await rerender(), 'dialog')
    const tokenInput = elementsOf(dialog).find(element => element.props.type === 'password')
    type(tokenInput, 'harness-token-123456')
    const typed = await rerender()
    elementsOf(typed).find(element => element.type === 'form').props.onSubmit({ preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
    const next = byRole(await rerender(), 'dialog')
    const text = textOf(next).join(' ')
    // The organization input is now on screen, and it carries the message.
    const orgInput = elementsOf(next).find(element => element.props.id === 'dsh-cnb-credits-field-org')
    assert.ok(orgInput, `${code}: the organization field stayed folded away`)
    assert.equal(orgInput.props['aria-invalid'], 'true', code)
    const described = orgInput.props['aria-describedby']
    assert.ok(described, `${code}: the field names no message`)
    const message = elementsOf(next).find(element => element.props.id === described)
    assert.ok(message, `${code}: the described message is not rendered`)
    assert.doesNotMatch(text, /操作失败/, `${code}: fell back to the generic line`)
  }
})

test('a card the Host returned no result for offers a retry instead of reading forever', async () => {
  // Two accounts, one result: the second card used to sit on 读取中… for as long
  // as the page was open, because "the read settled without this account" and
  // "this account is being read" were the same string.
  const { tree } = await mountPage(hostStub({
    accounts: [{ org: 'ExampleOrg', hasToken: true }, { org: 'OrphanOrg', hasToken: true }],
    results: [RESULTS[0]],
  }))
  const orphan = cardOf(tree, 'OrphanOrg')
  assert.ok(orphan, 'the account with no result has no card')
  const text = textOf(orphan).join(' ')
  assert.doesNotMatch(text, /读取中/, `a settled read still says it is reading: ${text}`)
  assert.ok(button(orphan, '重试'), 'the card offers no way to read it again')
  assert.match(text, /意外|无法/, text)
})

/* ------------------------------------------------- the share column is a column */

test('the share column is sized to the longest text the page can print', async () => {
  // The row is label, bar, share. The share sits in a fixed column so the bar
  // ends on the same x on every card, and the number keeps a little air instead
  // of jamming against the track. The column has to be wide enough for the
  // longest reading and no wider: a wider one leaves a hole beside every short
  // reading, which is the defect this replaced (8ch, then 6ch).
  //
  // It is sized by measurement, not by glyph count. 1ch is the advance of a
  // digit — about 0.6em in a tabular face — so the longest reading, "99.9%" /
  // "100%", is 3 x 0.6em plus ~0.84em for the % sign = 2.64em. 5ch = 3.0em fits
  // it with ~0.6ch to spare; 4.5ch leaves under a pixel. This asserts the
  // arithmetic, so the column and the ceiling cannot drift apart: raising the
  // share's ceiling or bringing back the trailing .0 lengthens the longest
  // reading past what the declared width holds, and this fails.
  const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const rule = source.slice(source.indexOf('.cbcr-barPct {'), source.indexOf('}', source.indexOf('.cbcr-barPct {')))
  const declared = Number(rule.match(/width:\s*([\d.]+)ch/)?.[1])
  assert.ok(Number.isFinite(declared), `the column declares no ch width: ${rule}`)
  assert.doesNotMatch(rule, /min-width/, 'a minimum lets one card widen its own column')
  assert.match(rule, /text-align:\s*right/, 'the reading does not sit against the bar')
  assert.match(rule, /white-space:\s*nowrap/, 'a long reading could wrap inside the column')

  // The two halves of the longest reading, pinned to the code that produces them:
  const share = source.slice(source.indexOf('function share(value)'), source.indexOf('function shareText'))
  assert.match(share, /Math\.min\(100,/, 'the share no longer stops at the whole')
  const text = source.slice(source.indexOf('function shareText'), source.indexOf('function tone'))
  assert.match(text, /endsWith\('\.0'\)/, 'a whole share prints a decimal again')

  // Widest text the page can print: three digits, a decimal, a percent sign.
  const widest = '99.9%' // "100%" is shorter; "99.9%" is the widest 100%-bounded form
  const digits = (widest.match(/\d/g) ?? []).length
  // Nominal metrics: a tabular digit is 0.6em, the % sign about 0.84em, and
  // 1ch is the digit (0.6em). So the reading is (3 x 0.6 + 0.84) / 0.6 = 4.4ch.
  const needed = (digits * 0.6 + 0.84) / 0.6
  // The column must be the narrowest whole ch that holds it — no narrower (the
  // reading is clipped) and no wider (the hole comes back). 6ch first failed
  // this once the ceiling and the dropped .0 had shortened the reading.
  assert.equal(declared, Math.ceil(needed), `the reading needs ${needed.toFixed(2)}ch, so the column must be ${Math.ceil(needed)}ch, not ${declared}ch`)
})
