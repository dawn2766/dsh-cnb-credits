/**
 * Host half of the CNB credits bundle.
 *
 * It owns four things and nothing else:
 *   1. the account document, in the Harness credential store (`AccountStore`);
 *   2. the relay-pool coordinates, in a second credential record (`PoolStore`);
 *   3. one same-origin `webServer` route the Settings page calls;
 *   4. the quota and pool reads themselves, so no page ever holds a CNB token or
 *      the pool's system key.
 *
 * The route registers with `auth: 'required'`, so `webServer` runs the
 * Host/Origin fence and browser-session authentication before passing the
 * admitted `peer` into the handler. The handler enforces `owner` privilege on
 * that peer, and falls back to `connection.admit(request)` (failing closed with
 * `503` when absent) if a caller invokes the handler without a peer.
 *
 * An account is a CNB organization. CNB meters the allowance per organization,
 * so the slug is the identity the page addresses accounts by. The pool is a
 * different subject: one relay origin plus one system key that spends several
 * accounts' credits in priority order, and it lives in its own record so a pool
 * edit can never rewrite an account.
 *
 * @module dsh-cnb-credits
 */

import { AccountError, sameOrg, validateAccount } from './src/accounts.mjs'
import { isOrigin } from './src/origins.mjs'
import { fetchPool, POOL_ERRORS, PoolError, updatePool } from './src/pool-client.mjs'
import { isConfigured, normalizePool, PoolStore } from './src/pool.mjs'
import { discoverOrgs, fetchQuota, QuotaError, QUOTA_ERRORS, UPSTREAM_TIMEOUT_MS } from './src/quota.mjs'
import { credentialsOf } from './src/seam.mjs'
import { AccountStore } from './src/store.mjs'

export const name = 'dsh-cnb-credits'
export const inject = ['credentials']

/** Route the Settings page calls. Deliberately outside any path the shell owns. */
const ROUTE = '/__dsh-cnb-credits/api'

/** Default CNB API origin; overridable per document. */
const DEFAULT_BASE = 'https://api.cnb.cool'

/** Largest request body this route will buffer, in bytes. */
const BODY_LIMIT = 16 * 1024

/** Per-upstream read timeout, in milliseconds. */
const TIMEOUT_MS = UPSTREAM_TIMEOUT_MS

/** Largest number of accounts in one document. */
const MAX_ACCOUNTS = 24

/**
 * How many accounts one read fetches at a time.
 *
 * Each account costs two upstream requests, so this caps the fan-out at eight
 * sockets to one origin — enough to keep a full page load fast, small enough that
 * the read cannot rate-limit itself.
 */
const READ_CONCURRENCY = 4

/**
 * Read a bounded JSON request body.
 * @param {import('node:http').IncomingMessage} request - the incoming request.
 * @returns {Promise<Record<string, unknown>>} the parsed object.
 * @throws {Error} on an oversized, unreadable, or non-object body.
 */
function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const cleanup = () => {
      request.off('data', onData)
      request.off('end', onEnd)
      request.off('error', fail)
      request.off('aborted', onAborted)
    }
    const settle = (callback, value) => {
      if (settled) return
      settled = true
      cleanup()
      chunks.length = 0
      callback(value)
    }
    const fail = error => settle(reject, error)
    const onData = chunk => {
      size += chunk.length
      if (size > BODY_LIMIT) {
        // Stop buffering and drain the remainder so a slow oversized upload
        // cannot keep this route's listeners and connection alive indefinitely.
        chunks.length = 0
        fail(Object.assign(new Error('body-too-large'), { code: 'body-too-large' }))
        request.resume()
        return
      }
      chunks.push(chunk)
    }
    const onEnd = () => {
      if (settled) return
      const raw = Buffer.concat(chunks).toString('utf8')
      if (raw.trim().length === 0) {
        settle(resolve, {})
        return
      }
      let parsed
      try {
        parsed = JSON.parse(raw)
      } catch {
        settle(reject, Object.assign(new Error('bad-json'), { code: 'bad-json' }))
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        settle(reject, Object.assign(new Error('bad-json'), { code: 'bad-json' }))
        return
      }
      settle(resolve, parsed)
    }
    const onAborted = () => fail(Object.assign(new Error('aborted'), { code: 'aborted' }))
    request.on('data', onData)
    request.on('end', onEnd)
    request.on('error', fail)
    request.on('aborted', onAborted)
  })
}

/**
 * Write one JSON response.
 * @param {import('node:http').ServerResponse} response - the response.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable payload.
 */
function respond(response, status, body) {
  const payload = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  response.end(payload)
}

