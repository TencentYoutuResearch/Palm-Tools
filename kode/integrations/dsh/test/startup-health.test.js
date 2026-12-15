import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { clearStaleLock, damagedPlugin, installWithRegistryFallback, packageReady, probeLocalStyles,
  quarantineDependencies, quarantineProfile, startupEnvironment } from '../kode-extension/bin/startup-health.mjs'

test('extension subprocesses merge bypass exclusions and drop inherited Node hooks', () => {
  const parent = { NO_PROXY: 'private.test,localhost', no_proxy: 'mirror.test', NODE_OPTIONS: '--require=old.js',
    NODE_path: '/other', HTTPS_PROXY: 'http://proxy', DSH_HOME: '/default' }
  const env = startupEnvironment(parent, '/host')
  assert.equal(env.NO_PROXY, 'private.test,localhost,mirror.test,127.0.0.1,::1,[::1]')
  assert.equal(env.no_proxy, env.NO_PROXY)
  assert.equal(env.HTTPS_PROXY, parent.HTTPS_PROXY)
  assert.equal(env.DSH_HOME, '/host')
  assert.equal(env.NODE_OPTIONS, undefined)
  assert.equal(env.NODE_path, undefined)
  assert.ok(parent.NODE_OPTIONS)
})

test('stale installation locks are removed while concurrent and fresh locks are retained', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-stale-lock-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const lock = join(dir, 'package.json.lock')
  const log = []
  const clean = () => clearStaleLock(lock, (...args) => log.push(args))
  await writeFile(lock, `${process.pid}\n`)
  await utimes(lock, 0, 0)
  assert.equal(await clean(), false)
  await writeFile(lock, '2147483647\n')
  assert.equal(await clean(), true)
  await assert.rejects(readFile(lock), { code: 'ENOENT' })
  await writeFile(lock, '')
  assert.equal(await clean(), false)
  await utimes(lock, 0, 0)
  assert.equal(await clean(), true)
  assert.equal(log.length, 2)
})

test('partial, mismatched and non-executable runtimes can be moved aside without touching profile data', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kode-damaged-cache-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const manifest = join(dir, 'node_modules/node/package.json')
  const entry = join(dirname(manifest), 'bin/node')
  await mkdir(dirname(entry), { recursive: true })
  await writeFile(manifest, '{"version":"24.22.3"}')
  for (const path of ['cordis.yml', 'sessions.sqlite', 'pnpm-lock.yaml', 'node_modules/node/unexpected.sqlite']) {
    await writeFile(join(dir, path), 'preserve')
  }
  assert.equal(await packageReady(manifest, '24.22.3', entry, true), false)
  await writeFile(entry, 'fixture', { mode: 0o600 })
  assert.equal(await packageReady(manifest, 'wrong', entry), false)
  if (process.platform !== 'win32') assert.equal(await packageReady(manifest, '24.22.3', entry, true), false)
  let quarantine
  assert.equal(await quarantineDependencies(dir, (_, path) => { quarantine = path }), true)
  await assert.rejects(readFile(entry), { code: 'ENOENT' })
  assert.equal(await readFile(join(quarantine, 'node_modules/node/unexpected.sqlite'), 'utf8'), 'preserve')
  for (const path of ['cordis.yml', 'sessions.sqlite', 'pnpm-lock.yaml']) {
    assert.equal(await readFile(join(dir, path), 'utf8'), 'preserve')
  }
})

test('missing linked packages indicate damage, missing offline cache entries do not', () => {
  assert.equal(damagedPlugin(' ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND  Could not install from packages/chat'), true)
  assert.equal(damagedPlugin('ERR_PNPM_NO_OFFLINE_TARBALL'), false)
})

async function profileFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kode-profile-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const packages = join(dir, 'packages')
  const manifest = join(dir, 'package.json')
  const lock = join(dir, 'pnpm-lock.yaml')
  await mkdir(packages)
  const repair = failure => quarantineProfile(dir, packages, () => {}, failure)
  return { dir, packages, manifest, lock, repair }
}

test('preflight backs up only broken local integration metadata even without node_modules', async t => {
  const { dir, packages, manifest, lock, repair } = await profileFixture(t)
  await writeFile(join(packages, 'other.tgz'), 'different package')
  await writeFile(join(packages, 'kode-dsh-000000000000.tgz'), 'truncated')
  for (const spec of ['file:packages/other.tgz', 'file:packages/kode-dsh-123456abcdef.tgz',
    'file:packages/kode-dsh-000000000000.tgz', 'link:packages/chat', null]) {
    const pkg = { dependencies: { 'dsh-charts': 'latest', '@kode/dsh': spec }, dsh: { profile: { bundles: ['@kode/dsh', 'dsh-charts'] } } }
    const before = JSON.stringify(pkg)
    await writeFile(manifest, before)
    await writeFile(lock, "lockfileVersion: '9.0'\n")
    const entries = await readdir(dir)
    await repair()
    const backups = (await readdir(dir)).filter(name => !entries.includes(name))
    assert.equal(backups.length, 1)
    assert.equal(await readFile(join(dir, backups[0], 'package.json'), 'utf8'), before)
    assert.equal(await readFile(join(dir, backups[0], 'pnpm-lock.yaml'), 'utf8'), "lockfileVersion: '9.0'\n")
    delete pkg.dependencies['@kode/dsh']
    assert.deepEqual(JSON.parse(await readFile(manifest)), pkg)
    await assert.rejects(readFile(lock), { code: 'ENOENT' })
  }
})

