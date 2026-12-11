/**
 * CNB charge-quota client: two upstream reads, folded into one normalized
 * snapshot. No dependency beyond the platform `fetch`.
 *
 * Data model (CNB charge API, cumulative within the current billing period):
 *   GET /{org}/-/charge/quota   → allowances
 *   GET /{org}/-/charge/volume  → consumption
 * Units: `*_in_milli` ÷ 1000 = credits, `*_in_sec` ÷ 3600 = core-hours.
 *
 * @module dsh-cnb-credits/quota
 */

import { isValidOrg } from './accounts.mjs'

/** Default CNB API origin. */
export const CNB_API_BASE = 'https://api.cnb.cool'

/**
 * Default per-upstream timeout, in milliseconds.
 *
 * One number for every CNB read: the charge pair, the organization list, and the
 * relay pool, which is read from the same network under the same expectation.
 */
export const UPSTREAM_TIMEOUT_MS = 15_000

/**
 * Stable failure codes. The Host returns one of these and the page localizes
 * it, so an English reader never meets a Chinese sentence and the wording can
 * change without a Host edit.
 * @type {Readonly<Record<string, string>>}
 */
export const QUOTA_ERRORS = Object.freeze({
  ORG_MISSING: 'org-missing',
  TOKEN_MISSING: 'token-missing',
  NO_FETCH: 'no-fetch',
  TIMEOUT: 'timeout',
  NETWORK: 'network',
  FORBIDDEN: 'forbidden',
  NOT_FOUND: 'not-found',
  HTTP: 'http',
  BAD_BODY: 'bad-body',
})

/** A quota read failure carrying a stable code plus bounded detail. */
export class QuotaError extends Error {
  /**
   * @param {string} message - developer-facing description (logged, not shown as-is).
   * @param {{ code: string, status?: number, detail?: string }} options - machine-readable cause.
   */
  constructor(message, options) {
    super(message)
    this.name = 'QuotaError'
    this.code = options.code
    this.status = options.status
    this.detail = options.detail
  }
}

/**
 * Read one JSON document from CNB, mapping every failure to a stable code.
 *
 * Both subjects here — a charge sub-resource and the organization list — differ
 * only in what a 404 means: a missing allowance is `not-found`, while a missing
 * `/user/groups` route is just an HTTP error. That difference is a parameter so
 * the one policed place stays explicit rather than being duplicated.
 *
 * @param {string} url - absolute URL, already encoded.
 * @param {{
 *   token: string,
 *   timeoutMs: number,
 *   fetchImpl: typeof fetch,
 *   notFound?: string,
 *   label: string,
 * }} options - the request policy.
 * @returns {Promise<unknown>} the parsed JSON body.
 * @throws {QuotaError} with a stable `code`.
 */
async function requestJson(url, { token, timeoutMs, fetchImpl, notFound, label }) {
  let response
  try {
    response = await fetchImpl(url, {
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      // Never follow a redirect: the token travels in the header, and a redirect
      // is the one way an origin could hand this request to another host.
      redirect: 'error',
    })
  } catch (error) {
    const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError'
    throw new QuotaError(
      `${label}: ${timedOut ? 'timeout' : 'transport failure'}`,
      { code: timedOut ? QUOTA_ERRORS.TIMEOUT : QUOTA_ERRORS.NETWORK, detail: transportDetail(error) },
    )
  }
  if (!response.ok) {
    // Release the unread error body before reporting the stable failure code.
    try { await response.body?.cancel() } catch { /* preserve the HTTP failure */ }
    const code = response.status === 401 || response.status === 403
      ? QUOTA_ERRORS.FORBIDDEN
      : response.status === 404 && notFound !== undefined ? notFound : QUOTA_ERRORS.HTTP
    throw new QuotaError(`${label}: HTTP ${response.status}`, { code, status: response.status })
  }
  try {
    return await response.json()
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new QuotaError(`${label}: timeout`, { code: QUOTA_ERRORS.TIMEOUT, detail: transportDetail(error) })
    }
    throw new QuotaError(`${label}: unparseable body`, { code: QUOTA_ERRORS.BAD_BODY })
  }
}

/**
 * Read one charge sub-resource.
 * @param {string} base - API origin.
 * @param {string} org - organization slug.
 * @param {string} token - CNB personal access token.
 * @param {'quota' | 'volume'} kind - sub-resource.
 * @param {number} timeoutMs - per-request timeout.
 * @param {typeof fetch} fetchImpl - fetch implementation (injectable for tests).
 * @returns {Promise<Record<string, unknown>>} the parsed JSON object.
 */
