/**
 * Durable storage for the relay pool's coordinates.
 *
 * The pool is a *different* remote thing from the accounts: it is one system key
 * plus the base URL of a relay that publishes it. Keeping it in its own credential
 * record rather than inside the account document means:
 *
 *   - the existing `accounts` record is never rewritten by pool edits, so a pool
 *     write cannot destroy an account;
 *   - this record holds exactly one system key, and only that key, so an operator
 *     can rotate it without touching any CNB token.
 *
 * The key never leaves the Host: {@link PoolStore.publicState} is the only shape
 * that crosses into the browser, and it carries a `hasKey` flag rather than a value.
 *
 * @module dsh-cnb-credits/pool
 */

import { ORIGIN_MAX, isOrigin } from './origins.mjs'
import { credentialsOf, noCredentials, recordKeyFor } from './seam.mjs'

/** Record id holding the pool coordinates. */
const RECORD_ID = 'pool'

/** Longest accepted system key, in characters. */
const KEY_MAX = 512

/** Fewest characters a plausible system key has. */
const KEY_MIN = 8

/**
 * The empty pool document: "not configured".
 * @returns {{baseUrl: string, key: string}} the document.
 */
function empty() {
  return { baseUrl: '', key: '' }
}

/**
 * Read the pool out of a stored record, tolerating anything malformed.
 *
 * Only the two fields this build models survive, so an old or hand-edited record
 * cannot smuggle anything else into a later write.
 * @param {unknown} record - the record as stored, or undefined.
 * @returns {{baseUrl: string, key: string}} the document.
 */
export function readPool(record) {
  if (record === null || typeof record !== 'object' || record.kind !== 'grant') return empty()
  const payload = record.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return empty()
  return {
    baseUrl: isOrigin(payload.baseUrl) ? payload.baseUrl.replace(/\/+$/, '') : '',
    key: typeof payload.key === 'string' ? payload.key.slice(0, KEY_MAX) : '',
  }
}

/**
 * A pool that is configured enough to be called.
 * @param {{baseUrl: string, key: string}} document - the document.
 * @returns {boolean} whether both coordinates are present and the origin is safe.
 */
export function isConfigured(document) {
  return document.baseUrl.length > 0 && document.key.length > 0
}

/** One validation failure carrying a stable code and the field it names. */
function refuse(code, field) {
  return Object.assign(new Error(code), { code, field })
}

/**
 * Check one system key, or explain why it cannot be sent.
 * @param {string} key - the candidate key, already trimmed.
 * @returns {string} the key.
 * @throws {Error} carrying `pool-key-required` / `pool-key-invalid`.
 */
function validKey(key) {
  if (key.length === 0) throw refuse('pool-key-required', 'key')
  if (key.length < KEY_MIN || key.length > KEY_MAX) throw refuse('pool-key-invalid', 'key')
  // The relay's own keys are header-safe by construction; refuse anything that
  // cannot be sent as a Bearer token rather than failing at request time.
  if (!/^[\x21-\x7e]+$/.test(key)) throw refuse('pool-key-invalid', 'key')
  return key
}

/**
 * Reduce one submitted address to the relay origin, or explain why it is unusable.
 *
 * The relay serves `/pool/state` beside `/v1/...`, so a pasted `https://host/v1`
 * and a pasted `https://host` must mean the same pool rather than two that each
 * look broken.
 * @param {unknown} input - the submitted `baseUrl`.
 * @returns {string} the origin, without a trailing slash.
 * @throws {Error} carrying `pool-url-required` / `pool-url-invalid`.
 */
function validBaseUrl(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (raw.length === 0) throw refuse('pool-url-required', 'baseUrl')
  if (raw.length > ORIGIN_MAX) throw refuse('pool-url-invalid', 'baseUrl')
  let url
  try {
    url = new URL(raw)
  } catch {
    throw refuse('pool-url-invalid', 'baseUrl')
  }
  const trimmedPath = url.pathname.replace(/\/+$/, '')
  if (trimmedPath === '/v1') url.pathname = ''
  else if (trimmedPath !== '') {
    // A relay base is an origin (optionally with /v1); anything deeper is a typo
    // or a different service, and guessing would send the key somewhere else.
    throw refuse('pool-url-invalid', 'baseUrl')
  }
  const baseUrl = url.toString().replace(/\/+$/, '')
  if (!isOrigin(baseUrl)) throw refuse('pool-url-invalid', 'baseUrl')
  return baseUrl
}

/**
 * Normalize one submitted field set, or explain why it is unusable.
 *
 * A blank key means "keep the one already stored": the browser never receives
 * the key, so an edit that only changes the address has nothing to re-type.
 * When no key is stored the field is genuinely required.
 *
 * @param {Record<string, unknown>} input - submitted fields.
 * @param {{baseUrl?: string, key?: string}} [stored] - the document being replaced.
 * @returns {{baseUrl: string, key: string}} the normalized document.
 * @throws {Error} carrying `code` and `field` when a field is invalid.
 */
export function normalizePool(input, stored = empty()) {
  const baseUrl = validBaseUrl(input?.baseUrl)
  const rawKey = typeof input?.key === 'string' ? input.key.trim() : ''
  // The stored key is re-validated rather than trusted: a hand-edited record
  // must not become an unsendable Authorization header.
  return { baseUrl, key: validKey(rawKey.length > 0 ? rawKey : stored.key) }
}

/**
 * A store over the pool credential record.
 */
export class PoolStore {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - Host context carrying `credentials`.
   */
  constructor(ctx) {
    /** @type {import('@deepseek-ai/cordis').Context} */
    this.ctx = ctx
  }

  /**
   * @returns {Promise<{baseUrl: string, key: string}>} the stored document.
   * @throws {Error} carrying `code: 'no-credentials'` when no seam is mounted.
   */
  async read() {
    const seam = credentialsOf(this.ctx)
    if (seam === undefined) throw noCredentials()
    return readPool(await seam.readRecord(recordKeyFor(seam, RECORD_ID)))
  }

  /**
   * Replace the document under the seam's exclusive write path.
   *
   * The document is computed *inside* the write from the record the write will
   * replace: an address-only edit keeps the key (see {@link normalizePool}), and
   * reading the stored key before the write would let a concurrent rotation be
   * silently reverted.
   *
   * @param {(current: {baseUrl: string, key: string}) => {baseUrl: string, key: string}} compute -
   *   the next document, given the stored one.
   * @returns {Promise<{baseUrl: string, key: string}>} the document after the write.
   * @throws {Error} carrying `code: 'no-credentials'` when no seam is mounted.
   */
  async update(compute) {
    const seam = credentialsOf(this.ctx)
    if (seam === undefined) throw noCredentials()
    const next = await seam.modifyRecord(recordKeyFor(seam, RECORD_ID), async current => {
      const document = compute(readPool(current))
      return { kind: 'grant', payload: { baseUrl: document.baseUrl, key: document.key } }
    })
    return readPool(next)
  }

  /**
   * Forget both coordinates.
   * @returns {Promise<{baseUrl: string, key: string}>} the empty document.
   */
  forget() {
    return this.update(() => ({ baseUrl: '', key: '' }))
  }

  /**
   * The browser-safe view: the origin and whether a key exists — never the key.
   * @param {{baseUrl: string, key: string}} document - stored document.
   * @returns {{baseUrl: string, hasKey: boolean, configured: boolean}} the redacted state.
   */
  static publicState(document) {
    return {
      baseUrl: document.baseUrl,
      hasKey: document.key.length > 0,
      configured: isConfigured(document),
    }
  }
}
