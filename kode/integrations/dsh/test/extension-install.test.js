import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { compileFunction } from 'node:vm'
import { join, posix } from 'node:path'
import { stageUpgrade } from '../kode-extension/bin/stage-upgrade.mjs'
import { damagedPlugin } from '../kode-extension/bin/startup-health.mjs'
const source = await readFile(new URL('../kode-extension/bin/start.mjs', import.meta.url), 'utf8')
const prepareBody = source.slice(source.indexOf('async function preparePlugin('), source.indexOf('async function ensurePlugin('))
const body = source.slice(source.indexOf('async function ensurePlugin('), source.indexOf('async function serve('))
const installBody = source.slice(source.indexOf('async function ensureDsh('), source.indexOf('async function ensureProfile('))
function fixture(saved, installed = true, fail = () => false) {
  const files = new Map([['/extension/vendor/kode-dsh.tgz', 'archive'], ['/data/plugin.stamp', saved]])
  if (installed) files.set('/home/profiles/kode/node_modules/@kode/dsh/package.json', '{}')
  const calls = [], preparations = []
  const mocks = {
    join: posix.join, resolve: posix.resolve, here: '/extension', data: '/data', dshHome: '/home', PROFILE: 'kode', dshVersion: 'new',
    existsSync: p => files.has(p), readFile: async p => files.get(p), integrationReady: async p => files.has(p),
    createHash: () => ({ update: () => ({ digest: () => 'hash' }) }),
    progress() {}, log() {}, async mkdir() {}, async copyFile() {},
    withProfileLock: fn => fn(), async recoverPluginOperation() {}, async prepareProfile() {}, damagedPlugin,
    async ensureDsh(required) { preparations.push(required) },
    runDsh(_dsh, args, options = {}) {
      assert.equal(options.preload, true)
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
  return { fn, calls, files, preparations }
}
function dshFixture({ dsh = true, pnpm = false, marker = true } = {}) {
  const files = new Map()
  if (dsh) {
    files.set('/data/runtime/node_modules/@deepseek-ai/dsh/package.json', '{"version":"new"}')
    files.set('/data/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js', '')
  }
  if (pnpm) {
    files.set('/data/runtime/node_modules/pnpm/package.json', '{"version":"pnpm-new"}')
    files.set('/data/runtime/node_modules/pnpm/bin/pnpm.mjs', '')
  }
  if (marker) files.set('/data/runtime/install.complete', 'new\n')
  const installs = [], quarantines = [], messages = []
  const mocks = {
    env: {}, trimOptionalEngines: async () => {},
    join: posix.join, runtime: '/data/runtime', data: '/data', dshVersion: 'new', pnpmVersion: 'pnpm-new',
    existsSync: p => files.has(p),
    packageReady: async (manifest, version, entry) => {
      if (!files.has(entry)) return false
      try { return JSON.parse(files.get(manifest)).version === version } catch { return false }
    },
    rm: async p => files.delete(p),
    progress(...args) { messages.push(args) }, log() {},
    writeFile: async (p, v) => files.set(p, v),
    quarantineDependencies: async () => { quarantines.push(true) },
    installWithRegistryFallback: async (_run, args) => {
      installs.push(args)
      files.set('/data/runtime/node_modules/@deepseek-ai/dsh/package.json', '{"version":"new"}')
      files.set('/data/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js', '')
      files.set('/data/runtime/node_modules/pnpm/package.json', '{"version":"pnpm-new"}')
      files.set('/data/runtime/node_modules/pnpm/bin/pnpm.mjs', '')
      files.set('/data/runtime/install.complete', 'new\n')
    },
    run() {},
  }
  const fn = compileFunction(`${installBody}; return ensureDsh`, Object.keys(mocks))(...Object.values(mocks))
  return { fn, installs, quarantines, files, messages }
}
test('preparePlugin reuses only when installed stamp sha256 matches vendor archive and installs immediately on upgraded vendor tgz or pending archive', async t => {
  const data = await mkdtemp(join(tmpdir(), 'kode-pending-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const sha = text => createHash('sha256').update(text).digest('hex')
  const stamp = join(data, 'plugin.stamp'), pending = join(data, 'plugin.pending.tgz')
  const vendorTgz = join(data, 'vendor/kode-dsh.tgz')
  await mkdir(join(data, 'vendor'))
  await writeFile(vendorTgz, 'v1 build')
  const v1Stamp = `new:${sha('v1 build')}`
  await writeFile(stamp, v1Stamp)
  let reads = 0, installs = 0, healthy = true
  const mocks = {
    join, here: data, data, profileDirectory: data, dshVersion: 'new',
    lifetime: new AbortController(), log() {}, progress() {},
    createHash, existsSync: (await import('node:fs')).existsSync, readFile,
    stageUpgrade: (...args) => { reads++; return stageUpgrade(...args) },
    withProfileLock: fn => fn(), async recoverPluginOperation() {},
    integrationReady: async () => healthy, installPlugin: async () => { installs++ },
  }
  const prepare = compileFunction(`${prepareBody}; return preparePlugin`, Object.keys(mocks))(...Object.values(mocks))

  // 1. Matching sha256 + no pending + healthy -> fast path reuses installed plugin without reinstalling.
  const launcher = {}
  const check = await prepare(launcher)
  assert.equal(reads, 0)
  assert.equal(installs, 0)
  assert.equal(launcher.installedStamp, v1Stamp)

  // 2. If vendor/kode-dsh.tgz is replaced on disk while Host is already running, check() stages plugin.pending.tgz.
  await writeFile(vendorTgz, 'new build')
  await check()
  assert.equal(reads, 1)
  assert.equal(await readFile(pending, 'utf8'), 'new build')
  assert.equal(await readFile(stamp, 'utf8'), v1Stamp)
  assert.equal(installs, 0)

  // 3. Pending tarball present -> next launch installs instead of taking fast path (even if stamp matches vendor).
  await prepare({})
  assert.equal(installs, 1, 'staged pending update must be installed on next launch')
  await writeFile(vendorTgz, 'v1 build')
  await prepare({})
  assert.equal(installs, 2, 'presence of plugin.pending.tgz must bypass fast path even when stamp matches vendor')
  await rm(pending)

  // 4. App upgrade without plugin.pending.tgz (vendor/kode-dsh.tgz sha256 != plugin.stamp sha256) -> installs on FIRST restart!
  await writeFile(vendorTgz, 'upgraded app build')
  const upgradedLauncher = {}
  const upgradedCheck = await prepare(upgradedLauncher)
  assert.equal(installs, 3, 'mismatched vendor/kode-dsh.tgz sha256 must install immediately on first restart without waiting for a second restart')
  assert.equal(upgradedCheck, undefined)
  assert.equal(upgradedLauncher.installedStamp, undefined)

  // 5. Restore matching vendor sha256, then verify damaged installation and empty stamp both install.
  await writeFile(vendorTgz, 'v1 build')
  healthy = false
  await prepare({})
  assert.equal(installs, 4, 'damaged installation must be repaired before serving')
  healthy = true
  await writeFile(stamp, '')
  await prepare({})
  assert.equal(installs, 5, 'first launch must not defer installation')
})

test('a staged archive is promoted by the normal verified install path', async () => {
  const f = fixture('new:old-hash')
  f.files.set('/data/plugin.pending.tgz', 'archive')
  await f.fn('dsh')
  assert.deepEqual(f.calls, ['offline'])
  assert.equal(f.files.get('/data/packages/kode-dsh-hash.tgz'), 'archive')
  assert.equal(f.files.has('/data/plugin.pending.tgz'), false)
  assert.equal(f.files.get('/data/plugin.stamp'), 'new:hash\n')
})

test('runtime upgrade and legacy stamps reinstall the integration', async () => {
  for (const stamp of ['hash', 'old:hash']) {
    const f = fixture(stamp); await f.fn('dsh')
    assert.deepEqual(f.preparations, [true])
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
    assert.deepEqual(f.preparations, [])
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

test('ensureDsh installs and upgrades the launcher-owned pnpm runtime with dsh', async () => {
  const expected = {
    entry: '/data/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
    pnpm: '/data/runtime/node_modules/pnpm/bin/pnpm.mjs',
  }
  const fresh = dshFixture({ dsh: false, pnpm: false, marker: false })
  assert.deepEqual(await fresh.fn(), expected)
  assert.equal(fresh.quarantines.length, 1)
  assert.equal(fresh.installs.length, 1)
  assert.ok(fresh.messages.some(([step, zh, en]) => step === 2 && /DSH/i.test(zh) && /DSH/i.test(en)))
  assert.deepEqual(fresh.installs[0].slice(-2), ['@deepseek-ai/dsh@new', 'pnpm@pnpm-new'])

  const legacy = dshFixture({ dsh: true, pnpm: false, marker: true })
  assert.deepEqual(await legacy.fn(), expected)
  assert.equal(legacy.installs.length, 0, 'serving a healthy profile must work offline without pnpm')
  assert.deepEqual(await legacy.fn(true), expected)
  assert.equal(legacy.quarantines.length, 0)
  assert.equal(legacy.installs.length, 1)
  assert.ok(legacy.messages.some(([step, zh, en]) => step === 2 && /pnpm/i.test(zh) && /pnpm/i.test(en)))
  assert.deepEqual(legacy.installs[0].slice(-2), ['@deepseek-ai/dsh@new', 'pnpm@pnpm-new'])

  const ready = dshFixture({ dsh: true, pnpm: true, marker: true })
  assert.deepEqual(await ready.fn(), expected)
  assert.deepEqual(await ready.fn(true), expected)
  assert.equal(ready.installs.length, 0)

  const interrupted = dshFixture({ dsh: true, pnpm: true, marker: false })
  await interrupted.fn()
  assert.equal(interrupted.installs.length, 1, 'partial runtime must not be trusted')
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

test('only a vendored upgrade exempts the locked local version from pnpm release-age lookup', async t => {
  const home = await mkdtemp(join(tmpdir(), 'kode-pnpm-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const profile = join(home, 'profiles', 'kode')
  await mkdir(profile, { recursive: true })
  const workspace = join(profile, 'pnpm-workspace.yaml')
  const settings = "minimumReleaseAge: 120\nminimumReleaseAgeExclude: ['other@1.0.0']\n"
  await writeFile(workspace, settings)
  const preload = new URL('../kode-extension/bin/install-spec.mjs', import.meta.url)
  const spec = '@kode/dsh@file:' + join(home, 'cache dir', 'kode-dsh-112233445566.tgz')
  function check(target, overrides = {}) {
    const env = { ...process.env, DSH_HOME: home, PNPM_CONFIG_MINIMUM_RELEASE_AGE: '120' }
    delete env.PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE
    delete env.pnpm_config_minimum_release_age_exclude
    const script = `console.log(JSON.stringify([process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE,
      JSON.parse(process.env.PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE ?? 'null')]))`
    const result = spawnSync(process.execPath, ['--import', preload.href, '-e', script,
      'plugin', '--profile', 'kode', 'add', target], { env: { ...env, ...overrides }, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(result.stdout)
  }
  assert.deepEqual(check(spec), ['120', null]) // fresh install
  const lock = join(profile, 'pnpm-lock.yaml')
  const ref = 'file:../cache dir/kode-dsh-aabbccddeeff.tgz'
  const yaml = `lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      '@kode/dsh':
        version: ${ref}
packages:
  '@kode/dsh@${ref}':
    resolution: {integrity: sha512-fixture}
    version: 0.1.0
`
  await writeFile(lock, yaml)
  assert.deepEqual(check(spec), ['120', ['other@1.0.0', '@kode/dsh@0.1.0']])
  assert.deepEqual(check(spec, { PNPM_CONFIG_MINIMUM_RELEASE_AGE_EXCLUDE: '["prev"]' }),
    ['120', ['prev', '@kode/dsh@0.1.0']])
  assert.deepEqual(check(spec, { pnpm_config_minimum_release_age_exclude: 'prev' }),
    ['120', ['prev', '@kode/dsh@0.1.0']])
  assert.deepEqual(check(spec.replace('kode-dsh-112233445566.tgz', 'custom.tgz')), ['120', null])
  assert.deepEqual(check('@kode/dsh@latest'), ['120', null])
  assert.equal(await readFile(workspace, 'utf8'), settings)
  assert.equal(await readFile(lock, 'utf8'), yaml)
  await writeFile(lock, yaml.replaceAll(ref, '0.1.0'))
  assert.deepEqual(check(spec), ['120', null])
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

test('run-dsh.mjs invokes the installed DSH CLI with the launcher package manager', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-run-dsh-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entry = join(root, 'dsh-entry.mjs')
  await writeFile(entry, `
    export async function runCli(options) {
      process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), packageManager: options.packageManager }))
    }
  `)
  const packageManager = {
    command: '/node/node',
    args: ['/runtime/node_modules/pnpm/bin/pnpm.mjs'],
    env: { PATH: '/node:/usr/bin' },
  }
  const runner = fileURLToPath(new URL('../kode-extension/bin/run-dsh.mjs', import.meta.url))
  const result = spawnSync(process.execPath, [runner, entry, JSON.stringify(packageManager), 'plugin', '--profile', 'kode'], { encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {
    argv: ['plugin', '--profile', 'kode'],
    packageManager,
  })
})

test('dshCommand launches the pinned DSH JS entrypoint directly, without .cmd shells', () => {
  const start = source.indexOf('function dshCommand(')
  const end = source.indexOf('async function runDsh(', start)
  const command = compileFunction(source.slice(start, end) + '; return dshCommand',
    ['installSpec', 'dshRunner'])('file:///extension/bin/install-spec.mjs', '/extension/bin/run-dsh.mjs')
  const dsh = {
    node: '/node/node',
    entry: '/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js',
    packageManager: { command: '/node/node', args: ['/runtime/node_modules/pnpm/bin/pnpm.mjs'], env: { PATH: '/node' } },
  }
  assert.deepEqual(command(dsh, ['--profile', 'kode']), ['/node/node', [
    '/extension/bin/run-dsh.mjs',
    dsh.entry,
    JSON.stringify(dsh.packageManager),
    '--profile',
    'kode',
  ]])
  assert.deepEqual(command(dsh, ['plugin', '--profile', 'kode'], { preload: true }), ['/node/node', [
    '--import',
    'file:///extension/bin/install-spec.mjs',
    '/extension/bin/run-dsh.mjs',
    dsh.entry,
    JSON.stringify(dsh.packageManager),
    'plugin',
    '--profile',
    'kode',
  ]])
})

test('Windows launcher invokes npm directly, without .cmd shells', () => {
  const start = source.indexOf('function launchCommand(')
  const end = source.indexOf('async function run(', start)
  const mock = compileFunction(source.slice(start, end) + '; return launchCommand', [
    'process', 'dirname', 'env', 'delimiter', 'join', 'existsSync',
  ])({ platform: 'win32', execPath: '/node/node.exe' }, p => p.slice(0, p.lastIndexOf('/')),
    { PATH: '/another-node' }, ';', posix.join, path => path === '/node/node_modules/npm/bin/npm-cli.js')
  assert.deepEqual(mock('npm', ['install', '--prefix', 'path with spaces']), [
    'node.exe', ['/node/node_modules/npm/bin/npm-cli.js', 'install', '--prefix', 'path with spaces'],
  ])
})
