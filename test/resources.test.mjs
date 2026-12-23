/** Offline regressions for request-body cleanup and rejected upstream bodies. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { once } from 'node:events'

import { apply, inject } from '../index.js'
import { fetchPool, POOL_ERRORS } from '../src/pool-client.mjs'
import { fetchQuota, QUOTA_ERRORS } from '../src/quota.mjs'
import { AccountStore } from '../src/store.mjs'

/** The fields the route consumes from the DSH 0.4 PeerScope. */
const OWNER_PEER = { principal: { kind: 'owner' }, signal: new AbortController().signal }

/** Capture the route registered by the real apply() without opening a socket. */
function mountRoute(credentials) {
  let route
  const web = {
    effect(callback) { callback() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  apply({
    credentials,
    logger: { warn() {} },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      callback(web)
    },
  }, {})
  return route
}

function routeFor(document = { kind: 'grant', payload: { base: '', accounts: [] } }, overrides = {}) {
  let stored = document
  let poolStored = overrides.pool
  let writes = 0
  const credentials = {
    async readRecord(key) {
      assert.ok(['dsh-cnb-credits/accounts', 'dsh-cnb-credits/pool'].includes(key))
      return key === 'dsh-cnb-credits/pool' ? poolStored : stored
    },
    async modifyRecord(key, callback) {
      assert.ok(['dsh-cnb-credits/accounts', 'dsh-cnb-credits/pool'].includes(key))
      const isPool = key === 'dsh-cnb-credits/pool'
      const current = isPool ? poolStored : stored
      const next = await callback(current)
      if (next === undefined) return current
      writes += 1
      if (isPool) poolStored = next
      else stored = next
      return next
    },
  }
  return { route: mountRoute(credentials), writes: () => writes }
}

/** Send one JSON POST request to a captured route handler. */
async function postJson(route, body, peer) {
  const request = new EventEmitter()
  Object.assign(request, { method: 'POST', url: '/__dsh-cnb-credits/api', headers: { host: '127.0.0.1' } })
  const reply = response()
  const pending = route.handler(request, reply, peer)
  queueMicrotask(() => {
    request.emit('data', Buffer.from(JSON.stringify(body)))
    request.emit('end')
  })
  await pending
  return { status: reply.status, body: JSON.parse(reply.payload || '{}') }
}

/** An EventEmitter request whose resume drains and emits end asynchronously. */
function oversizedRequest(size = 17 * 1024) {
  const request = new EventEmitter()
  request.resumed = false
  request.resume = () => {
    request.resumed = true
    queueMicrotask(() => request.emit('end'))
  }
  queueMicrotask(() => request.emit('data', Buffer.alloc(size)))
  return request
}

function response() {
  return {
    status: 0,
    payload: '',
    writeHead(status) { this.status = status },
    end(payload) { this.payload = payload ?? '' },
  }
}

test('an oversized route body removes listeners and drains the request', async () => {
  const { route } = routeFor()
  const request = oversizedRequest()
  Object.assign(request, { method: 'POST', url: '/__dsh-cnb-credits/api', headers: { host: '127.0.0.1' } })
  const reply = response()
  await route.handler(request, reply, OWNER_PEER)
  assert.equal(reply.status, 413)
  assert.equal(JSON.parse(reply.payload).error, 'body-too-large')
  assert.equal(request.resumed, true)
  for (const event of ['data', 'end', 'error', 'aborted']) assert.equal(request.listenerCount(event), 0)
})

test('AccountStore declines to rewrite when its mutation returns undefined', async () => {
  let writes = 0
  const record = { kind: 'grant', payload: { base: '', accounts: [{ org: 'A', token: 'abcdefgh' }] } }
  const seam = {
    readRecord: async () => record,
    modifyRecord: async (_key, callback) => {
      writes += 1
      const next = await callback(record)
      return next === undefined ? record : next
    },
  }
  const store = new AccountStore({ credentials: seam })
  assert.equal(await store.update(() => undefined), undefined)
  assert.equal(writes, 1, 'the seam is called, but no replacement is returned')
  assert.deepEqual(record.payload.accounts, [{ org: 'A', token: 'abcdefgh' }])
})

test('a concurrent removal makes a stale edit fail instead of recreating the account', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'RaceOrg', token: 'abcdefgh' }] } }
  const waiters = []
  const credentials = {
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => waiters.push(resolve))
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  const route = mountRoute(credentials)
  // Save enters the seam first; a concurrent removal deletes the row before
  // that write's callback runs.
  const saving = postJson(route, { op: 'save', replaces: 'RaceOrg', org: 'RaceOrg', token: 'abcdefgh' }, OWNER_PEER)
  while (waiters.length === 0) await new Promise(resolve => setImmediate(resolve))
  stored = { kind: 'grant', payload: { base: '', accounts: [] } }
  waiters.shift()()
  const { body: saved } = await saving
  assert.equal(saved.ok, false)
  assert.equal(saved.error, 'stale-account')
  assert.deepEqual(stored.payload.accounts, [])
})

