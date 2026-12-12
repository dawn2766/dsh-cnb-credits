/** Offline regressions for request-body cleanup and rejected upstream bodies. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { once } from 'node:events'

import { apply } from '../index.js'
import { fetchPool, POOL_ERRORS } from '../src/pool-client.mjs'
import { fetchQuota, QUOTA_ERRORS } from '../src/quota.mjs'
import { AccountStore } from '../src/store.mjs'

/** An admitted owner peer matching DSH 0.3.0-rc.1 PeerScope. */
const OWNER_PEER = { principal: { kind: 'owner' } }

/** Capture the route registered by the real apply() without opening a socket. */
function routeFor(document = { kind: 'grant', payload: { base: '', accounts: [] } }, overrides = {}) {
  let route
  let stored = document
  let poolStored = overrides.pool
  let writes = 0
  const credentials = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    async readRecord(key) { return String(key).endsWith('/pool') ? poolStored : stored },
    async modifyRecord(key, callback) {
      const isPool = String(key).endsWith('/pool')
      const current = isPool ? poolStored : stored
      const next = await callback(current)
      if (next === undefined) return current
      writes += 1
      if (isPool) poolStored = next
      else stored = next
      return next
    },
  }
  const web = {
    logger: { warn() {} },
    effect(callback) { callback?.() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  const connection = 'connection' in overrides
    ? overrides.connection
    : { admit: () => ({ peer: OWNER_PEER }) }
  const services = { credentials, connection, webServer: web.webServer }
  const ctx = {
    get: name => services[name], logger: web.logger,
    inject(_names, callback) { callback(web) },
  }
  apply(ctx, {})
  return { route, writes: () => writes }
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
  await route.handler(request, reply)
  assert.equal(reply.status, 413)
  assert.equal(JSON.parse(reply.payload).error, 'body-too-large')
  assert.equal(request.resumed, true)
  for (const event of ['data', 'end', 'error', 'aborted']) assert.equal(request.listenerCount(event), 0)
})

test('AccountStore declines to rewrite when its mutation returns undefined', async () => {
  let writes = 0
  const record = { kind: 'grant', payload: { base: '', accounts: [{ org: 'A', token: 'abcdefgh' }] } }
  const seam = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    readRecord: async () => record,
    modifyRecord: async (_key, callback) => {
      writes += 1
      const next = await callback(record)
      return next === undefined ? record : next
    },
  }
  const store = new AccountStore({ get: () => seam, logger: { warn() {} } })
  assert.equal(await store.update(() => undefined), undefined)
  assert.equal(writes, 1, 'the seam is called, but no replacement is returned')
  assert.deepEqual(record.payload.accounts, [{ org: 'A', token: 'abcdefgh' }])
})

test('a concurrent removal makes a stale edit fail instead of recreating the account', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'RaceOrg', token: 'abcdefgh' }] } }
  const waiters = []
  const credentials = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => waiters.push(resolve))
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  let route
  const web = {
    logger: { warn() {} }, effect(callback) { callback?.() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  const services = { credentials, connection: { admit: () => ({ peer: OWNER_PEER }) }, webServer: web.webServer }
  apply({ get: name => services[name], logger: web.logger, inject(_names, callback) { callback(web) } }, {})
  const call = async body => {
    const request = new EventEmitter()
    Object.assign(request, { method: 'POST', url: '/__dsh-cnb-credits/api', headers: { host: '127.0.0.1' } })
    const reply = response()
    const pending = route.handler(request, reply)
    queueMicrotask(() => {
      request.emit('data', Buffer.from(JSON.stringify(body)))
      request.emit('end')
    })
    await pending
    return JSON.parse(reply.payload)
  }
  // Save enters the seam first; a concurrent removal deletes the row before
  // that write's callback runs.
  const saving = call({ op: 'save', replaces: 'RaceOrg', org: 'RaceOrg', token: 'abcdefgh' })
  while (waiters.length === 0) await new Promise(resolve => setImmediate(resolve))
  stored = { kind: 'grant', payload: { base: '', accounts: [] } }
  waiters.shift()()
  const saved = await saving
  assert.equal(saved.ok, false)
  assert.equal(saved.error, 'stale-account')
  assert.deepEqual(stored.payload.accounts, [])
})