async function readCharge(base, org, token, kind, timeoutMs, fetchImpl) {
  const body = await requestJson(`${base}/${encodeURIComponent(org)}/-/charge/${kind}`, {
    token, timeoutMs, fetchImpl, label: `/${kind}`, notFound: QUOTA_ERRORS.NOT_FOUND,
  })
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new QuotaError(`/${kind}: unexpected shape`, { code: QUOTA_ERRORS.BAD_BODY })
  }
  return body
}

/**
 * @param {unknown} error - a thrown fetch rejection.
 * @returns {string | undefined} a short cause tag without stack text.
 */
function transportDetail(error) {
  const cause = error?.cause
  const code = cause?.code ?? error?.code
  if (typeof code === 'string' && code.length > 0) return code.slice(0, 40)
  const message = cause instanceof Error ? cause.message : error?.message
  return typeof message === 'string' ? message.slice(0, 80) : undefined
}

/**
 * Coerce one raw charge field to a finite number, or 0.
 *
 * `Number(value) || 0` is not enough here: `Infinity` is truthy, and JSON.parse
 * turns an out-of-range literal (`1e400`) into it. It would then reach
 * `JSON.stringify`, become `null` on the wire, and the page would print a dash
 * while silently destroying the "the three figures add up" identity. A boolean
 * or an array coerces to a number too, so only a real finite number survives.
 * @param {unknown} value - raw field.
 * @returns {number} the finite value, or 0.
 */
function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

/** @param {unknown} value - raw milli-credit field. @returns {number} credits. */
const credits = value => finite(value) / 1000

/** @param {unknown} value - raw seconds field. @returns {number} core-hours. */
const coreHours = value => finite(value) / 3600

/**
 * One resource's two readings, folded into the whole.
 *
 * The parts are rounded first and the derived figures are computed from the
 * rounded parts, never from the raw seconds or milli-credits. Rounding last
 * would let a printed 已用 plus a printed 冻结 miss the printed 实际用量 by a
 * thousandth, and on a page whose whole job is to make three numbers add up,
 * that thousandth is a wrong answer. Derived from the parts, the identity holds
 * exactly at the precision the page prints.
 *
 * @param {number} total - the allowance.
 * @param {number} booked - booked usage.
 * @param {number} frozen - usage in flight.
 * @returns {{ used: number, total: number, freeze: number, actual: number, remaining: number }}
 *   the reading, every figure rounded to three decimals.
 */
function reading(total, booked, frozen) {
  const used = round(booked)
  const freeze = round(frozen)
  const whole = round(total)
  const actual = round(used + freeze)
  return { used, total: whole, freeze, actual, remaining: round(whole - actual) }
}

/**
 * Fold the two payloads into one flat, unit-normalized snapshot.
 *
 * One allowance, two readings, deliberately kept apart:
 *   `used`    — booked usage: what CNB has already counted against the allowance.
 *   `freeze`  — in flight: charged while a task runs, booked when it ends.
 *   `actual`  — `used` + `freeze`: what the account has really consumed so far.
 * `remaining` and `percent` answer to the actual reading, because "how much is
 * left" is settled by what is gone, not by what has been booked; `used` stays
 * the booked figure, which is the one CNB's own pages print. The three credit
 * figures always account for the whole allowance: used + freeze + remaining
 * equals total, so no credit is counted twice and none goes missing.
 *
 * 开发核时 and CI 核时 carry the same two readings, from the same fields:
 * `freeze_dev_in_sec` and `freeze_ci_in_sec` are frozen core-hours, and
 * `remaining` for each answers to the actual figure exactly as credits do. CNB
 * freezes a build's usage in five-minute steps while it runs and books it when
 * it ends, so a busy machine shows core-hours in flight the same way it shows
 * frozen credits. A resource CNB does not report stays at 0 and is left off the
 * page rather than shown as an empty allowance.
 *
 * Missing fields degrade to 0 rather than throwing: CNB omits resources an
 * account does not have.
 * @param {string} org - organization slug.
 * @param {Record<string, unknown>} quota - `/charge/quota` payload.
 * @param {Record<string, unknown>} volume - `/charge/volume` payload.
 * @returns {{
 *   org: string,
 *   credits: {
 *     used: number, total: number, remaining: number, freeze: number, actual: number, percent: number,
 *   },
 *   dev: { used: number, total: number, freeze: number, actual: number, remaining: number },
 *   ci: { used: number, total: number, freeze: number, actual: number, remaining: number },
 * }} the normalized snapshot.
 */
