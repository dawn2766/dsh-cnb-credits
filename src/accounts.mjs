/**
 * Account admission and redaction: the one place a stored account is turned
 * into something the browser may see. Secrets (the CNB personal access token)
 * never leave the Host.
 *
 * An account *is* a CNB organization: the allowance is metered per organization,
 * so the slug is the identity and the only thing that can tell two accounts
 * apart.
 *
 * Failures carry a stable `code`; the page owns the wording, so one Host can
 * serve every locale without hard-coding a sentence.
 *
 * @module dsh-cnb-credits/accounts
 */

/** A CNB organization slug as it appears in an `org/repo` path. */
const ORG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** Whether a string is a valid CNB organization slug. */
export const isValidOrg = value => typeof value === 'string' && ORG.test(value)

/** A CNB personal access token as this plugin accepts it. */
const TOKEN = /^[A-Za-z0-9_-]{8,512}$/

/**
 * Stable refusal codes for {@link validateAccount}. The page maps each to
 * localized copy.
 * @type {Readonly<Record<string, string>>}
 */
export const ACCOUNT_ERRORS = Object.freeze({
  ORG_INVALID: 'org-invalid',
  TOKEN_REQUIRED: 'token-required',
  TOKEN_INVALID: 'token-invalid',
})

/** A validated account edit refused by {@link validateAccount}. */
export class AccountError extends Error {
  /**
   * @param {string} code - one of {@link ACCOUNT_ERRORS}.
   * @param {string} [field] - the field the refusal names, for form focus.
   */
  constructor(code, field) {
    super(`account rejected: ${code}`)
    this.name = 'AccountError'
    this.code = code
    this.field = field
  }
}

/**
 * Trim a user-typed value.
 * @param {unknown} value - raw input.
 * @returns {string} the trimmed string, or `''` for a non-string.
 */
const text = value => (typeof value === 'string' ? value.trim() : '')

/**
 * Whether two organization slugs name the same account. CNB slugs are written
 * in mixed case in paths but never differ only by case, so an edit that retypes
 * `ExampleOrg` as `exampleorg` must not create a second row.
 * @param {unknown} a - one slug.
 * @param {unknown} b - the other slug.
 * @returns {boolean} whether they are the same account; `false` unless both name one.
 */
export function sameOrg(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  if (a.length === 0 || b.length === 0) return false
  return a.toLowerCase() === b.toLowerCase()
}

/**
 * Validate one account as the Settings page submits it.
 *
 * Only the token is strictly required to create an account: the organization is
 * discovered from the token. It may still be given explicitly (a token that sees
 * no groups, or one that reaches several), and an edit inherits whatever it
 * omits.
 *
 * @param {{ org?: unknown, token?: unknown }} input - the submitted fields.
 * @param {{ requireToken: boolean }} options - whether a token must be present (create) or may be inherited (update).
 * @returns {{ org: string, token: string }} the normalized account; `org` may be `''` when omitted, which the caller resolves.
 * @throws {AccountError} when a supplied field is malformed, or a required one is absent.
 */
export function validateAccount(input, { requireToken }) {
  const org = text(input?.org)
  if (org.length > 0 && !ORG.test(org)) throw new AccountError(ACCOUNT_ERRORS.ORG_INVALID, 'org')
  const token = text(input?.token)
  if (token.length === 0) {
    if (requireToken) throw new AccountError(ACCOUNT_ERRORS.TOKEN_REQUIRED, 'token')
  } else if (!TOKEN.test(token)) {
    throw new AccountError(ACCOUNT_ERRORS.TOKEN_INVALID, 'token')
  }
  return { org, token }
}

/**
 * The browser-safe view of one account. The token is replaced by a boolean so
 * a page can say "configured" without ever holding the secret.
 * @param {{ org: string }} account - one stored account.
 * @param {{ hasToken: boolean }} state - credential state read at call time.
 * @returns {{ org: string, hasToken: boolean }} the redacted account.
 */
export function publicAccount(account, state) {
  return {
    org: account.org,
    hasToken: state.hasToken === true,
  }
}

/**
 * Order accounts by organization, the account's identity.
 *
 * Comparison is case-insensitive so `ExampleOrg` and `exampleorg` do not sort
 * apart; the stored list holds each organization once, so the exact-string
 * tie-break only makes the order independent of insertion order.
 * @param {Array<{ org: string }>} accounts - stored accounts.
 * @returns {Array<{ org: string }>} a new, sorted array.
 */
export function sortAccounts(accounts) {
  const fold = account => (typeof account.org === 'string' ? account.org.toLowerCase() : '')
  return [...accounts].sort((a, b) => {
    const left = fold(a)
    const right = fold(b)
    if (left !== right) return left < right ? -1 : 1
    return a.org < b.org ? -1 : a.org > b.org ? 1 : 0
  })
}

/**
 * Normalize a stored account list, dropping anything unreadable and any
 * organization that appears twice.
 *
 * The first entry for an organization wins, token included: the list is one
 * account per organization, so a repeat is a corrupt file rather than a later
 * revision, and keeping the reading the earlier entry names keeps this in step
 * with the order the page shows.
 *
 * @param {unknown} raw - whatever the record held.
 * @returns {Array<{ org: string, token: string }>} valid entries only.
 */
export function readAccountList(raw) {
  if (!Array.isArray(raw)) return []
  const seen = new Set()
  const accounts = []
  for (const entry of raw) {
    if (entry === null || typeof entry !== 'object') continue
    const org = text(entry.org)
    if (!ORG.test(org)) continue
    const key = org.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    accounts.push({ org, token: typeof entry.token === 'string' ? entry.token : '' })
  }
  return sortAccounts(accounts)
}
