/** Smoke-test the installed DSH, without loading the user's profile or making network requests. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import * as plugin from '../index.js'
import manifest from '../package.json' with { type: 'json' }

const { DSH_INSTALL_DIR, DSH_NODE_EXECUTABLE } = process.env
assert.ok(DSH_INSTALL_DIR, 'Run test:dsh from a DSH session')
if (DSH_INSTALL_DIR.includes('app.asar') && !process.versions.electron) {
  // Desktop packages are only addressable by the ASAR-aware Node runtime.
  execFileSync(DSH_NODE_EXECUTABLE, [import.meta.filename], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: 'inherit', timeout: 20_000,
  })
} else {
  const load = createRequire(join(DSH_INSTALL_DIR, 'package.json'))
  const { evaluatePluginCompatibility, getDshRuntimeVersion, readPluginMeta } = load('@deepseek-ai/dsh-app-boot')
  const { Context, Service } = load('@deepseek-ai/cordis')
  const { LocalCredentialProvider } = load('@deepseek-ai/dsh-credentials-local')
  const { credentialKey } = load('@deepseek-ai/dsh-credentials')
  assert.equal(evaluatePluginCompatibility(manifest), undefined)
  for (const version of ['0.3.0-rc.5', '0.3.99', '0.5.0-alpha.1']) {
    assert.ok(evaluatePluginCompatibility(manifest, {}, version), version)
  }
  assert.equal(plugin.name, manifest.name)
  const meta = readPluginMeta(plugin.name, import.meta.url)
  assert.equal(meta.title.zh, 'CNB 额度')
  assert.equal(meta.title.en, 'CNB credits')
  assert.ok(meta.description.en && meta.description.zh)
  assert.match(meta.icon, /^data:image\/svg\+xml;base64,/)

  // Capture the route, but use real Cordis activation, disposal and file-backed credentials.
  let route
  class TestWebServer extends Service {
    constructor(ctx) { super(ctx, 'webServer') }
    register(value) {
      assert.equal(route, undefined)
      route = value
      return () => { route = undefined }
    }
  }
  const root = new Context()
  const directory = await mkdtemp(join(tmpdir(), 'cnb-dsh-test-'))
  try {
    await root.plugin(LocalCredentialProvider, { path: join(directory, 'fixture.yaml'), watch: false })
    await root.plugin(TestWebServer)
    await root.plugin(plugin, {})
    assert.equal(route?.auth, 'required')
    const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
    const post = async body => {
      const request = Readable.from([Buffer.from(JSON.stringify(body))])
      request.method = 'POST'
      let reply
      await route.handler(request, {
        writeHead(status) { assert.equal(status, 200) },
        end(payload) { reply = JSON.parse(payload) },
      }, peer)
      assert.equal(reply.ok, true)
      return reply
    }
    const saved = await post({ op: 'save', org: 'Fixture', token: 'offline-fixture-only' })
    assert.deepEqual(saved.accounts, [{ org: 'Fixture', hasToken: true }])
    await post({ op: 'pool', action: 'forget' })
    const keys = (await root.get('credentials').listRecords()).map(record => record.key).sort()
    assert.deepEqual(keys, ['accounts', 'pool'].map(id => credentialKey(plugin.name, id)))
    await post({ op: 'remove', org: 'Fixture' })
    assert.deepEqual((await post({ op: 'read' })).accounts, [])
  } finally {
    try { await root.fiber.dispose() } finally { await rm(directory, { recursive: true, force: true }) }
  }
  assert.equal(route, undefined)
  console.log(`DSH ${getDshRuntimeVersion()} ok: compatibility, metadata, credentials, route lifecycle`)
}