test('a concurrent duplicate is refused without a credential rewrite', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [] } }
  let release
  const seam = {
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => { release = resolve })
      stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'Other', token: 'abcdefgh' }] } }
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  const pending = postJson(mountRoute(seam), { op: 'save', org: 'Other', token: 'abcdefgh' }, OWNER_PEER)
  while (release === undefined) await new Promise(resolve => setImmediate(resolve))
  release()
  const { body } = await pending
  assert.equal(body.ok, false)
  assert.equal(body.error, 'duplicate-org')
  assert.deepEqual(stored.payload.accounts, [{ org: 'Other', token: 'abcdefgh' }])
})

test('renaming an account onto an organization created concurrently is refused', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'Original', token: 'abcdefgh' }] } }
  let release
  const seam = {
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => { release = resolve })
      stored = { kind: 'grant', payload: { base: '', accounts: [...stored.payload.accounts, { org: 'Taken', token: 'abcdefgh' }] } }
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  const pending = postJson(mountRoute(seam), {
    op: 'save', replaces: 'Original', org: 'Taken', token: 'abcdefgh',
  }, OWNER_PEER)
  while (release === undefined) await new Promise(resolve => setImmediate(resolve))
  release()
  assert.equal((await pending).body.error, 'duplicate-org')
  assert.deepEqual(stored.payload.accounts.map(account => account.org), ['Original', 'Taken'])
})