/**
 * The composition's connection service, when this Host has one. Resolved per
 * request: Cordis returns `undefined` from `ctx.get()` until the provider fibre
 * is ACTIVE, and Connection becomes active only after its own async init. A
 * value captured at apply() time is therefore usually `undefined`, which left
 * the route with no admission at all.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @returns {{ admit?: (request: unknown) => { peer?: { principal?: { kind?: string } }, rejection?: number } | undefined } | undefined} the service.
 */
function connectionOf(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('connection') : undefined
  } catch {
    return undefined
  }
}

/**
 * Admit one request, or answer it.
 *
 * Fails closed. The earlier version treated "no connection service" as "a
 * non-Web Host, so only this machine can reach it"; that premise is false in
 * the shipped composition (the service exists but activates later), and the
 * result was a fully unauthenticated route answering cross-site requests.
 * @param {import('node:http').IncomingMessage} request - incoming request.
 * @param {import('node:http').ServerResponse} response - response to answer with on refusal.
 * @param {{ principal?: { kind?: string } } | undefined} peer - admitted peer supplied by `webServer`.
 * @param {ReturnType<typeof connectionOf>} connection - the connection service, when present.
 * @returns {boolean} whether the request may proceed.
 */
function admitted(request, response, peer, connection) {
  if (peer !== undefined && peer !== null) {
    if (peer?.principal?.kind === 'owner') return true
    respond(response, 403, { ok: false, error: 'forbidden' })
    return false
  }
  if (typeof connection?.admit !== 'function') {
    // No fence available: refuse instead of guessing. The page retries once the
    // Host finished mounting its connection service.
    respond(response, 503, { ok: false, error: 'admission-unavailable' })
    return false
  }
  let outcome
  try {
    outcome = connection.admit(request)
  } catch {
    // A composition that cannot answer for this request must not open the
    // route: fail closed rather than fall through to a weaker check.
    respond(response, 403, { ok: false, error: 'forbidden' })
    return false
  }
  if (typeof outcome?.rejection === 'number') {
    const status = outcome.rejection
    const error = status === 401 ? 'unauthorized' : status === 503 ? 'admission-unavailable' : 'forbidden'
    respond(response, status, { ok: false, error })
    return false
  }
  if (outcome?.peer?.principal?.kind !== 'owner') {
    respond(response, 403, { ok: false, error: 'forbidden' })
    return false
  }
  return true
}

/**
 * Register the route and its operations.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @param {{ base?: string }} config - plugin configuration.
 */
