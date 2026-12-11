/**
 * The relay's pool interface, as a small typed client.
 *
 * The relay owns the pool; this module only speaks its two operations:
 *
 *   GET  {base}/pool/state   -> { ok, active, accounts: [{ account, org, priority,
 *                                                       active, registered }] }
 *   POST {base}/pool/state   { chain?, active? } -> the same shape
 *
 * Both are authenticated by the system key itself. That is deliberate on the relay
 * side and it is what makes this module simple: one credential, one origin, no
 * session, no cookie. It also means the key must never be logged, echoed, or put
 * in a URL — it only ever travels in an `Authorization` header.
 *
 * @module dsh-cnb-credits/pool-client
 */

import { UPSTREAM_TIMEOUT_MS } from './quota.mjs'

/** Largest pool response this module will read, in UTF-8 wire bytes. */
const RESPONSE_MAX_BYTES = 64 * 1024

/** Stable error codes the page renders. */
export const POOL_ERRORS = Object.freeze({
  NETWORK: 'pool-network',
  TIMEOUT: 'pool-timeout',
  UNAUTHORIZED: 'pool-unauthorized',
  FORBIDDEN: 'pool-forbidden',
  NOT_CONFIGURED: 'pool-not-configured',
  UNKNOWN_ACCOUNT: 'pool-unknown-account',
  BAD_REQUEST: 'pool-bad-request',
  BAD_RESPONSE: 'pool-bad-response',
  HTTP: 'pool-http',
})

/**
 * A pool failure with a stable `code` the page can localize.
 */
export class PoolError extends Error {
  /**
   * @param {string} code - one of {@link POOL_ERRORS}.
   * @param {object} [detail] - optional diagnostics (never a key).
   */
  constructor(code, detail = {}) {
    super(code)
    this.name = 'PoolError'
    this.code = code
    this.detail = detail
  }
}

/**
 * Normalize one account row, or drop it.
 *
 * A row is a *claim by a remote service*, so every field is re-checked here rather
 * than trusted: a malformed row must not become a page crash or a bogus label.
 * @param {unknown} row - candidate row.
 * @returns {{account: string, org: string, priority: number, active: boolean, registered: boolean} | undefined} the row.
 */
function accountRow(row) {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return undefined
  if (typeof row.account !== 'string' || row.account.length === 0) return undefined
  const priority = Number(row.priority)
  return {
    account: row.account.slice(0, 64),
    org: typeof row.org === 'string' ? row.org.slice(0, 64) : '',
    priority: Number.isFinite(priority) ? priority : 0,
    active: row.active === true,
    registered: row.registered === true,
  }
}

/**
 * Validate a pool payload, or throw.
 * @param {unknown} payload - parsed JSON body.
 * @returns {{active: string, accounts: Array<{account: string, org: string, priority: number, active: boolean, registered: boolean}>}} the view.
 * @throws {PoolError} when the payload is not a pool view.
 */
function poolView(payload) {
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new PoolError(POOL_ERRORS.BAD_RESPONSE)
  }
  if (payload.ok !== true) {
    const error = typeof payload.error === 'string' ? payload.error : ''
    if (error === 'pool-not-configured') throw new PoolError(POOL_ERRORS.NOT_CONFIGURED)
    if (error === 'invalid api key') throw new PoolError(POOL_ERRORS.UNAUTHORIZED)
    throw new PoolError(POOL_ERRORS.BAD_RESPONSE, { error })
  }
  const rows = Array.isArray(payload.accounts) ? payload.accounts.map(accountRow).filter(Boolean) : []
  return {
    active: typeof payload.active === 'string' ? payload.active : '',
    accounts: rows,
  }
}

/**
 * One request against the relay's pool endpoint.
 * @param {{baseUrl: string, key: string}} coordinates - relay origin and system key.
 * @param {{method?: 'GET'|'POST', body?: Record<string, unknown>}} options - request shape.
 * @returns {Promise<{active: string, accounts: unknown[]}>} the validated view.
 * @throws {PoolError} on transport, auth or shape failure.
 */