test('a concurrent duplicate is refused without a credential rewrite', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [] } }
  let release
  const seam = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => { release = resolve })
      stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'Other', token: 'abcdefgh' }] } }
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  let route
  const web = {
    logger: { warn() {} }, effect(callback) { callback?.() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  const services = { credentials: seam, connection: { admit: () => ({ peer: OWNER_PEER }) }, webServer: web.webServer }
  apply({ get: name => services[name], logger: web.logger, inject(_names, callback) { callback(web) } }, {})
  const request = new EventEmitter()
  Object.assign(request, { method: 'POST', url: '/__dsh-cnb-credits/api', headers: { host: '127.0.0.1' } })
  const reply = response()
  const pending = route.handler(request, reply)
  queueMicrotask(() => {
    request.emit('data', Buffer.from(JSON.stringify({ op: 'save', org: 'Other', token: 'abcdefgh' })))
    request.emit('end')
  })
  while (release === undefined) await new Promise(resolve => setImmediate(resolve))
  release()
  await pending
  const body = JSON.parse(reply.payload)
  assert.equal(body.ok, false)
  assert.equal(body.error, 'duplicate-org')
  assert.deepEqual(stored.payload.accounts, [{ org: 'Other', token: 'abcdefgh' }])
})

test('renaming an account onto an organization created concurrently is refused', async () => {
  let stored = { kind: 'grant', payload: { base: '', accounts: [{ org: 'Original', token: 'abcdefgh' }] } }
  let release
  const seam = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    readRecord: async () => stored,
    modifyRecord: async (_key, callback) => {
      await new Promise(resolve => { release = resolve })
      stored = { kind: 'grant', payload: { base: '', accounts: [...stored.payload.accounts, { org: 'Taken', token: 'abcdefgh' }] } }
      const next = await callback(stored)
      if (next !== undefined) stored = next
      return next
    },
  }
  let route
  const web = {
    logger: { warn() {} }, effect(callback) { callback?.() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  const services = { credentials: seam, connection: { admit: () => ({ peer: OWNER_PEER }) }, webServer: web.webServer }
  const ctx = { get: name => services[name], logger: web.logger, inject(_names, callback) { callback(web) } }
  apply(ctx, {})
  const request = new EventEmitter()
  Object.assign(request, { method: 'POST', url: '/__dsh-cnb-credits/api', headers: { host: '127.0.0.1' } })
  const reply = response()
  const pending = route.handler(request, reply)
  queueMicrotask(() => {
    request.emit('data', Buffer.from(JSON.stringify({ op: 'save', replaces: 'Original', org: 'Taken', token: 'abcdefgh' })))
    request.emit('end')
  })
  while (release === undefined) await new Promise(resolve => setImmediate(resolve))
  release()
  await pending
  assert.equal(JSON.parse(reply.payload).error, 'duplicate-org')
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

test('route admission enforces auth: required, owner peer, connection.admit fallback, and fail-closed 503', async () => {
  const { route } = routeFor(undefined, { connection: undefined })
  assert.equal(route.auth, 'required')

  // Owner peer supplied by webServer is admitted without calling connection.admit.
  const ok = await postJson(route, { op: 'read' }, OWNER_PEER)
  assert.equal(ok.status, 200)
  assert.equal(ok.body.ok, true)

  // Non-owner peer is refused with 403.
  const guest = await postJson(route, { op: 'read' }, { principal: { kind: 'guest' } })
  assert.equal(guest.status, 403)
  assert.equal(guest.body.error, 'forbidden')

  // Missing peer and missing connection.admit fails closed with 503.
  const unguarded = await postJson(route, { op: 'read' })
  assert.equal(unguarded.status, 503)
  assert.equal(unguarded.body.error, 'admission-unavailable')

  // Fallback to connection.admit handles rejections, non-owner peers, and throws.
  for (const [admit, expectedStatus, expectedError] of [
    [() => ({ peer: OWNER_PEER }), 200, undefined],
    [() => ({ peer: { principal: { kind: 'viewer' } } }), 403, 'forbidden'],
    [() => ({ rejection: 401 }), 401, 'unauthorized'],
    [() => ({ rejection: 403 }), 403, 'forbidden'],
    [() => ({ rejection: 503 }), 503, 'admission-unavailable'],
    [() => { throw new Error('boom') }, 403, 'forbidden'],
  ]) {
    const { route: fallback } = routeFor(undefined, { connection: { admit } })
    const result = await postJson(fallback, { op: 'read' })
    assert.equal(result.status, expectedStatus)
    if (expectedError !== undefined) assert.equal(result.body.error, expectedError)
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
