import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { configureExtensionProxy, prepareExtensionAssets, recoverExtensionStyles } from '../extension-session.mjs'

test('extension session relies on system mode when loopback is inherently direct', async () => {
  const settings = []
  await configureExtensionProxy({ setProxy: async config => settings.push(config), resolveProxy: async () => 'DIRECT' })
  assert.deepEqual(settings, [{ mode: 'system' }])
})

test('a system configuration that proxies loopback is repaired while retaining external proxies', async () => {
  const settings = []
  await configureExtensionProxy({
    setProxy: async config => settings.push(config),
    resolveProxy: async url => settings.length > 1 ? 'DIRECT' : url.startsWith('https:') ? 'HTTPS secure.example:3128' : 'PROXY proxy.example:8080; DIRECT',
  })
  assert.deepEqual(settings, [{ mode: 'system' }, { mode: 'fixed_servers',
    proxyRules: 'http=http://proxy.example:8080,direct://;https=https://secure.example:3128',
    proxyBypassRules: '<local>,127.0.0.1,localhost,[::1]' }])
})

test('version transitions clear asset storage while preserving cookies and local settings', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'kode-extension-assets-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const stamp = join(directory, 'fingerprint')
  await mkdir(join(directory, 'vendor'))
  const build = join(directory, 'vendor', 'kode-dsh.json')
  await writeFile(build, '{"commit":"first"}')
  const calls = []
  const session = { clearCache: async () => calls.push('cache'), clearStorageData: async options => calls.push(options.storages) }
  const options = { version: '1.0', extension: { manifest: { version: '0.1' }, dir: directory } }
  assert.equal(await prepareExtensionAssets(session, stamp, options), true)
  assert.equal(await prepareExtensionAssets(session, stamp, options), false)
  await writeFile(build, '{"commit":"second"}')
  assert.equal(await prepareExtensionAssets(session, stamp, options), true)
  assert.deepEqual(calls, ['cache', ['serviceworkers', 'cachestorage'], 'cache', ['serviceworkers', 'cachestorage']])
})

test('stylesheet failures clear assets and reload at most once per view', async () => {
  const calls = []
  const record = { view: { webContents: {
    isDestroyed: () => false,
    session: { clearCache: async () => calls.push('cache'), clearStorageData: async arg => calls.push(arg.storages) },
    reloadIgnoringCache: () => calls.push('reload'),
  } } }
  assert.deepEqual(await Promise.all([recoverExtensionStyles(record), recoverExtensionStyles(record)]), [true, false])
  assert.equal(await recoverExtensionStyles(record), false)
  assert.deepEqual(calls, ['cache', ['serviceworkers', 'cachestorage'], 'reload'])
})

test('embedded DSH reports missing or empty same-origin styles without logging query strings', async () => {
  const embed = await readFile(new URL('../../../deploy/embed.js', import.meta.url), 'utf8')
  const body = embed.slice(embed.indexOf('  function checkLocalStylesheets'), embed.indexOf('  const initializeLocalDsh'))
  const href = 'http://localhost:6712/app.css?token=fixture'
  const reports = [], timers = []
  const healthy = { href, relList: { contains: () => false }, sheet: { cssRules: [{}] } }
  const testSheet = { ...healthy, sheet: { cssRules: [] } }
  const schedule = runInNewContext(body + '\ncheckLocalStylesheets', {
    document: { head: {}, querySelectorAll: () => [healthy, testSheet] },
    URL, location: new URL(href), matchMedia: () => ({ matches: true }),
    MutationObserver: class { observe() {} disconnect() {} },
    window: { addEventListener() {} }, request: (action, data) => reports.push([action, data.event, data.message]),
    setTimeout: fn => timers.push(fn), clearTimeout() {},
  })
  schedule()
  timers[0]()
  timers[0]()
  assert.deepEqual(reports, [['view-diag', 'stylesheet-load-failed', '/app.css']])
})
