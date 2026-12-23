/**
 * DSH 0.4 injects the required credentials service. Record keys are stable
 * <scope>/<id> strings; credentialKey is not a method of the service.
 *
 * @module dsh-cnb-credits/seam
 */

export const ACCOUNT_KEY = 'dsh-cnb-credits/accounts'
export const POOL_KEY = 'dsh-cnb-credits/pool'

/**
 * Read the injected service for each operation, including during a reload.
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host context.
 * @throws {Error} with code `no-credentials` if the provider is unavailable.
 */
export function requireCredentials(ctx) {
  const service = ctx.credentials
  if (typeof service?.readRecord !== 'function' || typeof service.modifyRecord !== 'function') {
    throw Object.assign(new Error('no credential store'), { code: 'no-credentials' })
  }
  return service
}
