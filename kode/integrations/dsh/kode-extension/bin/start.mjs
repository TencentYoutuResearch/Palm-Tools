#!/usr/bin/env node
/**
 * kode-new-ui backend: runs `dsh web` with the @kode/dsh integration and
 * reports its private URL to Kode.
 *
 * Kode extension backend contract (kode.extension/v1):
 * - print exactly one `{"type":"kode.extension.ready",...}` line on stdout;
 * - exit when stdin reaches EOF (Kode closed or disabled the extension).
 * Everything else goes to stderr, which Kode shows in Settings → Extensions.
 *
 * State lives in two places:
 * - $KODE_EXTENSION_DATA: runtime/ (pinned @deepseek-ai/dsh), packages/ and
 *   plugin.stamp (which vendored @kode/dsh build is installed).
 * - $DSH_HOME (default ~/.dsh): the `kode` profile and its installed plugins,
 *   including @kode/dsh. An older build used $KODE_EXTENSION_DATA/dsh-home;
 *   that directory may still exist but is no longer loaded. Check
 *   `node scripts/live-plugin.js status` before verifying or patching a plugin.
 *
 * @kode/dsh joins the Kode workbench service named by
 * $KODE_WORKBENCH_CONNECTION, which Kode passes because the manifest asks for
 * the `workbench` capability.
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withInstallLock } from './install-lock.mjs'
import { recoverStalePluginOperation } from './plugin-recovery.mjs'

const PROFILE = 'kode'
const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
const data = process.env.KODE_EXTENSION_DATA ?? join(here, '.data')
const pkg = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const dshVersion = process.env.KODE_NEW_UI_DSH_VERSION ?? pkg.kodeNewUi.dsh
const log = (...parts) => console.error('[kode-new-ui]', ...parts)
// Kode shows these while the user waits for the view.
const STEPS = 4
const progress = (step, message) => process.stdout.write(JSON.stringify({ type: 'kode.extension.progress', step, total: STEPS, message }) + '\n')

const [major, minor, patch] = process.versions.node.split('.').map(Number)
const fallbackNode = pkg.kodeNewUi?.fallbackNode
if (major < 18) fail(`dsh launcher needs Node.js >= 18 (or >= 24.9 directly), found ${process.version}`)
if (!fallbackNode && (major < 24 || (major === 24 && minor < 9))) {
  fail(`dsh needs Node.js >= 24.9, found ${process.version}`)
}
const connection = process.env.KODE_WORKBENCH_CONNECTION
if (!connection) fail('Kode did not pass KODE_WORKBENCH_CONNECTION')

const desktopHostUrl = existsSync(join(here, 'bin', 'desktop-host.mjs'))
  ? new URL('./desktop-host.mjs', import.meta.url)
  : new URL('../../src/desktop-host.mjs', import.meta.url)
const { existingDesktopHost, activeDshRuntime } = await import(desktopHostUrl)

// Kode holds stdin open from spawn, including while another launcher owns the
// install lock or while attached to an externally owned DSH Host.
const lifetime = new AbortController()
const stop = () => lifetime.abort()
process.stdin.on('end', stop)
process.stdin.on('close', stop)
process.stdin.resume()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)

let attached = await existingDesktopHost(connection)
if (!attached && await activeDshRuntime(connection)) {
  for (let attempt = 0; attempt < 6 && !attached && !lifetime.signal.aborted; attempt++) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 500)
      lifetime.signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
    })
    if (!lifetime.signal.aborted) attached = await existingDesktopHost(connection)
  }
}
if (attached) {
  process.stdout.write(JSON.stringify({ type: 'kode.extension.ready', protocol_version: 1, url: attached.url }) + '\n')
  // Leave the externally owned Host running when Kode closes the view.
  const watch = setInterval(() => {
    try { process.kill(attached.pid, 0) } catch { process.exit(0) }
  }, 2000)
  await new Promise(resolve => {
    if (lifetime.signal.aborted) return resolve()
    lifetime.signal.addEventListener('abort', resolve, { once: true })
  })
  clearInterval(watch)
  process.exit(0)
}
if (await activeDshRuntime(connection)) {
  fail('DSH 后台已在运行，但尚未广播本机视图地址。请更新并重启 DeepSeek Harness 以与 Kode 共享同一后台。')
}

const runtime = join(data, 'runtime')
const dshHome = process.env.DSH_HOME ?? join(homedir(), '.dsh')
// CI keeps pnpm (driven by `dsh plugin`) from waiting on interactive prompts.
const env = { ...process.env, DSH_HOME: dshHome, CI: '1' }
const noProxy = [...new Set([env.NO_PROXY, env.no_proxy, '127.0.0.1,localhost,::1,[::1]']
  .flatMap(value => (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean)))].join(',')
env.NO_PROXY = env.no_proxy = noProxy
// @kode/dsh only auto-joins the Kode workbench when it owns no private home.
delete env.KODE_DSH_HOME
delete env.KODE_BRIDGE_TOKEN

let dsh
try {
  dsh = await withInstallLock(data, async () => {
    await ensureNode()
    await mkdir(runtime, { recursive: true })
    const bin = await ensureDsh()
    await ensureProfile(bin)
    await ensurePlugin(bin)
    return bin
  }, { signal: lifetime.signal, onWait: () => progress(1, '正在等待另一个 Kode 进程完成 dsh 安装') })
  lifetime.signal.throwIfAborted()
  serve()
} catch (error) {
  process.stdin.pause()
  if (!lifetime.signal.aborted) throw error
}

async function readPackageVersion(path) {
  if (!existsSync(path)) return null
  try {
    return JSON.parse(await readFile(path, 'utf8')).version ?? null
  } catch {
    return null
  }
}

async function ensureNode() {
  // The launcher can run on an older Node (e.g. Node 18/20/22/24.0-24.22.2)
  // than the pinned dsh runtime; download the private Node 24 binary when needed.
  const supportsDshNode = (major === 24 && (minor > 22 || (minor === 22 && patch >= 3)))
    || (major === 26 && (minor > 13 || (minor === 13 && patch >= 1))) || major > 26
  if (fallbackNode && !supportsDshNode) {
    const nodeHome = join(data, 'node-24')
    const nodeBin = join(nodeHome, 'node_modules', 'node', 'bin')
    const nodeManifest = join(nodeHome, 'node_modules', 'node', 'package.json')
    const executable = process.platform === 'win32' ? 'node.exe' : 'node'
    if (!existsSync(join(nodeBin, executable)) || (await readPackageVersion(nodeManifest)) !== fallbackNode) {
      progress(1, `正在安装 dsh 专用 Node.js ${fallbackNode}`)
      log(`current Node.js is ${process.version}; installing private node@${fallbackNode} into ${nodeHome}`)
      await mkdir(nodeHome, { recursive: true })
      await run('npm', ['install', '--no-audit', '--no-fund', '--engine-strict=false', '--prefix', nodeHome, `node@${fallbackNode}`])
    }
    env.PATH = [nodeBin, env.PATH ?? env.Path].filter(Boolean).join(delimiter)
  } else {
    env.PATH = [dirname(process.execPath), env.PATH ?? env.Path].filter(Boolean).join(delimiter)
  }
}

async function ensureDsh() {
  // Windows npm creates a .cmd shim, which cannot be passed directly to
  // spawn() without a shell. Use the pinned package's Node entry point.
  const bin = process.platform === 'win32'
    ? join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
    : join(runtime, 'node_modules/.bin/dsh')
  const installed = join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')
  const current = await readPackageVersion(installed)
  if (current !== dshVersion || !existsSync(bin) || !existsSync(join(runtime, 'install.complete'))) {
    await rm(join(runtime, 'install.complete'), { force: true })
    await rm(join(data, 'plugin.stamp'), { force: true })
    progress(1, `正在安装 dsh ${dshVersion} 运行环境（仅首次，约 1–3 分钟）`)
    log(`installing @deepseek-ai/dsh@${dshVersion} (first start can take a few minutes)`)
    if (!existsSync(join(runtime, 'package.json'))) await writeFile(join(runtime, 'package.json'), '{"private":true}\n')
    await run('npm', ['install', '--no-audit', '--no-fund', '--engine-strict=false', '--prefix', runtime, `@deepseek-ai/dsh@${dshVersion}`])
    await writeFile(join(runtime, 'install.complete'), dshVersion + '\n')
  }
  return bin
}

async function ensureProfile(dsh) {
  if (existsSync(join(dshHome, 'profiles', PROFILE, 'cordis.yml'))) return
  progress(2, '正在创建 dsh 配置')
  log(`creating dsh profile ${PROFILE}`)
  await run(dsh, ['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { quiet: true })
}

async function ensurePlugin(dsh) {
  const recovered = await recoverStalePluginOperation({ data, dshHome, profile: PROFILE })
  if (recovered.recovered) {
    const pids = recovered.pids?.length ? `, pids ${recovered.pids.join(', ')}` : recovered.pid ? `, pid ${recovered.pid}` : ''
    log(`recovered the private dsh profile (${recovered.reason}${pids})`)
  }
  const tgz = join(here, 'vendor/kode-dsh.tgz')
  if (!existsSync(tgz)) throw new Error('vendor/kode-dsh.tgz is missing; run `npm run build:kode-extension (in integrations/dsh)`')
  const stamp = createHash('sha256').update(await readFile(tgz)).digest('hex')
  const stampFile = join(data, 'plugin.stamp')
  const installStamp = `${dshVersion}:${stamp}`
  const pluginManifest = join(dshHome, 'profiles', PROFILE, 'node_modules', '@kode', 'dsh', 'package.json')
  const updating = existsSync(pluginManifest)
  if (updating && existsSync(stampFile) && (await readFile(stampFile, 'utf8')).trim() === installStamp) return
  await rm(stampFile, { force: true })
  progress(3, '正在安装 Kode 会话整合')
  log('installing the vendored @kode/dsh integration')
  // A new file name per build: pnpm does not reliably re-resolve a changed
  // tarball behind the same `file:` spec.
  const packages = join(data, 'packages')
  await mkdir(packages, { recursive: true })
  const copy = join(packages, `kode-dsh-${stamp.slice(0, 12)}.tgz`)
  await copyFile(tgz, copy)
  const args = ['plugin', '--profile', PROFILE, 'add', copy, '--reporter=append-only']
  const started = performance.now()
  try {
    if (updating) {
      // Most bundled updates change only Kode's files. Keep dsh's normal
      // installation and validation, using pnpm's local cache first.
      try {
        await run(dsh, [...args, '--offline'])
      } catch (error) {
        if (error.name === 'AbortError') throw error
        log('offline integration update failed; retrying online:', error.message)
        progress(3, '正在联网安装 Kode 会话整合')
        await run(dsh, args)
      }
    } else {
      await run(dsh, args)
    }
  } catch (error) {
    const profileLock = join(dshHome, 'profiles', PROFILE, 'package.json.lock')
    if (existsSync(profileLock)) {
      log(`dsh profile 仍有写锁：${profileLock}。请确认其他 dsh 或 pnpm 安装已结束后重试。`)
    }
    throw error
  }
  await writeFile(stampFile + '.tmp', installStamp + '\n')
  await rename(stampFile + '.tmp', stampFile)
  log(`installed the vendored @kode/dsh integration in ${Math.round(performance.now() - started)} ms`)
}

function serve() {
  progress(4, '正在启动 dsh')
  const [program, args] = launchCommand(dsh, ['--profile', PROFILE, '--no-open', '--host', '127.0.0.1', '--port', '0'])
  const child = spawn(program, args, {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  let ready = false
  let buffer = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trimEnd()
      buffer = buffer.slice(newline + 1)
      if (line.startsWith('dsh web: http://127.0.0.1:')) {
        if (ready) continue
        const url = new URL(line.slice('dsh web: '.length))
        if (url.hostname !== '127.0.0.1' || !url.searchParams.get('token')) continue
        ready = true
        process.stdout.write(JSON.stringify({ type: 'kode.extension.ready', protocol_version: 1, url: url.href }) + '\n')
      } else {
        process.stderr.write(line + '\n')
      }
    }
  })
  let stopping = false
  const stop = () => {
    if (stopping) return
    stopping = true
    child.kill('SIGINT')
    setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  }
  lifetime.signal.addEventListener('abort', stop, { once: true })
  child.on('error', error => { log(`dsh 启动失败：${error.message}`); process.exit(1) })
  child.on('exit', (code, signal) => {
    if (!stopping) log(`dsh exited (${signal ?? code})`)
    process.exit(stopping ? 0 : code ?? 1)
  })
}

// Node's Windows installer ships npm alongside node.exe. Resolve npm-cli.js
// instead of running arbitrary command-line shell syntax or .cmd shims.
function launchCommand(command, args) {
  if (process.platform !== 'win32') return [command, args]
  if (command === 'npm') {
    const dirs = [dirname(process.execPath), ...(env.PATH ?? env.Path ?? '').split(delimiter)]
    const npm = dirs.map(dir => join(dir, 'node_modules/npm/bin/npm-cli.js')).find(existsSync)
    if (!npm) throw new Error('npm-cli.js was not found next to the Windows Node installation')
    return ['node.exe', [npm, ...args]]
  }
  return ['node.exe', [command, ...args]]
}

async function run(command, args, { quiet = false } = {}) {
  const { signal } = lifetime
  signal.throwIfAborted()
  // dsh plugin forks the package manager, which can itself fork install scripts.
  // Own the installation process group so all writers stop before we unlock.
  const ownGroup = process.platform !== 'win32'
  const [program, argv] = launchCommand(command, args)
  const child = spawn(program, argv, { env, detached: ownGroup, stdio: ['ignore', quiet ? 'ignore' : process.stderr, process.stderr] })
  function terminate(sig) {
    if (!child.pid) return
    try {
      if (ownGroup) process.kill(-child.pid, sig)
      else child.kill(sig)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  let timer
  const cancel = () => {
    terminate('SIGTERM')
    timer = setTimeout(() => terminate('SIGKILL'), 1000)
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const [code, exitSignal] = await once(child, 'exit')
    signal.throwIfAborted()
    if (code !== 0) throw new Error(`${command} ${args.join(' ')} exited ${exitSignal ?? code}`)
  } finally {
    signal.removeEventListener('abort', cancel)
    if (timer) {
      clearTimeout(timer)
      if (ownGroup) terminate('SIGKILL') // Stop surviving descendants before releasing the lock.
    }
  }
}

function fail(message) {
  log(message)
  process.exit(1)
}
