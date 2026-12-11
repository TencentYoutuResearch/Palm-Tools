import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { applyPlan, hashFile, livePluginPaths, normalizeFiles, reloadHint, runningDshHome, statusReport, syncPlan, DEFAULT_PROFILE, WATCH_FILES, BROWSER_CLIENT_FILES } from '../scripts/live-plugin.js'

const sha = value => createHash('sha256').update(value).digest('hex')
async function file(path, content) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, content)
}
async function fixture(t, values = {}) {
  const root = await mkdtemp(join(tmpdir(), 'kode-live-plugin-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home'), data = join(root, 'data'), source = join(root, 'source')
  const pluginRoot = join(home, '.dsh', 'profiles', DEFAULT_PROFILE, 'node_modules', '@kode', 'dsh')
  await file(join(pluginRoot, 'package.json'), '{"name":"@kode/dsh"}')
  const defaults = Object.fromEntries(WATCH_FILES.map(name => [name, `${name}:old`]))
  for (const [name, content] of Object.entries({ ...defaults, ...values })) {
    await file(join(pluginRoot, name), defaults[name])
    await file(join(source, name), content)
  }
  return { root, home, data, source, pluginRoot }
}

test('live home is DSH_HOME, never the legacy extension data directory', async t => {
  const { root, data } = await fixture(t)
  await file(join(data, 'dsh-home', 'profiles', 'kode', 'node_modules', '@kode', 'dsh', 'package.json'), '{}')
  const paths = livePluginPaths({ env: { DSH_HOME: join(root, 'custom'), KODE_EXTENSION_DATA: data }, home: join(root, 'unused') })
  assert.equal(paths.dshHome, join(root, 'custom'))
  assert.equal(paths.dshHomeSource, 'DSH_HOME')
  assert.equal(paths.pluginRoot, join(root, 'custom', 'profiles', 'kode', 'node_modules', '@kode', 'dsh'))
  assert.deepEqual(paths.staleHomes, [join(data, 'dsh-home')])
})

test('without DSH_HOME the live home defaults to ~/.dsh like start.mjs', async t => {
  const { home, data } = await fixture(t)
  await file(join(data, 'dsh-home', 'profiles', 'kode', 'node_modules', '@kode', 'dsh', 'package.json'), '{}')
  const paths = livePluginPaths({ env: { KODE_EXTENSION_DATA: data }, home })
  assert.equal(paths.dshHome, join(home, '.dsh'))
  assert.equal(paths.dshHomeSource, 'default')
  assert.deepEqual(paths.staleHomes, [join(data, 'dsh-home')])
  assert.deepEqual(livePluginPaths({ env: {}, home }).staleHomes, [])
})

test('the legacy directory is not flagged when it is the resolved DSH_HOME', async t => {
  const { data } = await fixture(t)
  await file(join(data, 'dsh-home', 'profiles', 'kode', 'node_modules', '@kode', 'dsh', 'package.json'), '{}')
  const paths = livePluginPaths({ env: { DSH_HOME: join(data, 'dsh-home'), KODE_EXTENSION_DATA: data }, home: join(data, 'unused') })
  assert.deepEqual(paths.staleHomes, [])
})

test('running host environment is cross-checked against the resolved home', async t => {
  const { home, data, pluginRoot } = await fixture(t, { 'src/remote-install.mjs': 'installer:new' })
  const run = (command, args) => {
    if (args[0] === '-eo') return '91536 node /runtime/node_modules/.bin/dsh --profile kode --no-open --host 127.0.0.1 --port 0\n'
    assert.deepEqual(args, ['eww', '-p', '91536'])
    return `HOME=${home} DSH_HOME=${join(home, '.dsh')} KODE_EXTENSION_DATA=${data}\n`
  }
  assert.equal(runningDshHome({ run }), join(home, '.dsh'))
  const report = await statusReport(livePluginPaths({ env: { KODE_EXTENSION_DATA: data }, home }), { running: () => runningDshHome({ run }), files: ['src/remote-install.mjs'] })
  assert.equal(report.mismatch, false)
  assert.equal(report.manifest, true)
  assert.equal(report.files['src/remote-install.mjs'].sha256, sha('src/remote-install.mjs:old'))
  assert.equal(pluginRoot, report.pluginRoot)
  const mismatch = await statusReport(livePluginPaths({ env: {}, home }), { running: () => join(data, 'dsh-home'), files: WATCH_FILES })
  assert.equal(mismatch.mismatch, true)
  assert.equal(mismatch.files['src/project-hosts.js'].sha256, sha('src/project-hosts.js:old'))
})

test('normalizeFiles refuses absolute paths and traversal outside the plugin', () => {
  assert.deepEqual(normalizeFiles([' src/a.js ', 'src/a.js', 'lib/agent-client.js']), ['src/a.js', 'lib/agent-client.js'])
  assert.throws(() => normalizeFiles(['/tmp/agent-client.js']), /无效的相对路径/)
  assert.throws(() => normalizeFiles(['src/../../etc/passwd']), /无效的相对路径/)
})

test('sync refuses an uninstalled plugin and missing source files', async t => {
  const { source, pluginRoot } = await fixture(t)
  await assert.rejects(() => syncPlan({ source, pluginRoot: join(pluginRoot, 'absent'), files: ['src/a.js'] }), /不是已安装的/)
  await assert.rejects(() => syncPlan({ source, pluginRoot, files: ['src/a.js'] }), /缺少源文件/)
})

test('sync plans only named files, rejects traversal and leaves the tree alone without apply', async t => {
  const { source, pluginRoot } = await fixture(t, {
    'src/project-hosts.js': 'hosts:new',
    'src/remote-deploy.js': 'deploy:new',
    'src/remote-install.mjs': 'installer:new',
  })
  const plan = await syncPlan({ source, pluginRoot, files: ['src/project-hosts.js', 'src/remote-install.mjs', 'lib/agent-client.js'] })
  assert.deepEqual(plan.map(entry => entry.file), ['src/project-hosts.js', 'src/remote-install.mjs', 'lib/agent-client.js'])
  assert.deepEqual(plan.filter(entry => entry.before?.sha256 !== entry.after.sha256).map(entry => entry.file), ['src/project-hosts.js', 'src/remote-install.mjs'])
  assert.equal(plan[0].before.sha256, sha('src/project-hosts.js:old'))
  assert.equal(plan[0].after.sha256, sha('hosts:new'))
  await assert.rejects(() => syncPlan({ source, pluginRoot, files: ['../package.json'] }), /无效的相对路径/)
  assert.equal(await readFile(join(pluginRoot, 'src/project-hosts.js'), 'utf8'), 'src/project-hosts.js:old')
})

test('apply writes only the changed files and the supplied client bundle', async t => {
  const { root, source, pluginRoot } = await fixture(t, {
    'src/remote-install.mjs': 'installer:new',
    'src/agent-client/workspace-sidebar.js': 'sidebar:new',
    'lib/agent-client.js': 'client:old',
  })
  const bundle = join(root, 'clean-client.js')
  await file(bundle, 'client:new')
  const plan = await syncPlan({ source, pluginRoot, files: WATCH_FILES, bundle })
  const applied = await applyPlan(plan, pluginRoot)
  assert.deepEqual(applied, ['src/remote-install.mjs', 'src/agent-client/workspace-sidebar.js', 'lib/agent-client.js'])
  assert.equal(await readFile(join(pluginRoot, 'lib/agent-client.js'), 'utf8'), 'client:new')
  assert.equal(await readFile(join(pluginRoot, 'src/remote-install.mjs'), 'utf8'), 'installer:new')
  assert.equal(await readFile(join(pluginRoot, 'package.json'), 'utf8'), '{"name":"@kode/dsh"}')
  assert.deepEqual(await applyPlan(await syncPlan({ source, pluginRoot, files: WATCH_FILES, bundle }), pluginRoot), [])
})

test('reload hint separates hot-reloaded client code from cached server modules', async t => {
  const { source, pluginRoot } = await fixture(t, {
    'src/remote-install.mjs': 'installer:new',
    'src/agent-client/workspace-sidebar.js': 'sidebar:new',
    'lib/agent-client.js': 'client:new',
  })
  const plan = await syncPlan({ source, pluginRoot, files: WATCH_FILES, bundle: join(source, 'lib/agent-client.js') })
  assert.deepEqual(reloadHint(plan), { serverSide: ['src/remote-install.mjs'], hotReload: true, restartRequired: true })
  assert.deepEqual(reloadHint(plan.filter(entry => entry.file === 'src/agent-client/workspace-sidebar.js')), { serverSide: [], hotReload: false, restartRequired: false })
  assert.equal((await hashFile(join(pluginRoot, 'src/remote-install.mjs'))).size, 'src/remote-install.mjs:old'.length)
})

test('browser sync updates the actual bundled dependency as well as its source copy', async t => {
  const { source, pluginRoot } = await fixture(t)
  const [sourceCopy, installedClient] = BROWSER_CLIENT_FILES
  await file(join(source, sourceCopy), 'native-browser')
  await file(join(pluginRoot, sourceCopy), 'old-source')
  await file(join(pluginRoot, installedClient), 'old-active-client')
  const plan = await syncPlan({ source, pluginRoot, files: BROWSER_CLIENT_FILES })
  assert.equal(plan[0].from, plan[1].from)
  assert.equal(reloadHint(plan).hotReload, true)
  assert.equal(reloadHint(plan).restartRequired, false)
  assert.deepEqual(await applyPlan(plan, pluginRoot), BROWSER_CLIENT_FILES)
  for (const path of BROWSER_CLIENT_FILES) {
    assert.equal(await readFile(join(pluginRoot, path), 'utf8'), 'native-browser')
  }
})

test('status identifies the explicitly linked extension and both browser bundles', async t => {
  const { root, home, pluginRoot } = await fixture(t)
  const extensionRoot = join(root, 'extensions')
  const data = join(extensionRoot, 'data', 'kode.new-ui')
  const linked = join(root, 'linked')
  await file(join(extensionRoot, 'registry.json'), JSON.stringify({
    extensions: { 'kode.new-ui': { source: { kind: 'link', path: linked } } },
  }))
  await file(join(linked, 'vendor/kode-dsh.tgz'), 'stale-archive')
  await file(join(pluginRoot, BROWSER_CLIENT_FILES[0]), 'new-source')
  await file(join(pluginRoot, BROWSER_CLIENT_FILES[1]), 'old-active-client')
  const report = await statusReport(livePluginPaths({ env: { KODE_EXTENSION_DATA: data }, home }), { running: () => null })
  assert.deepEqual(report.extension, { linked, archive: sha('stale-archive') })
  assert.equal(report.files[BROWSER_CLIENT_FILES[0]].sha256, sha('new-source'))
  assert.equal(report.files[BROWSER_CLIENT_FILES[1]].sha256, sha('old-active-client'))
})