export function apply(ctx, config) {
  const defaultBase = isOrigin(config?.base) ? config.base.replace(/\/+$/, '') : DEFAULT_BASE
  // Both stores read the seam on every call, so one that activates after apply()
  // becomes usable without a restart. `inject` below covers the normal case.
  const store = new AccountStore(ctx)
  const pools = new PoolStore(ctx)
  /** The "no credential store" warning is said once, not once per request. */
  let warnedNoCredentials = false

  /**
   * Read the pool's live state from the relay, given its stored coordinates.
   *
   * The relay is the authority on both facts this page shows — the priority order
   * and which member is spending credits now — so the page never caches either.
   * A transport or auth failure is reported as a stable code, and the stored
   * coordinates still come back so the operator can fix them.
   * @param {{baseUrl: string, key: string}} document - stored coordinates.
   * @returns {Promise<Record<string, unknown>>} the response body.
   */
  const poolState = async document => {
    const publicPool = PoolStore.publicState(document)
    if (!isConfigured(document)) {
      return { ok: true, pool: publicPool, configured: false }
    }
    try {
      const view = await fetchPool(document)
      return { ok: true, pool: publicPool, configured: true, view }
    } catch (error) {
      const poolError = error instanceof PoolError ? error : undefined
      // The detail names a transport reason or a status, never the key.
      if (poolError?.detail !== undefined && Object.keys(poolError.detail).length > 0) {
        ctx.logger?.warn?.(`[dsh-cnb-credits] pool: ${poolError.code} ${JSON.stringify(poolError.detail)}`)
      }
      return {
        ok: true,
        pool: publicPool,
        configured: true,
        viewError: poolError?.code ?? POOL_ERRORS.BAD_RESPONSE,
      }
    }
  }

  /**
   * The `pool` operation: read the pool, or change it.
   *
   * Sub-actions share one route on purpose — the page has exactly one pool subject,
   * and splitting `read`/`save`/`select` into three operations would triple the
   * validation for no gain. `action` names which.
   * @param {Record<string, unknown>} input - submitted fields.
   * @returns {Promise<Record<string, unknown>>} the response body.
   */
  const pool = async input => {
    const action = typeof input?.action === 'string' ? input.action : 'read'
    if (action === 'read') {
      return poolState(await pools.read())
    }
    if (action === 'save') {
      // The document is composed inside the write, not before it: blank means
      // "keep the stored key", and the stored key has to be read at the moment
      // of the write or a concurrent rotation would be reverted.
      let currentDoc
      try {
        const written = await pools.update(current => {
          currentDoc = current
          return normalizePool(input, current)
        })
        return poolState(written)
      } catch (error) {
        if (typeof error?.code === 'string' && error.code.startsWith('pool-')) {
          const snapshot = currentDoc ?? await pools.read()
          return { ok: false, error: error.code, field: error.field, pool: PoolStore.publicState(snapshot) }
        } else {
          throw error
        }
      }
    }
    if (action === 'forget') {
      const written = await pools.forget()
      return { ok: true, configured: false, pool: PoolStore.publicState(written) }
    }
    if (action === 'select' || action === 'order') {
      const document = await pools.read()
      // Both edits need live coordinates; a pool that is not configured has
      // nothing to steer, and saying so is better than a generic failure.
      if (!isConfigured(document)) {
        return { ok: false, error: POOL_ERRORS.NOT_CONFIGURED, pool: PoolStore.publicState(document) }
      }
      const change = {}
      if (action === 'select') {
        const active = typeof input?.active === 'string' ? input.active : ''
        if (active.length === 0) {
          return { ok: false, error: 'pool-account-required', field: 'active' }
        }
        change.active = active
      } else {
        if (!Array.isArray(input?.chain)) {
          return { ok: false, error: 'pool-chain-required', field: 'chain' }
        }
        change.chain = input.chain.filter(item => typeof item === 'string')
        if (change.chain.length === 0) {
          return { ok: false, error: 'pool-chain-required', field: 'chain' }
        }
      }
      try {
        const view = await updatePool(document, change)
        return { ok: true, pool: PoolStore.publicState(document), configured: true, view }
      } catch (error) {
        const poolError = error instanceof PoolError ? error : undefined
        if (poolError?.detail !== undefined && Object.keys(poolError.detail).length > 0) {
          ctx.logger?.warn?.(`[dsh-cnb-credits] pool ${action}: ${poolError.code} ${JSON.stringify(poolError.detail)}`)
        }
        return {
          ok: false,
          error: poolError?.code ?? POOL_ERRORS.BAD_RESPONSE,
          pool: PoolStore.publicState(document),
          configured: true,
        }
      }
    }
    return { ok: false, error: 'unknown-pool-action' }
  }

  /**
   * The `read` operation: the page's one mount call. It returns the account
   * list and every quota reading together, so opening the page costs one round
   * trip instead of two. An account that fails carries its code and the others
   * still report.
   *
   * The fan-out is bounded: each account costs two upstream requests (quota and
   * volume), so reading every account at once would open 2×24 sockets to one
   * origin and could trip that origin's own rate limit — making the page report
   * failures that are its own doing. The results keep the account order.
   *
   * @param {{ org?: unknown }} input - optional organization to read alone.
   * @returns {Promise<Record<string, unknown>>} the response body.
   */
  const read = async input => {
    const document = await store.read()
    const publicState = AccountStore.publicState(document, defaultBase)
    const only = typeof input?.org === 'string' && input.org.length > 0 ? input.org : undefined
    const targets = only === undefined ? document.accounts : document.accounts.filter(a => sameOrg(a.org, only))
    if (only !== undefined && targets.length === 0) {
      return { ok: false, error: 'account-not-found', ...publicState }
    }
    const base = document.base.length > 0 ? document.base : defaultBase
    /** Read one account, turning every failure into a code the page can name. */
    const readOne = async account => {
      if (account.token.length === 0) {
        return { org: account.org, ok: false, code: QUOTA_ERRORS.TOKEN_MISSING }
      }
      try {
        const snapshot = await fetchQuota({ org: account.org, token: account.token, base, timeoutMs: TIMEOUT_MS })
        return { org: account.org, ok: true, snapshot }
      } catch (error) {
        const quotaError = error instanceof QuotaError ? error : undefined
        // A transport failure carries the one detail that explains it
        // (`ECONNREFUSED`, `ENOTFOUND`, …), and a refusal carries its code and
        // no detail. Both are worth a line: the page only ever shows a stable
        // code, so the log is the only place the cause survives.
        const detail = quotaError?.detail === undefined ? '' : ` (${quotaError.detail})`
        ctx.logger?.warn?.(`[dsh-cnb-credits] ${account.org}: ${quotaError?.code ?? QUOTA_ERRORS.NETWORK}${detail}`)
        return {
          org: account.org,
          ok: false,
          code: quotaError?.code ?? QUOTA_ERRORS.NETWORK,
        }
      }
    }
    const results = new Array(targets.length)
    let next = 0
    /** One worker: take the next account until the list is exhausted. */
    const worker = async () => {
      while (next < targets.length) {
        const index = next
        next += 1
        results[index] = await readOne(targets[index])
      }
    }
    await Promise.all(Array.from({ length: Math.min(READ_CONCURRENCY, targets.length) }, worker))
    return { ok: true, readAt: Date.now(), results, ...publicState }
  }

  /**
   * The `save` operation: create an account, or replace one.
   *
   * A new account needs only a token. The organization is discovered from it
   * (`/user/groups`) and may be given explicitly instead — necessary when the
   * token reaches several organizations or none. An edit inherits the stored
   * token when the field is left blank.
   * @param {Record<string, unknown>} input - submitted fields.
   * @returns {Promise<Record<string, unknown>>} the response body.
   */
  const save = async input => {
    const replaced = typeof input?.replaces === 'string' ? input.replaces : ''
    const document = await store.read()
    const existing = replaced.length > 0
      ? document.accounts.find(account => sameOrg(account.org, replaced))
      : undefined
    if (existing !== undefined && existing.org !== replaced) {
      return { ok: false, error: 'stale-account', ...AccountStore.publicState(document, defaultBase) }
    }
    // An edit that names an account this document no longer holds is a stale
    // page, not a create with a missing token: say which it is.
    if (replaced.length > 0 && existing === undefined) {
      return { ok: false, error: 'account-not-found', ...AccountStore.publicState(document, defaultBase) }
    }
    let account
    try {
      // A token is required to create an account, and to fix one that was
      // stored without a token — inheriting `''` would write a record that can
      // never read its quota.
      account = validateAccount(input, { requireToken: existing === undefined || existing.token.length === 0 })
    } catch (error) {
      if (error instanceof AccountError) return { ok: false, error: error.code, field: error.field }
      throw error
    }
    const token = account.token.length > 0 ? account.token : (existing?.token ?? '')

    // The organization: explicit wins, then the stored one, then discovery.
    let org = account.org.length > 0 ? account.org : (existing?.org ?? '')
    if (org.length === 0) {
      try {
        const groups = await discoverOrgs({ token, base: document.base || defaultBase, timeoutMs: TIMEOUT_MS })
        if (groups.length === 0) return { ok: false, error: 'org-undiscoverable', field: 'org' }
        if (groups.length > 1) {
          // More than one organization behind this token: let the page ask
          // which, rather than guessing and metering the wrong account.
          return { ok: false, error: 'org-ambiguous', orgs: groups.map(group => group.path) }
        }
        org = groups[0].path
      } catch (error) {
        if (error instanceof QuotaError) return { ok: false, error: error.code, field: 'org' }
        throw error
      }
    }

    // One account per organization, matched case-insensitively: an edit that
    // retypes the slug must not become a second row for the same allowance. The
    // check runs again inside the write, against the document the write will
    // actually replace — the one read above is only a fast answer, and two
    // concurrent adds must not both pass it.
    const refusalFor = current => {
      if (previous !== undefined) {
        const target = current.accounts.find(entry => entry.org === previous)
        if (target === undefined || target.token !== existing?.token) {
          return { ok: false, error: 'stale-account' }
        }
      }
      const occupant = current.accounts.find(entry => sameOrg(entry.org, org))
      if (occupant !== undefined && occupant.org !== previous) {
        return { ok: false, error: 'duplicate-org', field: 'org' }
      }
      if (previous === undefined && current.accounts.length >= MAX_ACCOUNTS) {
        return { ok: false, error: 'too-many-accounts', limit: MAX_ACCOUNTS }
      }
      return undefined
    }
    // The list is re-read inside the write, so the replaced row is identified by
    // its organization — the only identity an account has — and not by object.
    const previous = existing?.org
    const early = refusalFor(document)
    if (early !== undefined) return early
    let refusal
    const written = await store.update(current => {
      const refused = refusalFor(current)
      if (refused !== undefined) {
        refusal = refused
        return undefined
      }
      return {
        ...current,
        accounts: current.accounts
          .filter(entry => previous === undefined || !sameOrg(entry.org, previous))
          .concat({ org, token }),
      }
    })
    if (refusal !== undefined) return refusal
    if (written === undefined || !written.accounts.some(entry => sameOrg(entry.org, org))) {
      return { ok: false, error: 'stale-account' }
    }
    return { ok: true, ...AccountStore.publicState(written, defaultBase), org }
  }

  /**
   * The `remove` operation: forget one account.
   * @param {Record<string, unknown>} input - `{ org }`.
   * @returns {Promise<Record<string, unknown>>} the response body.
   */
  const remove = async input => {
    const org = typeof input?.org === 'string' ? input.org.trim() : ''
    if (org.length === 0) return { ok: false, error: 'org-missing', field: 'org' }
    // A removal that names nothing is not a no-op to celebrate: the page's list
    // is out of date, and saying so is what lets it refresh instead of
    // pretending the row is gone.
    let missing = false
    let latest
    const written = await store.update(current => {
      latest = current
      if (!current.accounts.some(account => sameOrg(account.org, org))) {
        missing = true
        return undefined
      }
      return {
        ...current,
        accounts: current.accounts.filter(account => !sameOrg(account.org, org)),
      }
    })
    if (missing || written === undefined) {
      return {
        ok: false,
        error: 'account-not-found',
        ...AccountStore.publicState(latest ?? { base: '', accounts: [] }, defaultBase),
      }
    }
    return { ok: true, ...AccountStore.publicState(written, defaultBase) }
  }

  /** Operation table the route dispatches through. */
  const operations = { read, save, remove, pool }

  /** Operations that write the credential record. */
  const MUTATING = new Set(['save', 'remove', 'pool'])

  /**
   * @param {import('node:http').IncomingMessage} request - incoming request.
   * @param {import('node:http').ServerResponse} response - response.
   * @param {{ principal?: { kind?: string } } | undefined} [peer] - admitted peer.
   */
  const handle = async (request, response, peer) => {
    // Resolve the fence at request time, not at apply() time.
    if (!admitted(request, response, peer, connectionOf(ctx))) return
    const method = request.method ?? 'GET'
    if (method !== 'GET' && method !== 'POST') {
      respond(response, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    // Every operation needs the credential store, so refusal happens here rather
    // than at apply() time: a Host whose provider activates a moment after this
    // plugin must start working, not stay permanently unusable.
    if (credentialsOf(ctx) === undefined) {
      if (!warnedNoCredentials) {
        warnedNoCredentials = true
        ctx.logger?.warn?.('[dsh-cnb-credits] no credential store is mounted; accounts cannot be read or saved')
      }
      respond(response, 503, { ok: false, error: 'no-credentials' })
      return
    }
    let input
    if (method === 'POST') {
      try {
        input = await readJsonBody(request)
      } catch (error) {
        const tooLarge = error?.code === 'body-too-large'
        respond(response, tooLarge ? 413 : 400, { ok: false, error: tooLarge ? 'body-too-large' : 'bad-json' })
        return
      }
    } else {
      let url
      try {
        url = new URL(request.url ?? ROUTE, 'http://localhost')
      } catch {
        respond(response, 400, { ok: false, error: 'bad-json' })
        return
      }
      input = Object.fromEntries(url.searchParams.entries())
    }
    const operation = String(input?.op ?? '')
    const run = Object.hasOwn(operations, operation) ? operations[operation] : undefined
    if (run === undefined) {
      respond(response, 400, { ok: false, error: 'unknown-operation' })
      return
    }
    // A GET is a read. It must never reach an operation that rewrites the stored
    // accounts: otherwise one image tag (`<img src="/__dsh-cnb-credits/api?op=remove&org=…">`)
    // deletes or rewrites accounts without a body, a preflight, or a click.
    if (method === 'GET' && MUTATING.has(operation)) {
      respond(response, 405, { ok: false, error: 'method-not-allowed' })
      return
    }
    try {
      respond(response, 200, await run(input))
    } catch (error) {
      // A store that names its own refusal keeps that code: the page has a
      // sentence for it, and "internal" would only say something went wrong.
      const code = error?.code === 'no-credentials' ? 'no-credentials' : 'internal'
      ctx.logger?.warn?.(`[dsh-cnb-credits] ${operation} failed: ${error?.message ?? 'unknown error'}`)
      respond(response, code === 'no-credentials' ? 503 : 500, { ok: false, error: code })
    }
  }

  ctx.inject(['webServer'], webCtx => {
    webCtx.effect(
      () => webCtx.webServer.register({ kind: 'exact', path: ROUTE, auth: 'required', handler: handle }),
      'dsh-cnb-credits: quota route',
    )
  })
}
