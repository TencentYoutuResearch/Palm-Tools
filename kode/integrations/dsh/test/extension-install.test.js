import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { posix } from 'node:path'
import { damagedPlugin } from '../kode-extension/bin/startup-health.mjs'
const source = await readFile(new URL('../kode-extension/bin/start.mjs', import.meta.url), 'utf8')
const body = source.slice(source.indexOf('async function ensurePlugin('), source.indexOf('async function serve('))
function fixture(saved, installed = true, fail = () => false) {
  const files = new Map([['/extension/vendor/kode-dsh.tgz', 'archive'], ['/data/plugin.stamp', saved]])
  if (installed) files.set('/home/profiles/kode/node_modules/@kode/dsh/package.json', '{}')
  const calls = []
  const mocks = {
    join: posix.join, resolve: posix.resolve, here: '/extension', data: '/data', dshHome: '/home', PROFILE: 'kode', dshVersion: 'new',
    existsSync: p => files.has(p), readFile: async p => files.get(p), integrationReady: async p => files.has(p),
    createHash: () => ({ update: () => ({ digest: () => 'hash' }) }),
    progress() {}, log() {}, async mkdir() {}, async copyFile() {},
    withProfileLock: fn => fn(), async recoverPluginOperation() {}, async prepareProfile() {}, damagedPlugin,
    run(_command, args) {
      assert.deepEqual(args.slice(0, 5), ['plugin', '--profile', 'kode', 'add', '@kode/dsh@file:/data/packages/kode-dsh-hash.tgz'])
      const mode = args.includes('--offline') ? 'offline' : 'online'
      calls.push(mode)
      if (fail(mode)) throw new Error('install failed')
    },
    writeFile: async (p, v) => files.set(p, v),
    async rename(a, b) { files.set(b, files.get(a)); files.delete(a) },
    rm: async p => files.delete(p),
  }
  const fn = compileFunction(`${body}; return ensurePlugin`, Object.keys(mocks))(...Object.values(mocks))
  return { fn, calls, files }
}
test('runtime upgrade and legacy stamps reinstall the integration', async () => {
  for (const stamp of ['hash', 'old:hash']) {
    const f = fixture(stamp); await f.fn('dsh')
    assert.deepEqual(f.calls, ['offline'])
    assert.equal(f.files.get('/data/plugin.stamp'), 'new:hash\n')
  }
})
test('matching stamp skips only an existing installation', async () => {
  for (const installed of [true, false]) {
    const f = fixture('new:hash', installed)
    if (installed) await f.fn('dsh')
    else await assert.rejects(f.fn('dsh'), /Cannot find module @kode\/dsh/)
    assert.deepEqual(f.calls, [])
  }
})
test('an update missing cached dependencies falls back to the online install', async () => {
  const f = fixture('new:old-hash', true, mode => mode === 'offline')
  await f.fn('dsh')
  assert.deepEqual(f.calls, ['offline', 'online'])
  assert.equal(f.files.get('/data/plugin.stamp'), 'new:hash\n')
})
test('failed install leaves no success stamp and can retry', async () => {
  const f = fixture('old:hash', true, () => true)
  await assert.rejects(f.fn('dsh'), /install failed/)
  assert.deepEqual(f.calls, ['offline', 'online'])
  assert.equal(f.files.has('/data/plugin.stamp'), false)
})

test('an offline linked package failure reaches recovery before any online retry', async () => {
  const failure = Object.assign(new Error('install failed'), { output: 'ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND' })
  const f = fixture('old:hash', true, () => { throw failure })
  await assert.rejects(f.fn('dsh'), failure)
  assert.deepEqual(f.calls, ['offline'])
})

test('the DSH operations parser treats named local archives as tarballs, not registry ranges', () => {
  const preload = new URL('../kode-extension/bin/install-spec.mjs', import.meta.url)
  const script = `
    import assert from 'node:assert/strict'
    import { resolve } from 'node:path'
    import '@deepseek-ai/dsh-plugin-manager/operations'
    import { parseInstallSpec } from '${preload.href}'
    const path = resolve('cache @home', 'kode-dsh.tgz')
    for (const name of ['@kode/dsh', '@scope/pkg', 'unscoped']) {
      const spec = name + '@file:' + path
      assert.deepEqual(parseInstallSpec(spec), { kind: 'tarball', name, spec, path })
    }
    assert.equal(parseInstallSpec('@scope/pkg@1.2.3').kind, 'registry')
    assert.equal(parseInstallSpec(path).kind, 'tarball')
    assert.throws(() => parseInstallSpec('@scope/pkg@file:relative.tgz'), /absolute/)
  `
  const result = spawnSync(process.execPath, ['--import', preload.href, '--input-type=module', '-e', script],
    { cwd: new URL('..', import.meta.url), encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
})

test('start.mjs allows fallbackNode bootstrap on Node 18..24.8 instead of hard-failing', () => {
  assert.doesNotMatch(
    source,
    /if \(major < 24 \|\| \(major === 24 && minor < 9\)\) fail\(/,
    'start.mjs must not reject Node < 24.9 when fallbackNode can be installed',
  )
  assert.match(source, /--engine-strict=false/)
})

test('Node 22.23.2 can bootstrap the extension', () => {
  const launcher = fileURLToPath(new URL('../kode-extension/bin/start.mjs', import.meta.url))
  const script = `Object.defineProperty(process.versions, 'node', { value: '22.23.2' }); import(process.argv[1])`
  const env = { ...process.env }
  delete env.KODE_WORKBENCH_CONNECTION
  const result = spawnSync(process.execPath, ['-e', script, launcher], { env, encoding: 'utf8' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Kode did not pass KODE_WORKBENCH_CONNECTION/)
})

test('Windows launcher invokes npm and the pinned DSH JS entrypoint directly, without .cmd shells', () => {
  const start = source.indexOf('function launchCommand(')
  const end = source.indexOf('async function run(', start)
  const mock = compileFunction(source.slice(start, end) + '; return launchCommand', [
    'process', 'dirname', 'env', 'delimiter', 'join', 'existsSync',
  ])({ platform: 'win32', execPath: '/node/node.exe' }, p => p.slice(0, p.lastIndexOf('/')),
    { PATH: '/another-node' }, ';', posix.join, path => path === '/node/node_modules/npm/bin/npm-cli.js')
  assert.deepEqual(mock('npm', ['install', '--prefix', 'path with spaces']), [
    'node.exe', ['/node/node_modules/npm/bin/npm-cli.js', 'install', '--prefix', 'path with spaces'],
  ])
  assert.deepEqual(mock('/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js', ['--profile', 'kode']), [
    'node.exe', ['/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js', '--profile', 'kode'],
  ])
})