/** Start a loopback server that streams an error body slowly. */
async function errorServer(handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}` }
}

test('fetchPool distinguishes 503 pool-not-configured from generic 503 and 400 unknown-account', async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'pool-not-configured' }), { status: 503 })
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.NOT_CONFIGURED,
    )
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'registry-unavailable' }), { status: 503 })
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.HTTP && error.detail?.status === 503,
    )
    globalThis.fetch = async () => new Response(JSON.stringify({ ok: false, error: 'unknown-account' }), { status: 400 })
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.UNKNOWN_ACCOUNT,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchPool cancels a rejected response body and preserves the stable error', async () => {
  let cancelled = 0
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => ({
    ok: false, status: 401,
    body: { cancel: async () => { cancelled += 1 } },
  })
  try {
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.UNAUTHORIZED,
    )
    assert.equal(cancelled, 1)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchQuota cancels rejected charge bodies without changing the error code', async () => {
  let cancelled = 0
  const stub = async () => ({
    ok: false, status: 500,
    body: { cancel: async () => { cancelled += 1 } },
  })
  await assert.rejects(
    fetchQuota({ org: 'x', token: 'abcdefgh', fetchImpl: stub }),
    error => error.code === QUOTA_ERRORS.HTTP && error.status === 500,
  )
  assert.equal(cancelled, 2)
})

test('fetchPool enforces the response cap on UTF-8 bytes, not characters', async () => {
  const originalFetch = globalThis.fetch
  const text = JSON.stringify({ ok: true, accounts: [], active: '', padding: '中'.repeat(22000) })
  assert.ok(text.length < 64 * 1024)
  assert.ok(Buffer.byteLength(text, 'utf8') > 64 * 1024)
  globalThis.fetch = async () => new Response(text, { status: 200 })
  try {
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.BAD_RESPONSE,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchPool preserves timeout classification while reading a stalled 200 body', async () => {
  const originalFetch = globalThis.fetch
  const body = new ReadableStream({
    start(controller) { controller.error(new DOMException('timed out', 'TimeoutError')) },
  })
  globalThis.fetch = async () => ({ ok: true, status: 200, body })
  try {
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.TIMEOUT,
    )
    assert.equal(body.locked, false)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('fetchPool cancels an oversized streaming response before waiting for EOF', async () => {
  const originalFetch = globalThis.fetch
  let cancelled = false
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode('中'.repeat(22000))) },
    cancel() { cancelled = true },
  })
  globalThis.fetch = async () => ({ ok: true, status: 200, body })
  try {
    await assert.rejects(
      fetchPool({ baseUrl: 'https://relay.example', key: 'abcdefgh' }),
      error => error.code === POOL_ERRORS.BAD_RESPONSE,
    )
    assert.equal(cancelled, true)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('unread HTTP error responses release their real loopback sockets promptly', async () => {
  const sockets = new Set()
  const { server, base } = await errorServer((_request, reply) => {
    reply.writeHead(500)
    reply.write('x'.repeat(64 * 1024))
    setTimeout(() => { reply.end('y'.repeat(64 * 1024)) }, 150)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  try {
    for (let index = 0; index < 20; index += 1) {
      await assert.rejects(fetchPool({ baseUrl: base, key: 'abcdefgh' }), error => error.code === POOL_ERRORS.HTTP)
    }
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.ok(sockets.size <= 1, `expected cancellation to release sockets promptly, observed ${sockets.size}`)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('DSH 0.4 dispatch requires a live owner peer from webServer', async () => {
  const { route, writes } = routeFor()
  assert.equal(route.auth, 'required')
  assert.equal(route.kind, 'exact')
  assert.equal(route.path, '/__dsh-cnb-credits/api')
  const ok = await postJson(route, { op: 'read' }, OWNER_PEER)
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)

  for (const [peer, status, error] of [
    [undefined, 503, 'admission-unavailable'],
    [{ ...OWNER_PEER, principal: { kind: 'guest' } }, 403, 'forbidden'],
    [{ ...OWNER_PEER, signal: AbortSignal.abort() }, 403, 'forbidden'],
    [{ principal: OWNER_PEER.principal }, 403, 'forbidden'],
  ]) {
    const result = await postJson(route, { op: 'save', org: 'TestOrg', token: 'abcdefgh' }, peer)
    assert.equal(result.status, status)
    assert.equal(result.body.error, error)
  }
  assert.equal(writes(), 0)
})

test('the injected credential service is required for both record types', async () => {
  assert.deepEqual(inject, ['credentials'])
  for (const service of [undefined, { readRecord() {} }, { modifyRecord() {} }]) {
    const route = mountRoute(service)
    for (const op of ['read', 'pool']) {
      const result = await postJson(route, { op }, OWNER_PEER)
      assert.equal(result.status, 503)
      assert.equal(result.body.error, 'no-credentials')
    }
  }
})

test('pool order rejects an empty or non-string-only chain', async () => {
  const { route } = routeFor(undefined, {
    pool: { kind: 'grant', payload: { baseUrl: 'https://relay.example.com', key: 'sk-12345678' } },
  })
  for (const chain of [[], [1, null, {}]]) {
    const res = await postJson(route, { op: 'pool', action: 'order', chain }, OWNER_PEER)
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error, 'pool-chain-required')
    assert.equal(res.body.field, 'chain')
  }
})

test('removing a missing account returns account-not-found without rewriting the store', async () => {
  const { route, writes } = routeFor({ kind: 'grant', payload: { base: '', accounts: [{ org: 'OnlyOrg', token: 'abcdefgh' }] } })
  const res = await postJson(route, { op: 'remove', org: 'MissingOrg' }, OWNER_PEER)
  assert.equal(res.status, 200)
  assert.equal(res.body.ok, false)
  assert.equal(res.body.error, 'account-not-found')
  assert.equal(writes(), 0)
})