export function normalize(org, quota = {}, volume = {}) {
  const allowance = quota ?? {}
  const usage = volume ?? {}
  const credit = reading(
    credits(allowance.credit_in_milli?.total),
    credits(usage.credit_in_milli),
    credits(usage.freeze_credit_in_milli),
  )
  return {
    org,
    credits: {
      ...credit,
      percent: credit.total > 0 ? (credit.actual / credit.total) * 100 : 0,
    },
    dev: reading(
      coreHours(allowance.dev_in_sec?.total),
      coreHours(usage.dev_in_sec),
      coreHours(usage.freeze_dev_in_sec),
    ),
    ci: reading(
      coreHours(allowance.ci_in_sec?.total),
      coreHours(usage.ci_in_sec),
      // A frozen field CNB does not send is zero, not a reason to drop the row:
      // the resource is still measured, it just has nothing in flight.
      coreHours(usage.freeze_ci_in_sec),
    ),
  }
}

/** @param {number} value - raw value. @returns {number} value rounded to 3 decimals. */
function round(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * Read one account's quota: both sub-resources concurrently, then normalize.
 * @param {{
 *   org: string,
 *   token: string,
 *   base?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} request - the account to read.
 * @returns {Promise<ReturnType<typeof normalize>>} the normalized snapshot.
 * @throws {QuotaError} with a stable `code` the page localizes.
 */
export async function fetchQuota({ org, token, base = CNB_API_BASE, timeoutMs = UPSTREAM_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  if (typeof org !== 'string' || org.length === 0) {
    throw new QuotaError('org is empty', { code: QUOTA_ERRORS.ORG_MISSING })
  }
  if (typeof token !== 'string' || token.length === 0) {
    throw new QuotaError('token is empty', { code: QUOTA_ERRORS.TOKEN_MISSING })
  }
  if (typeof fetchImpl !== 'function') throw new QuotaError('no fetch', { code: QUOTA_ERRORS.NO_FETCH })
  const [quota, volume] = await Promise.all([
    readCharge(base, org, token, 'quota', timeoutMs, fetchImpl),
    readCharge(base, org, token, 'volume', timeoutMs, fetchImpl),
  ])
  return normalize(org, quota, volume)
}

/**
 * Discover the organizations a CNB token can see, so adding an account needs
 * only the token itself: a personal token is scoped to the orgs its owner
 * belongs to, and `/user/groups` lists exactly those.
 *
 * A token that belongs to several orgs returns several groups; the caller
 * either takes the only one or asks which. A token that sees none is not
 * necessarily useless — the account may reach an org by other means — so this
 * reports the count rather than insisting.
 *
 * @param {{
 *   token: string,
 *   base?: string,
 *   timeoutMs?: number,
 *   fetchImpl?: typeof fetch,
 * }} request - the token to inspect.
 * @returns {Promise<Array<{ name: string, path: string }>>} the visible orgs, ordered by name.
 * @throws {QuotaError} with a stable `code`.
 */
export async function discoverOrgs({ token, base = CNB_API_BASE, timeoutMs = UPSTREAM_TIMEOUT_MS, fetchImpl = globalThis.fetch }) {
  if (typeof token !== 'string' || token.length === 0) {
    throw new QuotaError('token is empty', { code: QUOTA_ERRORS.TOKEN_MISSING })
  }
  if (typeof fetchImpl !== 'function') throw new QuotaError('no fetch', { code: QUOTA_ERRORS.NO_FETCH })
  const body = await requestJson(`${base}/user/groups`, {
    token, timeoutMs, fetchImpl, label: '/user/groups',
  })
  if (!Array.isArray(body)) throw new QuotaError('/user/groups: unexpected shape', { code: QUOTA_ERRORS.BAD_BODY })
  const groups = []
  const seen = new Set()
  for (const entry of body) {
    if (entry === null || typeof entry !== 'object') continue
    const path = typeof entry.path === 'string' && entry.path.length > 0 ? entry.path
      : typeof entry.name === 'string' ? entry.name : ''
    if (!isValidOrg(path)) continue
    const key = path.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    groups.push({ name: typeof entry.name === 'string' ? entry.name : path, path })
  }
  return groups.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}
