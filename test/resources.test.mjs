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

/** Capture the route registered by the real apply() without opening a socket. */
function routeFor(document = { kind: 'grant', payload: { base: '', accounts: [] } }) {
  let route
  let stored = document
  const credentials = {
    credentialKey: (scope, id) => `${scope}/${id}`,
    async readRecord() { return stored },
    async modifyRecord(key, callback) {
      const next = await callback(stored)
      if (next === undefined) return stored
      stored = next
      return next
    },
  }
  const web = {
    logger: { warn() {} },
    effect(callback) { callback?.() },
    webServer: { register(value) { route = value; return () => {} } },
  }
  const services = { credentials, connection: { requestRejection() {} }, webServer: web.webServer }
  const ctx = {
    get: name => services[name], logger: web.logger,
    inject(_names, callback) { callback(web) },
  }
  apply(ctx, {})
  return { route }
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
  const services = { credentials, connection: { requestRejection() {} }, webServer: web.webServer }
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
  const services = { credentials: seam, connection: { requestRejection() {} }, webServer: web.webServer }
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
  const services = { credentials: seam, connection: { requestRejection() {} }, webServer: web.webServer }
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