async function call(coordinates, options = {}) {
  const url = `${coordinates.baseUrl}/pool/state`
  const init = {
    method: options.method ?? 'GET',
    headers: {
      // The key is a Bearer credential and nothing else: never in the URL, never
      // in a query string, never in a body.
      authorization: `Bearer ${coordinates.key}`,
      accept: 'application/json',
    },
    redirect: 'error',
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  }
  if (options.body !== undefined) {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(options.body)
  }

  let response
  try {
    response = await fetch(url, init)
  } catch (error) {
    const name = error?.name
    if (name === 'TimeoutError' || name === 'AbortError') throw new PoolError(POOL_ERRORS.TIMEOUT)
    throw new PoolError(POOL_ERRORS.NETWORK, { reason: String(error?.message ?? error).slice(0, 120) })
  }

  // A rejected response still owns an unread body. Cancel it before returning so
  // undici can release the connection instead of retaining it until the peer ends.
  if (!response.ok) {
    if (response.status === 400 || response.status === 503) {
      let errorCode = ''
      try {
        const errBody = await readPoolResponse(response, 4096)
        if (errBody && typeof errBody === 'object' && typeof errBody.error === 'string') {
          errorCode = errBody.error
        }
      } catch {
        try { await response.body?.cancel() } catch { /* preserve the HTTP failure */ }
      }
      if (response.status === 400) {
        if (errorCode === 'unknown-account') throw new PoolError(POOL_ERRORS.UNKNOWN_ACCOUNT)
        throw new PoolError(POOL_ERRORS.BAD_REQUEST, errorCode ? { error: errorCode } : {})
      }
      if (errorCode === 'pool-not-configured') throw new PoolError(POOL_ERRORS.NOT_CONFIGURED)
      throw new PoolError(POOL_ERRORS.HTTP, { status: 503, ...(errorCode ? { error: errorCode } : {}) })
    }
    try { await response.body?.cancel() } catch { /* preserve the HTTP failure */ }
    if (response.status === 401) throw new PoolError(POOL_ERRORS.UNAUTHORIZED)
    if (response.status === 403) throw new PoolError(POOL_ERRORS.FORBIDDEN)
    throw new PoolError(POOL_ERRORS.HTTP, { status: response.status })
  }

  let payload
  try {
    payload = await readPoolResponse(response)
  } catch (error) {
    if (error instanceof PoolError) throw error
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new PoolError(POOL_ERRORS.TIMEOUT)
    }
    throw new PoolError(POOL_ERRORS.BAD_RESPONSE)
  }
  return poolView(payload)
}

/** Read at most `maxBytes` of UTF-8 wire data; never buffer an unbounded reply. */
async function readPoolResponse(response, maxBytes = RESPONSE_MAX_BYTES) {
  const reader = response.body?.getReader?.()
  let text = ''
  if (reader === undefined) {
    // Only response stand-ins without a Web stream take this fallback.
    text = await response.text()
  } else {
    const decoder = new TextDecoder()
    let received = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.byteLength
        if (received > maxBytes) {
          await reader.cancel().catch(() => {})
          throw new PoolError(POOL_ERRORS.BAD_RESPONSE)
        }
        text += decoder.decode(value, { stream: true })
      }
      text += decoder.decode()
    } finally {
      reader.releaseLock()
    }
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new PoolError(POOL_ERRORS.BAD_RESPONSE)
  }
  return JSON.parse(text)
}

/**
 * Read the pool's priority order and the account currently in use.
 * @param {{baseUrl: string, key: string}} coordinates - relay origin and system key.
 * @returns {Promise<{active: string, accounts: unknown[]}>} the view.
 */
export function fetchPool(coordinates) {
  return call(coordinates)
}

/**
 * Change the priority order and/or the account in use.
 *
 * Only the fields given are sent; an omitted field is left exactly as the relay
 * has it, so changing one never silently rewrites the other.
 * @param {{baseUrl: string, key: string}} coordinates - relay origin and system key.
 * @param {{chain?: string[], active?: string}} change - what to change.
 * @returns {Promise<{active: string, accounts: unknown[]}>} the view after the write.
 */
export function updatePool(coordinates, change) {
  const payload = {}
  if (Array.isArray(change?.chain)) payload.chain = change.chain.filter(item => typeof item === 'string')
  if (typeof change?.active === 'string' && change.active.length > 0) payload.active = change.active
  if (Object.keys(payload).length === 0) {
    throw new PoolError(POOL_ERRORS.BAD_REQUEST)
  }
  return call(coordinates, { method: 'POST', body: payload })
}
