import { startBrowserFixture } from './browser-fixture.mjs'
/** Real Electron/engine smoke in a disposable profile, no live Kode data. */
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join, dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawn } from 'node:child_process'
import assert from 'node:assert/strict'
import { runWalkthrough } from './walkthrough.mjs'
import { createRequire } from 'node:module'
import { EngineClient } from '../engine-client.mjs'

const shell = dirname(dirname(fileURLToPath(import.meta.url)))
const dir = await mkdtemp(join(tmpdir(), 'kode-electron-smoke-'))
const fixture = join(dir, 'fixture')
const workbench = join(dir, 'workbench-connection.json')
const walkthrough = process.argv.includes('--walkthrough')
const actualDsh = walkthrough || process.env.KODE_ELECTRON_SMOKE_DSH === '1'
// A stuck backend or ConPTY must never hold the CI step open: the harness
// always terminates with a diagnostic instead of waiting for the job timeout.
const hardTimeout = setTimeout(() => {
  console.error('Smoke harness exceeded its hard timeout')
  process.exit(1)
}, actualDsh ? 780000 : 180000)
hardTimeout.unref()
let child, daemon, browserFixture
try {
  await mkdir(join(dir, 'empty-bundle'))
  await mkdir(fixture)
  const workspace = walkthrough ? join(dir, 'workspace') : dir
  if (walkthrough) {
    await mkdir(join(workspace, 'src'), { recursive: true })
    await mkdir(join(dir, 'outside'))
    await mkdir(join(dir, 'project-two'))
    await Promise.all([
      writeFile(join(workspace, 'README.md'), '# Walkthrough workspace\n'),
      writeFile(join(workspace, 'src', 'example.js'), 'export const walkthrough = true\n'),
      writeFile(join(workspace, '.hidden'), 'Hidden workspace fixture\n'),
      writeFile(join(dir, 'outside', 'outside.txt'), 'Outside the workspace\n'),
      writeFile(join(workspace, 'pixel.png'), Buffer.from(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64')),
    ])
  }
  const config = join(dir, 'config.toml')
  await writeFile(config, walkthrough ? [
    '[backends.walkthrough-pty]',
    'command = ' + JSON.stringify(process.execPath),
    'args = ["-e", "process.stdin.resume()"]',
    'enabled = true',
  ].join('\n') : '')
  await writeFile(join(dir, 'cloud-sync.json'), '{}')
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, tabs: [], config_path: config, session_view: walkthrough ? 'view' : 'tui',
    ...(walkthrough ? { cwd_history: { local: [workspace, join(dir, 'project-two')] } } : {}),
  }))
  await writeFile(join(fixture, 'kode-extension.json'), JSON.stringify({
    schema: 'kode.extension/v1', id: 'kode.new-ui', name: 'DSH smoke fixture', version: '0.1.0',
    engines: { kode: '>=0.2.2' }, capabilities: ['session.views', 'ui.panels'],
    backend: { command: process.execPath, args: ['server.mjs'], ready_timeout_secs: 15 },
    contributes: { sessionViews: [{ id: 'dsh', title: 'DSH smoke' }], panels: [{ id: 'panel', title: 'Panel smoke', path: '/panel' }] },
  }))
  await writeFile(join(fixture, 'server.mjs'), `
    import {createServer} from 'node:http'
    const server = createServer((req,res) => {
      res.writeHead(200, {'content-type':'text/html; charset=utf-8'})
      res.end('<!doctype html><title>Smoke</title><main id="smoke">'+req.url.split('?')[0]+'</main>')
    })
    server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({type:'kode.extension.ready',protocol_version:1,url:'http://127.0.0.1:'+server.address().port+'/'})))
    process.stdin.resume(); process.stdin.on('end', () => server.close(() => process.exit(0)))
  `, { mode: 0o700 })
  const inherited = walkthrough ? Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|LANG|LC_ALL|TMPDIR|TEMP|TMP|SystemRoot|ComSpec|PATHEXT|WINDIR|KODE_ENGINE_BIN|KODE_GUI_DIST|KODE_BUNDLED_EXTENSIONS_DIR)$/i.test(key))) : process.env
  if (!actualDsh) browserFixture = await startBrowserFixture()
  const env = {
    ...inherited, KODE_ELECTRON_SMOKE: '1', KODE_ELECTRON_SMOKE_CWD: workspace,
    KODE_ELECTRON_SMOKE_BROWSER_URL: browserFixture?.url ?? '',
    KODE_ELECTRON_SMOKE_FIXTURE: actualDsh ? '' : fixture, KODE_ELECTRON_SMOKE_DSH: actualDsh ? '1' : '0',
    KODE_DISABLE_SINGLE_INSTANCE: '1', KODE_DISABLE_AUTO_SETUP: '1', KODE_GUI_STATE_PATH: join(dir, 'state.json'),
    KODE_EXTENSIONS_DIR: join(dir, 'extensions'), KODE_MEMORY_ROOT: join(dir, 'memory'),
    KODE_WORKBENCH_CONNECTION: workbench, KODE_UNIFIED_HOSTS_PATH: join(dir, 'unified-hosts.json'),
    KODE_CLOUD_SYNC_CONFIG: join(dir, 'cloud-sync.json'), KODE_BRIDGE_PORT: '0',
    HOME: dir, DSH_HOME: join(dir, 'dsh-home'), XDG_CONFIG_HOME: join(dir, 'config'), XDG_DATA_HOME: join(dir, 'data'), KODE_ELECTRON_USER_DATA: join(dir, 'profile'),
    KODE_ENGINE_LOG_DIR: join(dir, 'logs'),
    SHELL: process.platform === 'win32' ? (process.env.ComSpec || process.env.COMSPEC || 'cmd.exe') : '/bin/sh',
    TERM: 'dumb', COLORTERM: '', NO_COLOR: '1', CI: '1', CODEX_CI: '1', FORCE_COLOR: '0', CLAUDE_CODE_CHILD_SESSION: '1',
    ...(process.platform === 'win32' ? { USERPROFILE: dir, APPDATA: join(dir, 'appdata'), LOCALAPPDATA: join(dir, 'localappdata') } : {}),
    ...(actualDsh ? {} : { KODE_BUNDLED_EXTENSIONS_DIR: join(dir, 'empty-bundle') }),
  }
  if (walkthrough && process.env.KODE_WALKTHROUGH_NPM_CACHE) {
    env.npm_config_cache = resolve(process.env.KODE_WALKTHROUGH_NPM_CACHE)
    env.npm_config_prefer_offline = 'true'
  }
  // Do not attach to or publish an externally supplied daemon connection.
  delete env.KODE_ENGINE_ATTACH
  if (!walkthrough && process.env.KODE_ELECTRON_SMOKE_ATTACH === '1') {
    const connection = join(dir, 'desktop-engine.json')
    const binary = env.KODE_ENGINE_BIN ?? join(shell, '../../target/debug', process.platform === 'win32' ? 'kode.exe' : 'kode')
    daemon = spawn(binary, ['desktop-engine', '--connection-file', connection], { env, stdio: ['ignore', 'ignore', 'inherit'] })
    const deadline = Date.now() + 10000
    for (;;) {
      try { JSON.parse(await readFile(connection, 'utf8')); break } catch {}
      if (daemon.exitCode != null || Date.now() >= deadline) throw new Error('Independent Rust engine did not start')
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    env.KODE_ENGINE_ATTACH = connection
  }
  delete env.KODE_ELECTRON_WALKTHROUGH
  if (walkthrough) {
    Object.assign(env, {
      KODE_ELECTRON_WALKTHROUGH: '1',
    })
  }
  const controller = new AbortController()
  const packaged = walkthrough ? undefined : process.env.KODE_ELECTRON_SMOKE_APP
  const executable = walkthrough ? createRequire(import.meta.url)('electron') : packaged
  child = spawn(executable ?? (process.platform === 'win32' ? join(shell, 'node_modules/electron/dist/electron.exe') : join(shell, 'node_modules/.bin/electron')), packaged ? [] : ['.'], {
    cwd: shell, env, stdio: [walkthrough ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  })
  let output = ''
  child.stdout.on('data', chunk => { output += chunk; process.stdout.write(chunk) })
  // Do not let the engine or extension backends inherit the CI step's stderr:
  // on Windows those processes can outlive Electron and hold the step open.
  child.stderr.on('data', chunk => process.stderr.write(chunk))
  const timeout = setTimeout(() => child.kill('SIGTERM'), actualDsh ? 720000 : 90000)
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  if (walkthrough) {
    try {
      await Promise.race([
        runWalkthrough(env.KODE_ELECTRON_USER_DATA, controller.signal),
        exited.then(code => { throw new Error('Electron exited during walkthrough: ' + code) }),
      ])
    } finally {
      controller.abort()
      child.stdin.on('error', () => {})
      child.stdin.end()
      const stop = setTimeout(() => child.kill('SIGKILL'), 10000)
      try { await exited } finally { clearTimeout(stop); clearTimeout(timeout) }
    }
  }
  const exitCode = await exited
  clearTimeout(timeout)
  clearTimeout(hardTimeout)
  assert.equal(exitCode, 0, 'Electron smoke process failed')
  if (!walkthrough) assert.match(output, /KODE_ELECTRON_SMOKE_OK/)
  if (!actualDsh) {
    const diagnostics = await readFile(join(env.KODE_ELECTRON_USER_DATA, 'view-diagnostics.jsonl'), 'utf8')
    const events = diagnostics.trim().split('\n').map(JSON.parse)
    assert.doesNotMatch(diagnostics, /fixture-secret/)
    assert.ok(events.some(event => event.event === 'restack'))
    assert.ok(events.some(event => event.event === 'js-error' && event.frames[0]?.line === 48))
  }
  if (daemon) {
    assert.equal(daemon.exitCode, null, 'An attached shell must leave its engine alive')
    const client = new EngineClient(() => {}, () => {}, () => {})
    await client.start('', env)
    try {
      const extensions = await client.invoke('extension_list')
      assert.ok(extensions.some(extension => extension.id === 'kode.new-ui' && extension.running?.pid), 'Extension backend remains online after GUI exit')
      console.log('KODE_ENGINE_ATTACH_OK')
    } finally { await client.stop() }
  }
} finally {
  browserFixture?.close()
  if (child && child.exitCode == null && child.signalCode == null) child.kill('SIGTERM')
  if (daemon && daemon.exitCode == null && daemon.signalCode == null) {
    daemon.kill('SIGTERM')
    await new Promise(resolve => {
      const timer = setTimeout(() => { if (daemon.exitCode == null && daemon.signalCode == null) daemon.kill('SIGKILL'); resolve() }, 5000)
      daemon.once('exit', () => { clearTimeout(timer); resolve() })
    })
  }
  // The shared workbench service normally survives the UI. Stop only the
  // service authenticated by this test's private connection document.
  try {
    const doc = JSON.parse(await readFile(workbench, 'utf8'))
    const url = new URL(doc.url)
    assert.equal(url.hostname, '127.0.0.1')
    assert.ok(resolve(doc.token_file).startsWith(resolve(dir) + sep))
    const token = (await readFile(doc.token_file, 'utf8')).trim()
    const response = await fetch(new URL('/api/v1/messaging/node', url), { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(1000) })
    const status = await response.json()
    if (Number.isSafeInteger(status.pid) && status.pid > 1) process.kill(status.pid, 'SIGINT')
  } catch { /* No test service started, or it is already gone. */ }
  // Windows may still hold the SQLite/extension files briefly after the
  // workbench service is asked to stop; retry the disposable profile cleanup.
  for (let attempt = 0; ; attempt++) {
    try { await rm(dir, { recursive: true, force: true }); break } catch (error) {
      if (!['EBUSY', 'EPERM'].includes(error.code)) throw error
      if (attempt >= 10) { console.warn('Smoke profile still locked, leaving it for the OS to clean up:', error.code); break }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }
  if (child) child.stderr?.destroy()
}
