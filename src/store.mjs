/**
 * Durable account storage for the CNB credits plugin.
 *
 * One credential record holds the whole document, so an edit is one atomic
 * write and a read never sees a half-written list. The record lives in the
 * Harness credential store (owner-only file), which is where a personal access
 * token belongs — never in plugin configuration, which is world-readable and
 * lands in the profile directory.
 *
 * The token stays on the Host: {@link AccountStore.publicState} is the only
 * shape that crosses into the browser.
 *
 * @module dsh-cnb-credits/store
 */

import { publicAccount, readAccountList } from './accounts.mjs'
import { isOrigin } from './origins.mjs'
import { credentialsOf, noCredentials, recordKeyFor } from './seam.mjs'

/** Record id holding the account document. */
const RECORD_ID = 'accounts'

/**
 * Read the document out of a stored record, tolerating anything malformed.
 *
 * Only the fields this build models survive: an account is its organization and
 * its token, so anything else a record happens to hold is dropped here rather
 * than carried into the page or written back.
 *
 * @param {unknown} record - the record as stored, or undefined.
 * @returns {{ base: string, accounts: Array<{ org: string, token: string }> }} the document.
 */
export function readDocument(record) {
  const empty = { base: '', accounts: [] }
  if (record === null || typeof record !== 'object' || record.kind !== 'grant') return empty
  const payload = record.payload
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) return empty
  return {
    base: isOrigin(payload.base) ? payload.base.replace(/\/+$/, '') : '',
    accounts: readAccountList(payload.accounts),
  }
}

/**
 * A store over one credential record.
 */
export class AccountStore {
  /**
   * @param {import('@deepseek-ai/cordis').Context} ctx - Host context carrying `credentials`.
   */
  constructor(ctx) {
    /** @type {import('@deepseek-ai/cordis').Context} */
    this.ctx = ctx
    this.key = undefined
  }

  /**
   * Resolve the branded record key once, from whichever seam is live.
   * @returns {unknown} the key.
   */
  keyFor() {
    if (this.key !== undefined) return this.key
    this.key = recordKeyFor(credentialsOf(this.ctx), RECORD_ID)
    return this.key
  }

  /**
   * @returns {Promise<{ base: string, accounts: Array<{ org: string, token: string }> }>} the current document.
   * @throws {Error} carrying `code: 'no-credentials'` when no seam is mounted.
   */
  async read() {
    const seam = credentialsOf(this.ctx)
    if (seam === undefined) throw noCredentials()
    return readDocument(await seam.readRecord(this.keyFor()))
  }

  /**
   * Apply one mutation under the seam's exclusive write path.
   * @param {(document: ReturnType<typeof readDocument>) => ReturnType<typeof readDocument> | undefined} mutate - pure document edit; `undefined` declines the write.
   * @returns {Promise<ReturnType<typeof readDocument> | undefined>} the document after the write, or `undefined` when the mutation declined it.
   * @throws {Error} carrying `code: 'no-credentials'` when no seam is mounted.
   */
  async update(mutate) {
    const seam = credentialsOf(this.ctx)
    if (seam === undefined) throw noCredentials()
    let declined = false
    const next = await seam.modifyRecord(this.keyFor(), async current => {
      const document = mutate(readDocument(current))
      if (document === undefined) {
        declined = true
        return undefined
      }
      return { kind: 'grant', payload: document }
    })
    return declined ? undefined : readDocument(next)
  }

  /**
   * The browser-safe view: accounts, each reduced to facts a page may hold.
   *
   * `base` is the effective API origin — the one the tokens are sent to. It is
   * reported even though the page does not print it: it is the observable that
   * proves the origin is chosen by configuration and not by a request, which is
   * what the integration harness asserts.
   *
   * @param {{ base: string, accounts: Array<{ org: string, token: string }> }} document - stored document.
   * @param {string} defaultBase - API origin used when the document names none.
   * @returns {{ base: string, accounts: Array<{ org: string, hasToken: boolean }> }} the redacted state.
   */
  static publicState(document, defaultBase) {
    const base = document.base.length > 0 ? document.base : defaultBase
    return {
      base,
      accounts: document.accounts.map(account => publicAccount(account, { hasToken: account.token.length > 0 })),
    }
  }
}
