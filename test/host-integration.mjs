/**
 * Host-level integration harness: drives the real plugin `apply()` against a
 * minimal Cordis-shaped context whose credential store is the real
 * `$DSH_HOME/.credentials.yaml`, then calls the registered route handler with
 * synthetic HTTP objects.
 *
 * This exercises the production path end to end — route admission, operation
 * dispatch, document read/write, and the live CNB quota read — without a
 * browser session. It writes to a temporary copy of the credential file, never
 * the live one.
 *
 * Usage:
 *   node test/host-integration.mjs --credentials <file> [--live] [--json]
 */

import { readFileSync, writeFileSync, mkdtempSync, rmSync, existsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { parse as parseYaml } from './mini-yaml.mjs'

/**
 * Write one value as a single-quoted YAML scalar.
 * @param {unknown} value - the value.
 * @returns {string} the scalar text.
 */
function quote(value) {
  if (typeof value === 'string') return "'" + value.replace(/'/g, "''") + "'"
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return 'null'
}

/**
 * Serialize the credential document back to the store's block style.
 * @param {Record<string, any>} document - the parsed document.
 * @returns {string} the YAML text.
 */
function stringify(document) {
  const lines = ['version: ' + quote(document.version ?? 1)]
  const records = document.records ?? {}
  lines.push('records:')
  for (const [key, record] of Object.entries(records)) {
    lines.push('  ' + key + ':')
    lines.push('    kind: ' + quote(record.kind))
    lines.push('    payload:')
    for (const [field, value] of Object.entries(record.payload ?? {})) {
      if (Array.isArray(value)) {
        lines.push('      ' + field + ':')
        for (const item of value) {
          let first = true
          for (const [name, inner] of Object.entries(item)) {
            if (first) {
              lines.push('        - ' + name + ': ' + quote(inner))
              first = false
            } else {
              lines.push('          ' + name + ': ' + quote(inner))
            }
          }
        }
        continue
      }
      lines.push('      ' + field + ': ' + quote(value))
    }
  }
  const refs = document.refs ?? {}
  lines.push('refs:')
  for (const [key, value] of Object.entries(refs)) lines.push('  ' + key + ': ' + quote(value))
  return lines.join('\n') + '\n'
}

/** Read `--flag value` pairs from argv. */
function parseArgs(argv) {
  const args = { live: false, json: false }
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--live') args.live = true
    else if (token === '--json') args.json = true
    else if (token === '--credentials') args.credentials = argv[++index]
  }
  return args
}

/**
 * A credential store over one YAML file, matching the seam's record contract.
 * @param {string} path - the document path.
 */
class FileCredentials {
  constructor(path) {
    this.path = path
  }

  /** @returns {Record<string, unknown>} the parsed document. */
  read() {
    return parseYaml(readFileSync(this.path, 'utf8'))
  }

  /** @param {Record<string, unknown>} document - replacement document. */
  write(document) {
    writeFileSync(this.path, stringify(document), 'utf8')
  }

  /** @param {string} key - `<scope>/<id>`. */
  async readRecord(key) {
    return (this.read().records ?? {})[key]
  }

  /** @param {string} key - `<scope>/<id>`. @param {Function} mutate - record mutation. */
  async modifyRecord(key, mutate) {
    const document = this.read()
    document.records ??= {}
    const next = await mutate(document.records[key])
    if (next === undefined) return document.records[key]
    document.records[key] = next
    this.write(document)
    return next
  }
}

/** Minimal Context stand-in carrying only what the plugin actually uses. */
function makeContext(credentials) {
  const services = { credentials }
  const effects = []
  const warnings = []
  /** A child context exposing the same services as properties, like the real one. */
  const child = () => ({
    get: name => services[name],
    logger: { warn: message => warnings.push(String(message)) },
    effect(callback) {
      effects.push(callback())
    },
    inject(names, callback) {
      for (const name of names) {
        if (services[name] === undefined) return
      }
      callback(context)
    },
    ...services,
  })
  const context = {
    get: name => services[name],
    logger: { warn: message => warnings.push(String(message)) },
    effect(callback) {
      effects.push(callback())
    },
    inject(names, callback) {
      for (const name of names) {
        if (services[name] === undefined) return
      }
      callback(child())
    },
    get credentials() { return services.credentials },
    get webServer() { return services.webServer },
  }
  return { context, services, effects, warnings }
}

/** Minimal `webServer` stand-in that records routes. */
function makeWebServer() {
  const routes = new Map()
  return {
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

/**
 * Build synthetic request/response objects for the route.
 * @param {{op?: string}} body - JSON body.
 * @param {'POST' | 'GET'} [method] - HTTP method.
 */
function makeExchange(body, method = 'POST') {
  const chunks = [Buffer.from(JSON.stringify(body), 'utf8')]
  const request = {
    method,
    url: '/__dsh-cnb-credits/api',
    // A loopback Host, so the stand-in `connection` fence admits the request.
    headers: { host: '127.0.0.1:14066' },
    on(event, handler) {
      if (event === 'data') for (const chunk of chunks) handler(chunk)
      if (event === 'end') handler()
      if (event === 'error') { /* nothing */ }
      if (event === 'aborted') { /* nothing */ }
      return request
    },
    off() { return request },
    resume() {},
  }
  const response = {
    status: 0,
    headers: {},
    payload: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = headers ?? {}
      return this
    },
    end(payload) {
      this.payload = payload ?? ''
      return this
    },
  }
  return { request, response }
}

/**
 * The credential document to copy from: `--credentials`, else `$DSH_HOME`'s,
 * else the Desktop default.
 * @returns {string} the path to read.
 */
function credentialsPath() {
  const explicit = parseArgs(process.argv.slice(2)).credentials
  if (explicit !== undefined) return explicit
  const home = process.env.DSH_HOME ?? join(homedir(), '.dsh')
  return join(home, '.credentials.yaml')
}

const args = { ...parseArgs(process.argv.slice(2)), credentials: credentialsPath() }
if (!existsSync(args.credentials)) {
  console.error(`no credential document at ${args.credentials}`)
  console.error('usage: host-integration.mjs [--credentials <file>] [--live] [--json]')
  process.exit(2)
}

const workdir = mkdtempSync(join(tmpdir(), 'cbcr-harness-'))
const sandbox = join(workdir, 'credentials.yaml')

try {
  writeFileSync(sandbox, readFileSync(args.credentials, 'utf8'), 'utf8')

  const credentials = new FileCredentials(sandbox)
  // The pool steps below start from "no call chain configured" and then write
  // one. A live credential document may already hold a pool, so the sandbox
  // drops that one record first: the other records (the accounts, which every
  // step reads) are copied through untouched.
  {
    const document = credentials.read()
    if (document.records !== undefined && document.records['dsh-cnb-credits/pool'] !== undefined) {
      delete document.records['dsh-cnb-credits/pool']
      credentials.write(document)
    }
  }
  const { context, services, warnings } = makeContext(credentials)
  services.webServer = makeWebServer()
  // The route declares `auth: 'required'` and falls back to `connection.admit`
  // when called without a `peer`. Dropping the service must yield 503, not 200.
  services.connection = {
    admit(request) {
      const host = String(request.headers?.host ?? '').replace(/:\d+$/, '')
      const origin = request.headers?.origin
      if (host !== '127.0.0.1' && host !== 'localhost') return { rejection: 403 }
      if (origin !== undefined && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(origin))) return { rejection: 403 }
      return { peer: { principal: { kind: 'owner' } } }
    },
  }

  const { apply } = await import('../index.js')
  apply(context, {})

  const route = services.webServer.routes.get('/__dsh-cnb-credits/api')
  if (route === undefined) throw new Error('the plugin registered no route')
  if (route.auth !== 'required') throw new Error(`route registered with auth=${String(route.auth)}, not required`)
  /** @param {Record<string, unknown>} body - request body. */
  const call = async (body, peer) => {
    const { request, response } = makeExchange(body)
    await route.handler(request, response, peer)
    return { status: response.status, body: JSON.parse(response.payload || '{}') }
  }

  const report = { live: args.live, steps: [] }
  /** @param {string} name - step label. @param {unknown} detail - asserted outcome. */
  const step = (name, detail) => report.steps.push({ name, detail })

  // 1. The one mount read returns the redacted accounts and carries no token.
  const first = await call({ op: 'read' })
  if (first.status !== 200 || first.body.ok !== true) throw new Error(`read failed: ${JSON.stringify(first)}`)
  report.accounts = first.body.accounts
  const leaked = JSON.stringify(first.body).match(/[A-Za-z0-9_-]{24,}/g) ?? []
  if (leaked.length > 0) throw new Error(`read leaked a long secret-like string: ${leaked.join(', ')}`)
  if (!first.body.accounts.every(account => account.hasToken === true)) {
    throw new Error('a seeded account reports no token')
  }
  step('one read returns both seeded accounts, redacted', first.body.accounts.map(a => a.org))

  // 2. An unknown operation is refused.
  const unknown = await call({ op: 'nope' })
  if (unknown.status !== 400) throw new Error(`unknown op answered ${unknown.status}`)
  step('unknown operation refused with 400', unknown.body.error)

  // 3. Save validation reports a stable code and the offending field.
  const badSave = await call({ op: 'save', org: 'bad org!', token: 'tokentokentoken' })
  if (badSave.status !== 200 || badSave.body.ok !== false) throw new Error('bad save was accepted')
  if (badSave.body.error !== 'org-invalid' || badSave.body.field !== 'org') {
    throw new Error(`bad save reported ${JSON.stringify(badSave.body)}`)
  }
  step('a malformed organization is refused with a code and a field', `${badSave.body.error}/${badSave.body.field}`)

  // 4. A create round-trips, then a remove restores the original list.
  const created = await call({ op: 'save', org: 'TestOrg', token: 'harness-token-123456' })
  if (created.body.ok !== true) throw new Error(`create failed: ${JSON.stringify(created.body)}`)
  const afterCreate = created.body.accounts.map(a => a.org)
  if (!afterCreate.includes('TestOrg')) throw new Error('create did not persist')
  if (created.body.org !== 'TestOrg') throw new Error(`create answered org ${JSON.stringify(created.body.org)}`)
  step('a new account is created', afterCreate)

  const removed = await call({ op: 'remove', org: 'TestOrg' })
  if (removed.body.ok !== true) throw new Error('remove failed')
  if (removed.body.accounts.some(a => a.org === 'TestOrg')) throw new Error('remove did not persist')
  step('the new account is removed again', removed.body.accounts.map(a => a.org))

  // 5. A removal that names nothing is a stale page, not a success: the page
  //    needs the failure to refresh instead of pretending the row is gone.
  const staleRemove = await call({ op: 'remove', org: 'NeverExisted' })
  if (staleRemove.body.ok !== false || staleRemove.body.error !== 'account-not-found') {
    throw new Error(`a missing account removal reported ${JSON.stringify(staleRemove.body)}`)
  }
  step('removing an unknown account is refused', staleRemove.body.error)

  // 6. The same for an edit: a page acting on a list that moved on must learn
  //    it, rather than having its `replaces` silently become a create.
  const staleEdit = await call({
    op: 'save', org: 'NeverExisted', token: 'harness-token-123456', replaces: 'NeverExisted',
  })
  if (staleEdit.body.ok !== false || staleEdit.body.error !== 'account-not-found') {
    throw new Error(`an edit of a missing account reported ${JSON.stringify(staleEdit.body)}`)
  }
  step('editing an unknown account is refused', staleEdit.body.error)

  // 7. Security: the route must fail closed when the Host/Origin fence is absent,
  //    must refuse a mutating GET, and must not let a request choose where a
  //    stored token is sent.
  {
    const saved = services.connection
    delete services.connection
    try {
      const unguarded = await call({ op: 'read' })
      if (unguarded.status !== 503 || unguarded.body.error !== 'admission-unavailable') {
        throw new Error(`route without the fence answered ${JSON.stringify(unguarded)}`)
      }
      step('without the Host/Origin fence the route fails closed', `${unguarded.status}/${unguarded.body.error}`)

      const nonOwner = await call({ op: 'read' }, { principal: { kind: 'guest' } })
      if (nonOwner.status !== 403 || nonOwner.body.error !== 'forbidden') {
        throw new Error(`route admitted a non-owner peer: ${JSON.stringify(nonOwner)}`)
      }
      const ownerPeer = await call({ op: 'read' }, { principal: { kind: 'owner' } })
      if (ownerPeer.status !== 200 || ownerPeer.body.ok !== true) {
        throw new Error(`route refused an owner peer: ${JSON.stringify(ownerPeer)}`)
      }
      step('owner peer is admitted and non-owner peer is refused', 'owner=200, guest=403')
    } finally {
      services.connection = saved
    }
  }

  {
    // The account to attempt to remove is one the store actually holds, so the
    // assertion is "the GET changed nothing" rather than "this name is absent".
    // That keeps the harness runnable against any credential document.
    const victim = first.body.accounts[0].org
    const { request, response } = makeExchange({ op: 'read' }, 'GET')
    request.url = `/__dsh-cnb-credits/api?op=remove&org=${victim}`
    await route.handler(request, response)
    if (response.status !== 405) {
      throw new Error(`a mutating GET answered ${response.status}`)
    }
    const after = await call({ op: 'read' })
    if (!after.body.accounts.some(account => account.org === victim)) {
      throw new Error('a GET removed an account')
    }
    step('a mutating GET is refused and changes nothing', response.status)
  }

  {
    const hijack = await call({ op: 'save', org: 'HijackOrg', token: 'harness-token-123456', base: 'https://attacker.example' })
    if (hijack.body.ok === true && String(hijack.body.base).includes('attacker.example')) {
      throw new Error('a request chose the API base the token is sent to')
    }
    const state = await call({ op: 'read' })
    if (String(state.body.base).includes('attacker.example')) {
      throw new Error('a request-settable base was persisted')
    }
    await call({ op: 'remove', org: 'HijackOrg' })
    step('a request cannot set the API base', String(state.body.base))
  }

  // 8. One organization is one allowance, so it may appear once. A different
  //    spelling of a listed organization is the same account, not a second one.
  const seededOrg = first.body.accounts[0].org
  const clash = await call({ op: 'save', org: seededOrg.toLowerCase(), token: 'harness-token-123456' })
  if (clash.body.ok !== false || clash.body.error !== 'duplicate-org') {
    throw new Error(`a duplicate organization reported ${JSON.stringify(clash.body)}`)
  }
  step('a second account for the same organization is refused', clash.body.error)

  // 9. An edit that leaves the token blank keeps the stored one.
  const kept = await call({ op: 'save', org: seededOrg, token: '', replaces: seededOrg })
  if (kept.body.ok !== true) throw new Error(`token-preserving edit failed: ${JSON.stringify(kept.body)}`)
  if (!kept.body.accounts.find(a => a.org === seededOrg)?.hasToken) {
    throw new Error('a blank token wiped the stored token')
  }
  // The page re-reads the account it just wrote, so the response must name it.
  if (kept.body.org !== seededOrg) throw new Error(`a saved account answered org ${JSON.stringify(kept.body.org)}`)
  step('an edit with a blank token keeps the stored token', `${seededOrg} still hasToken`)

  // 10. A replacement over an existing organization keeps its token when the
  //     field is blank — proved by re-saving what step 9 left in place.
  const before = (await call({ op: 'read' })).body
  if (!before.accounts.find(a => a.org === seededOrg)?.hasToken) throw new Error(`${seededOrg} lost its token`)
  const replace = await call({ op: 'save', org: seededOrg, token: '', replaces: seededOrg })
  if (replace.body.ok !== true) throw new Error(`replacement failed: ${JSON.stringify(replace.body)}`)
  if (!replace.body.accounts.find(a => a.org === seededOrg)?.hasToken) {
    throw new Error('a replacement over an existing organization dropped the stored token')
  }
  step('replacing an account keeps its stored token when the field is blank', `${seededOrg} still hasToken`)

  // 11. A token-only create discovers its organization. The seeded account is
  //     removed first so the discovered organization has somewhere to land;
  //     the sandbox copy is discarded afterwards either way.
  if (args.live) {
    const document = credentials.read()
    const stored = document.records['dsh-cnb-credits/accounts'].payload.accounts
      .find(entry => entry.org === seededOrg)
    if (stored === undefined) throw new Error('the seeded account has no stored record')
    const cleared = await call({ op: 'remove', org: stored.org })
    if (cleared.body.ok !== true) throw new Error(`could not clear the seeded account: ${JSON.stringify(cleared.body)}`)
    // A token alone: the Host discovers the organization it reaches.
    const derived = await call({ op: 'save', token: stored.token })
    if (derived.body.ok !== true) throw new Error(`token-only create failed: ${JSON.stringify(derived.body)}`)
    if (derived.body.org !== stored.org) {
      throw new Error(`a token-only create landed on ${JSON.stringify(derived.body.org)}, not ${stored.org}`)
    }
    step('a token-only create discovers its organization', derived.body.org)
    // The same save again, without `replaces`, is refused rather than silently
    // overwriting: that organization is already stored.
    const again = await call({ op: 'save', token: stored.token })
    if (again.body.ok !== false || again.body.error !== 'duplicate-org') {
      throw new Error(`a second token-only create reported ${JSON.stringify(again.body)}`)
    }
    step('a second token-only create for the same organization is refused', again.body.error)

    // 12. Live quota read across every account (opt-in: it calls CNB).
    const read = await call({ op: 'read' })
    if (read.body.ok !== true) throw new Error(`read failed: ${JSON.stringify(read.body)}`)
    report.readAt = read.body.readAt
    report.results = read.body.results
    for (const result of read.body.results) {
      if (result.ok !== true) throw new Error(`account ${result.org} read failed: ${result.code}`)
      const { credits, dev, ci } = result.snapshot
      if (!(credits.total > 0)) throw new Error(`account ${result.org} reports no allowance`)
      if (credits.used < 0 || credits.used > credits.total * 1.5) throw new Error(`account ${result.org} reports an implausible used amount`)
      // Every resource's parts must still account for its whole allowance: the
      // page prints them side by side, so a gap between them is a wrong page.
      for (const [name, resource] of Object.entries({ credits, dev, ci })) {
        if (Math.abs(resource.used + resource.freeze + resource.remaining - resource.total) > 0.01) {
          throw new Error(
            `account ${result.org} ${name} does not add up:`
            + ` ${resource.used} + ${resource.freeze} + ${resource.remaining} != ${resource.total}`,
          )
        }
      }
      console.log(
        `live ${result.org}: credits used ${credits.used} / ${credits.total}`
        + ` (frozen ${credits.freeze}, actual ${credits.actual}, ${credits.percent.toFixed(1)}%, ${credits.remaining} left)`
        + ` · dev ${dev.actual} / ${dev.total} core-h (frozen ${dev.freeze})`
        + (ci.total > 0 ? ` · ci ${ci.actual} / ${ci.total} core-h (frozen ${ci.freeze})` : ''),
      )
    }
    step('live quota read succeeded for every account', read.body.results.map(r => r.org))

    // A single-account read must answer for just that account, while still
    // returning the whole list. The organization is taken from the read, not
    // hard-coded, so renaming one on CNB does not break the harness.
    const only = read.body.results[0]?.org
    if (only === undefined) throw new Error('no account to read')
    const single = await call({ op: 'read', org: only })
    if (single.body.results === undefined || single.body.results.length !== 1) {
      throw new Error('single-account read returned the wrong count')
    }
    if (single.body.accounts.length !== read.body.accounts.length) {
      throw new Error('a single-account read filtered the account list')
    }
    step('a single-account read returns one result and the whole list', single.body.results[0].org)
  }

  // 13. The call-chain record: separate from the account document, encrypted the
  //     same way, and never exposing the system key to the page.
  const poolEmpty = await call({ op: 'pool', action: 'read' })
  if (poolEmpty.body.ok !== true) throw new Error(`pool read failed: ${JSON.stringify(poolEmpty.body)}`)
  if (poolEmpty.body.configured !== false) {
    throw new Error('a fresh sandbox reported a configured pool')
  }
  step('an unconfigured pool reads as not configured', 'configured=false')

  const scanned = JSON.stringify(poolEmpty.body)
  if (scanned.includes('"key"')) throw new Error('the pool read exposed a key field')
  step('the pool read carries no key, only hasKey', 'no key field')

  // Saving an unusable origin is refused with a field, and writes nothing.
  const badPool = await call({ op: 'pool', action: 'save', baseUrl: 'http://evil.example', key: 'sk-harness-key-123' })
  if (badPool.body.ok !== false || badPool.body.field !== 'baseUrl') {
    throw new Error(`a plaintext origin was not refused: ${JSON.stringify(badPool.body)}`)
  }
  step('a plaintext relay origin is refused', badPool.body.error)

  const missingKey = await call({ op: 'pool', action: 'save', baseUrl: 'https://ai.example.com', key: '' })
  if (missingKey.body.ok !== false || missingKey.body.field !== 'key') {
    throw new Error(`a keyless pool was not refused: ${JSON.stringify(missingKey.body)}`)
  }
  step('a pool without a key is refused', missingKey.body.error)

  // A valid document round-trips, with the key stored but never returned.
  const saved = await call({
    op: 'pool', action: 'save', baseUrl: 'https://ai.example.com/v1', key: 'sk-harness-system-key-123456',
  })
  if (saved.body.ok !== true) throw new Error(`pool save failed: ${JSON.stringify(saved.body)}`)
  if (saved.body.pool.baseUrl !== 'https://ai.example.com') {
    throw new Error(`the pool origin was not normalized: ${saved.body.pool.baseUrl}`)
  }
  if (saved.body.pool.hasKey !== true) throw new Error('the saved pool does not report a key')
  step('a pool save normalizes the origin and stores the key', saved.body.pool.baseUrl)

  const stored = credentials.read()
  const poolRecord = stored.records['dsh-cnb-credits/pool']
  if (poolRecord === undefined) throw new Error('the pool record was not written')
  if (poolRecord.payload.key !== 'sk-harness-system-key-123456') {
    throw new Error('the pool record did not keep the key')
  }
  const accountRecord = stored.records['dsh-cnb-credits/accounts']
  if (accountRecord === undefined) throw new Error('the pool write destroyed the account record')
  step('the pool lives in its own record and leaves accounts intact', 'dsh-cnb-credits/pool')

  // The paginated read must still never carry the stored key to the browser.
  const reread = await call({ op: 'pool', action: 'read' })
  if (JSON.stringify(reread.body).includes('sk-harness-system-key-123456')) {
    throw new Error('a pool read echoed the stored key')
  }
  step('a pool read never echoes the stored key', 'redacted')

  // An address-only edit leaves the key field blank; the stored key must survive
  // it, because the browser was never given the key to send back.
  const addressOnly = await call({
    op: 'pool', action: 'save', baseUrl: 'https://ai2.example.com', key: '',
  })
  if (addressOnly.body.ok !== true) {
    throw new Error(`an address-only pool edit was refused: ${JSON.stringify(addressOnly.body)}`)
  }
  if (credentials.read().records['dsh-cnb-credits/pool'].payload.key !== 'sk-harness-system-key-123456') {
    throw new Error('an address-only pool edit dropped the stored key')
  }
  if (addressOnly.body.pool.baseUrl !== 'https://ai2.example.com') {
    throw new Error('an address-only pool edit did not move the origin')
  }
  step('a blank key keeps the stored system key', addressOnly.body.pool.baseUrl)

  // Editing the chain without live coordinates is refused rather than inventing one.
  const selectBeforeSave = await call({ op: 'pool', action: 'select', active: 'primary' })
  if (selectBeforeSave.body.ok === true) {
    throw new Error('a select against an unreachable relay claimed success')
  }
  step('a select against an unreachable relay is reported as a failure', selectBeforeSave.body.error)

  // Forgetting the pool clears both coordinates and keeps the accounts.
  const forgot = await call({ op: 'pool', action: 'forget' })
  if (forgot.body.ok !== true || forgot.body.configured !== false) {
    throw new Error(`pool forget failed: ${JSON.stringify(forgot.body)}`)
  }
  const afterForget = credentials.read()
  if (afterForget.records['dsh-cnb-credits/pool'].payload.key !== '') {
    throw new Error('forget did not clear the stored key')
  }
  if (afterForget.records['dsh-cnb-credits/accounts'] === undefined) {
    throw new Error('forget removed the account record')
  }
  step('forgetting the pool clears the key and keeps accounts', 'configured=false')

  // A mutating pool action must not be reachable over GET: one image tag must not
  // be able to forget the key. A GET carries its input in the query string, which
  // is exactly how the page is instructed not to express a write.
  const poolGet = makeExchange({ op: 'pool', action: 'forget' }, 'GET')
  poolGet.request.url = '/__dsh-cnb-credits/api?op=pool&action=forget'
  await route.handler(poolGet.request, poolGet.response)
  if (poolGet.response.status !== 405) {
    throw new Error(`a mutating pool GET returned ${poolGet.response.status}`)
  }
  step('a mutating pool GET is refused', String(poolGet.response.status))

  // The credential seam is resolved per request, not captured at apply() time.
  // A composition whose provider activates after this plugin must start working
  // rather than answer "no credential store" forever — the failure this proves is
  // one that only appears in a real Host's startup order.
  {
    const live = services.credentials
    services.credentials = undefined
    const denied = await call({ op: 'read' })
    services.credentials = live
    if (denied.body.ok !== false || denied.body.error !== 'no-credentials') {
      throw new Error(`a missing credential store answered ${JSON.stringify(denied.body)}`)
    }
    if (denied.status !== 503) throw new Error(`a missing credential store answered ${denied.status}, not 503`)
    const revived = await call({ op: 'read' })
    if (revived.body.ok !== true) throw new Error(`the seam did not come back: ${JSON.stringify(revived.body)}`)
    step('the credential seam is resolved per request', 'missing -> 503, restored -> ok')
  }

  // A body that is not JSON is a bad request, not an internal failure. The page
  // only ever sends JSON, but this route is reachable by anything on loopback, and
  // "bad-json" is the code the page names — "internal" would say nothing.
  {
    const junk = makeExchange({}, 'POST')
    // Replace the body with something `JSON.parse` rejects, keeping the same
    // hand-rolled request shape the harness already speaks.
    const chunks = [Buffer.from('{not json', 'utf8')]
    junk.request.on = function on(event, handler) {
      if (event === 'data') for (const chunk of chunks) handler(chunk)
      if (event === 'end') handler()
      return this
    }
    await route.handler(junk.request, junk.response)
    const parsed = JSON.parse(junk.response.payload || '{}')
    if (junk.response.status !== 400 || parsed.error !== 'bad-json') {
      throw new Error(`a non-JSON body answered ${junk.response.status} ${parsed.error}`)
    }
    step('a non-JSON body is refused as a bad request', `${junk.response.status} ${parsed.error}`)
  }

  report.warnings = warnings
  if (args.json) console.log(JSON.stringify(report, null, 2))
  else console.log(`harness ok: ${report.steps.length} steps, ${warnings.length} warnings`)
} finally {
  rmSync(workdir, { recursive: true, force: true })
}