test('only dangling Kode component links are stripped from direct dependencies', async t => {
  const { packages, manifest, repair } = await profileFixture(t)
  await mkdir(join(packages, 'chat'))
  const keep = { '@kode/dsh-chat': 'link:packages/chat', 'dsh-charts': 'link:packages/charts', '@kode/dsh': '^1' }
  await writeFile(manifest, JSON.stringify({ dependencies: { ...keep, '@kode/dsh-browser': 'link:packages/browser' } }))
  await repair()
  assert.deepEqual(JSON.parse(await readFile(manifest)), { dependencies: keep })
})

test('preflight detects broken transitive links and malformed YAML, preserving healthy locks and packages', async t => {
  const { dir, packages, manifest, lock, repair } = await profileFixture(t)
  await mkdir(join(packages, 'chat'))
  const name = `kode-dsh-${createHash('sha256').update('archive').digest('hex').slice(0, 12)}.tgz`
  await writeFile(join(packages, name), 'archive')
  const pkg = JSON.stringify({ dependencies: { '@kode/dsh': `file:packages/${name}` } })
  const yaml = "lockfileVersion: '9.0'\nsnapshots:\n  plugin:\n    dependencies:\n      '@kode/dsh-chat': 'link:<root>/packages/chat'\n"
  await writeFile(manifest, pkg)
  await writeFile(lock, yaml)
  await repair()
  assert.equal(await readFile(manifest, 'utf8'), pkg)
  assert.equal(await readFile(lock, 'utf8'), yaml)
  await rm(join(packages, 'chat'), { recursive: true })
  await repair()
  await assert.rejects(readFile(lock), { code: 'ENOENT' })
  await writeFile(lock, "lockfileVersion: '9.0'\nsnapshots: [")
  await repair()
  await assert.rejects(readFile(lock), { code: 'ENOENT' })
  const entries = await readdir(dir)
  await repair()
  assert.deepEqual(await readdir(dir), entries)
})

test('a pnpm link error quarantines even a syntactically valid lock with no visible broken links', async t => {
  const { dir, lock, repair } = await profileFixture(t)
  await writeFile(lock, "lockfileVersion: '9.0'\n")
  await repair('ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND')
  await assert.rejects(readFile(lock), { code: 'ENOENT' })
  const backup = (await readdir(dir)).find(name => name.startsWith('.kode-dependencies-'))
  assert.equal(await readFile(join(dir, backup, 'pnpm-lock.yaml'), 'utf8'), "lockfileVersion: '9.0'\n")
})

test('repair refuses unreadable manifests and linked files before moving any data', async t => {
  const { dir, manifest, lock, repair } = await profileFixture(t)
  await writeFile(manifest, '{')
  await writeFile(lock, 'broken')
  await assert.rejects(repair('ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND'), SyntaxError)
  assert.equal(await readFile(manifest, 'utf8'), '{')
  assert.equal(await readFile(lock, 'utf8'), 'broken')
  if (process.platform === 'win32') return
  await rm(manifest)
  await symlink(lock, manifest)
  await assert.rejects(repair(), /linked DSH profile files/)
  assert.equal((await readdir(dir)).some(path => path.startsWith('.kode-dependencies-')), false)
})

test('a package missing from the configured npm registry is retried once against npmjs', async () => {
  const calls = []
  const run = async (_command, args) => {
    calls.push(args)
    if (calls.length === 1) throw Object.assign(new Error('install failed'), { output: 'npm error code E404' })
  }
  await installWithRegistryFallback(run, ['install', '@deepseek-ai/dsh'], () => {})
  assert.equal(calls.length, 2)
  assert.ok(calls[1].includes('--registry=https://registry.npmjs.org'))
  assert.ok(calls[1].includes('--@deepseek-ai:registry=https://registry.npmjs.org'))

  const offline = Object.assign(new Error('network down'), { output: 'ECONNREFUSED' })
  await assert.rejects(installWithRegistryFallback(async () => { throw offline }, [], () => {}), offline)
})

test('local startup probe follows owner login and checks same-origin stylesheet MIME', async t => {
  let cssType = 'text/css; charset=utf-8'
  const server = createServer((req, res) => {
    if (req.url === '/?token=fixture') return res.writeHead(302, { location: '/', 'set-cookie': 'owner=fixture; HttpOnly' }).end()
    if (req.headers.cookie !== 'owner=fixture') return res.writeHead(401).end()
    if (req.url === '/') return res.writeHead(200, { 'content-type': 'text/html' })
      .end("<link href='/bundle.css' rel='stylesheet'><link rel='stylesheet' href='https://example.com/ignore.css'>")
    if (req.url === '/bundle.css' && req.method === 'HEAD') return res.writeHead(200, { 'content-type': cssType }).end()
    res.writeHead(404).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const url = new URL('/?token=fixture', `http://127.0.0.1:${server.address().port}`)
  assert.deepEqual(await probeLocalStyles(url), { stylesheets: 1 })
  cssType = 'text/html'
  await assert.rejects(probeLocalStyles(url), /stylesheet health check failed/)
  await assert.rejects(probeLocalStyles('http://example.com/'), /requires a loopback URL/)
})
