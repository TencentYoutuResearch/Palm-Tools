#!/usr/bin/env node
/**
 * kode-new-ui backend: attaches to Desktop when possible; otherwise runs
 * `dsh web` with the @kode/dsh integration using the shared session store.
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
import { copyFile, lstat, mkdir, readFile, writeFile, rename, rm, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withInstallLock } from './install-lock.mjs'
import { recoverStalePluginOperation } from './plugin-recovery.mjs'
import { clearStaleLock, damagedPlugin, installWithRegistryFallback, integrationReady, packageReady, probeLocalStyles,
  quarantineDependencies, quarantineProfile, startupEnvironment } from './startup-health.mjs'

const PROFILE = 'kode'
const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
const dshRunner = join(here, 'bin', 'run-dsh.mjs')
const installSpec = new URL('./install-spec.mjs', import.meta.url).href
const data = process.env.KODE_EXTENSION_DATA ?? join(here, '.data')
const pkg = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const dshVersion = process.env.KODE_NEW_UI_DSH_VERSION ?? pkg.kodeNewUi.dsh
const pnpmVersion = pkg.kodeNewUi.pnpm
const log = (...parts) => console.error('[kode-new-ui]', ...parts)
// Kode shows these while the user waits for the view.
const STEPS = 4
const progress = (step, message) => process.stdout.write(JSON.stringify({ type: 'kode.extension.progress', step, total: STEPS, message }) + '\n')

const [major, minor, patch] = process.versions.node.split('.').map(Number)
const fallbackNode = pkg.kodeNewUi?.fallbackNode
if (!pnpmVersion) fail('kode-new-ui is missing its pinned pnpm version')
if (major < 18) fail(`dsh launcher needs Node.js >= 18 (or >= 24.9 directly), found ${process.version}`)
if (!fallbackNode && (major < 24 || (major === 24 && minor < 9))) {
  fail(`dsh needs Node.js >= 24.9, found ${process.version}`)
}
const connection = process.env.KODE_WORKBENCH_CONNECTION
if (!connection) fail('Kode did not pass KODE_WORKBENCH_CONNECTION')

const desktopHostUrl = existsSync(join(here, 'bin', 'desktop-host.mjs'))
  ? new URL('./desktop-host.mjs', import.meta.url)
  : new URL('../../src/desktop-host.mjs', import.meta.url)
const { activeDshRuntime, waitForDesktopHost } = await import(desktopHostUrl)

// Kode holds stdin open from spawn, including while another launcher owns the
// install lock or while attached to an externally owned DSH Host.
const lifetime = new AbortController()
const stop = () => lifetime.abort()
process.stdin.on('end', stop)
process.stdin.on('close', stop)
process.stdin.resume()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, stop)

async function attach(attached) {
  try { await probeLocalStyles(attached.url, { signal: lifetime.signal }) }
  catch { if (!lifetime.signal.aborted) log('existing DSH Host did not pass the stylesheet health probe') }
  if (lifetime.signal.aborted) process.exit(0)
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

const runtime = join(data, 'runtime')
const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
// CI keeps pnpm (driven by `dsh plugin`) from waiting on interactive prompts.
const env = startupEnvironment(process.env, dshHome)
const profileDirectory = join(dshHome, 'profiles', PROFILE)
const profileLock = join(profileDirectory, 'package.json.lock')
const lockOptions = { signal: lifetime.signal, onWait: () => progress(1, '正在等待另一个 Kode 进程完成 dsh 安装'), log }

async function withProfileLock(operation) {
  const directory = await lstat(profileDirectory)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Cannot repair a linked DSH profile')
  await clearStaleLock(profileLock, log)
  await writeFile(profileLock, `${process.pid}
`, { flag: 'wx', mode: 0o600 })
  try { return await operation() } finally { await unlink(profileLock) }
}

async function recoverPluginOperation() {
  const manager = await lstat(join(profileDirectory, '.plugin-manager')).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (manager?.isSymbolicLink()) throw new Error('Cannot repair linked DSH plugin-manager state')
  const recovered = await recoverStalePluginOperation({ data, dshHome, profile: PROFILE, sharedHome: true })
  if (recovered.recovered) log('recovered stale Kode profile installer', recovered.reason)
}

async function prepareProfile(failure) {
  await withProfileLock(async () => {
    if (await activeDshRuntime(connection)) throw new Error('Another DSH Host is using the Kode profile')
    await recoverPluginOperation()
    await quarantineProfile(profileDirectory, join(data, 'packages'), log, failure)
    if (failure !== undefined) await rm(join(data, 'plugin.stamp'), { force: true })
  })
}

let profileRepairAttempted = false
async function recoverProfile(failure) {
  if (profileRepairAttempted) throw new Error('The DSH plugin cache has already been repaired during this startup')
  profileRepairAttempted = true
  await prepareProfile(failure)
}

async function installPlugin(bin) {
  try { await ensurePlugin(bin) }
  catch (error) {
    if (!damagedPlugin(error.output ?? error.message)) throw error
    await recoverProfile(error.output ?? error.message)
    await ensurePlugin(bin)
  }
}

let dsh
const sharedHost = () => waitForDesktopHost(connection, {
  signal: lifetime.signal, onWait: () => progress(1, '正在等待共享 DSH 后台'),
})
try {
  const existing = await sharedHost()
  if (existing) await attach(existing)
  dsh = await withInstallLock(data, async () => {
    const nodeHome = join(data, 'node-24')
    await Promise.all([runtime, nodeHome].map(home => clearStaleLock(join(home, 'package.json.lock'), log)))
    const node = await ensureNode()
    await mkdir(runtime, { recursive: true })
    const dshRuntime = await ensureDsh()
    const launcher = {
      node,
      entry: dshRuntime.entry,
      packageManager: {
        command: node,
        args: [dshRuntime.pnpm],
        env: { PATH: env.PATH ?? env.Path ?? '' },
      },
    }
    await ensureProfile(launcher)
    await installPlugin(launcher)
    return launcher
  }, lockOptions)
  // Desktop may have finished booting while the runtime was being installed.
  const startedDuringInstall = await sharedHost()
  if (startedDuringInstall) await attach(startedDuringInstall)
  lifetime.signal.throwIfAborted()
  let result = await serve(dsh)
  // A legacy profile can also request a dependency repair inside `web`.
  // Retry only before ready, under the same installation lock as plugin add.
  if (!lifetime.signal.aborted && !result.ready && /(?:cannot find module|ENOENT).*pnpm[\\/]bin[\\/]pnpm\.mjs/i.test(result.output)) {
    await withInstallLock(data, () => ensureDsh(true), lockOptions)
    result = await serve(dsh)
  }
  if (!lifetime.signal.aborted && !result.ready && damagedPlugin(result.output)) {
    await withInstallLock(data, async () => {
      await recoverProfile(result.output)
      await ensurePlugin(dsh)
    }, lockOptions)
    result = await serve(dsh)
  }
  if (!lifetime.signal.aborted) {
    if (!result.ready) throw result.error ?? new Error(`dsh exited before readiness (${result.code})`)
    process.exitCode = result.code ?? 1
  }
} catch (error) {
  if (!lifetime.signal.aborted) throw error
} finally {
  process.stdin.pause()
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
    const nodeExecutable = join(nodeBin, executable)
    if (!await packageReady(nodeManifest, fallbackNode, nodeExecutable, process.platform !== 'win32')) {
      progress(1, `正在安装 dsh 专用 Node.js ${fallbackNode}`)
      log(`current Node.js is ${process.version}; installing private node@${fallbackNode} into ${nodeHome}`)
      await mkdir(nodeHome, { recursive: true })
      if (existsSync(join(nodeHome, 'package.json.lock'))) throw new Error('Fallback Node install is in use')
      await quarantineDependencies(nodeHome, log)
      await installWithRegistryFallback(run, ['install', '--no-audit', '--no-fund', '--engine-strict=false', '--prefix', nodeHome, `node@${fallbackNode}`], log)
      if (!await packageReady(nodeManifest, fallbackNode, nodeExecutable, process.platform !== 'win32')) {
        throw new Error('Installed fallback Node is incomplete')
      }
    }
    env.PATH = [nodeBin, env.PATH ?? env.Path].filter(Boolean).join(delimiter)
    return nodeExecutable
  } else {
    env.PATH = [dirname(process.execPath), env.PATH ?? env.Path].filter(Boolean).join(delimiter)
    return process.execPath
  }
}

async function ensureDsh(requirePnpm = false) {
  const installed = join(runtime, 'node_modules/@deepseek-ai/dsh/package.json')
  const entry = join(runtime, 'node_modules/@deepseek-ai/dsh/lib/bin.js')
  const pnpmInstalled = join(runtime, 'node_modules/pnpm/package.json')
  const pnpmEntry = join(runtime, 'node_modules/pnpm/bin/pnpm.mjs')
  const dshReady = () => packageReady(installed, dshVersion, entry)
  const pnpmReady = () => packageReady(pnpmInstalled, pnpmVersion, pnpmEntry)
  const installArgs = ['install', '--no-audit', '--no-fund', '--engine-strict=false', '--prefix', runtime,
    `@deepseek-ai/dsh@${dshVersion}`, `pnpm@${pnpmVersion}`]
  const complete = existsSync(join(runtime, 'install.complete')) && await dshReady()
  // A matching, healthy plugin needs no package-manager process. Some
  // otherwise complete offline installations predate the pinned pnpm.
  if (complete && (!requirePnpm || await pnpmReady())) return { entry, pnpm: pnpmEntry }
  if (existsSync(join(runtime, 'package.json.lock'))) throw new Error('DSH runtime install is in use')
  if (complete) {
    progress(1, `正在安装 dsh 插件管理器 pnpm ${pnpmVersion}`)
    log(`installing pnpm@${pnpmVersion} into the existing dsh runtime`)
    await installWithRegistryFallback(run, installArgs, log)
    if (!await dshReady() || !await pnpmReady()) throw new Error('Installed dsh runtime is incomplete')
    return { entry, pnpm: pnpmEntry }
  }
  await rm(join(runtime, 'install.complete'), { force: true })
  await rm(join(data, 'plugin.stamp'), { force: true })
  progress(1, `正在安装 dsh ${dshVersion} 运行环境（仅首次，约 1–3 分钟）`)
  log(`installing @deepseek-ai/dsh@${dshVersion} and pnpm@${pnpmVersion} (first start can take a few minutes)`)
  if (!existsSync(join(runtime, 'package.json'))) await writeFile(join(runtime, 'package.json'), '{"private":true}\n')
  await quarantineDependencies(runtime, log)
  await installWithRegistryFallback(run, installArgs, log)
  if (!await dshReady() || !await pnpmReady()) throw new Error('Installed dsh runtime is incomplete')
  await writeFile(join(runtime, 'install.complete'), dshVersion + '\n')
  return { entry, pnpm: pnpmEntry }
}

async function ensureProfile(dsh) {
  if (existsSync(join(dshHome, 'profiles', PROFILE, 'cordis.yml'))) return
  await ensureDsh(true)
  progress(2, '正在创建 dsh 配置')
  log(`creating dsh profile ${PROFILE}`)
  await runDsh(dsh, ['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { quiet: true })
}

async function ensurePlugin(dsh) {
  const tgz = join(here, 'vendor/kode-dsh.tgz')
  if (!existsSync(tgz)) throw new Error('vendor/kode-dsh.tgz is missing; run `npm run build:kode-extension (in integrations/dsh)`')
  const stamp = createHash('sha256').update(await readFile(tgz)).digest('hex')
  const stampFile = join(data, 'plugin.stamp')
  const installStamp = `${dshVersion}:${stamp}`
  const pluginManifest = join(dshHome, 'profiles', PROFILE, 'node_modules', '@kode', 'dsh', 'package.json')
  if (existsSync(stampFile) && (await readFile(stampFile, 'utf8')).trim() === installStamp) {
    await withProfileLock(recoverPluginOperation)
    if (await integrationReady(pluginManifest)) return
    throw new Error('Cannot find module @kode/dsh in the previously installed profile')
  }
  await ensureDsh(true)
  await rm(stampFile, { force: true })
  progress(3, '正在安装 Kode 会话整合')
  log('installing the vendored @kode/dsh integration')
  // A new file name per build: pnpm does not reliably re-resolve a changed
  // tarball behind the same `file:` spec.
  const packages = join(data, 'packages')
  await mkdir(packages, { recursive: true })
  const copy = resolve(packages, `kode-dsh-${stamp.slice(0, 12)}.tgz`)
  await copyFile(tgz, copy)
  // Release package.json.lock before dsh takes the same lock for the add.
  await prepareProfile()
  const args = ['plugin', '--profile', PROFILE, 'add', `@kode/dsh@file:${copy}`, '--reporter=append-only']
  const started = performance.now()
  try {
    if (existsSync(pluginManifest)) {
      // Most bundled updates change only Kode's files. Keep dsh's normal
      // installation and validation, using pnpm's local cache first.
      try {
        await runDsh(dsh, [...args, '--offline'], { preload: true })
      } catch (error) {
        if (error.name === 'AbortError' || damagedPlugin(error.output ?? error.message)) throw error
        log('offline integration update failed; retrying online:', error.message)
        progress(3, '正在联网安装 Kode 会话整合')
        await runDsh(dsh, args, { preload: true })
      }
    } else {
      await runDsh(dsh, args, { preload: true })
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

async function serve(dsh) {
  progress(4, '正在启动 dsh')
  const [program, args] = dshCommand(dsh, ['--profile', PROFILE, '--no-open', '--host', '127.0.0.1', '--port', '0'])
  const child = spawn(program, args, { env, stdio: ['ignore', 'pipe', 'pipe'] })
  let ready = false, probing = false, buffer = '', output = '', failure, timer
  const stop = () => {
    child.kill('SIGINT')
    timer ??= setTimeout(() => child.kill('SIGKILL'), 5000)
    timer.unref()
  }
  const record = text => {
    output = (output + text).slice(-16_384)
    process.stderr.write(text)
  }
  lifetime.signal.addEventListener('abort', stop, { once: true })
  child.stderr.setEncoding('utf8').on('data', record)
  child.stdout.setEncoding('utf8').on('data', chunk => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).trimEnd()
      buffer = buffer.slice(newline + 1)
      if (!line.startsWith('dsh web: http://127.0.0.1:')) { record(line + '\n'); continue }
      if (probing) continue
      probing = true
      void (async () => {
        const url = new URL(line.slice('dsh web: '.length))
        if (url.hostname !== '127.0.0.1' || !url.searchParams.get('token')) throw new Error('Invalid DSH readiness URL')
        await probeLocalStyles(url, { signal: lifetime.signal })
        if (child.exitCode !== null || child.signalCode !== null || lifetime.signal.aborted) return
        ready = true
        process.stdout.write(JSON.stringify({ type: 'kode.extension.ready', protocol_version: 1, url: url.href }) + '\n')
      })().catch(error => {
        // Never log the launch URL or its credential.
        failure = new Error(`DSH startup health check failed: ${error.name === 'AbortError' ? 'timed out' : error.message.replace(/https?:\/\/\S+/g, '[local URL]')}`)
        stop()
      })
    }
  })
  try {
    const [code, signal] = await once(child, 'close')
    return { ready, output, code: code ?? signal, error: failure }
  } finally {
    clearTimeout(timer)
    lifetime.signal.removeEventListener('abort', stop)
  }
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

function dshCommand(dsh, args, { preload = false } = {}) {
  return [dsh.node, [
    ...(preload ? ['--import', installSpec] : []),
    dshRunner,
    dsh.entry,
    JSON.stringify(dsh.packageManager),
    ...args,
  ]]
}

async function runDsh(dsh, args, options = {}) {
  return await spawnAndWait(dshCommand(dsh, args, options), `${dsh.entry} ${args.join(' ')}`, options)
}

async function run(command, args, { quiet = false } = {}) {
  return await spawnAndWait(launchCommand(command, args), `${command} ${args.join(' ')}`, { quiet })
}

async function spawnAndWait([program, argv], label, { quiet = false } = {}) {
  const { signal } = lifetime
  signal.throwIfAborted()
  // dsh plugin forks the package manager, which can itself fork install scripts.
  // Own the installation process group so all writers stop before we unlock.
  const ownGroup = process.platform !== 'win32'
  const child = spawn(program, argv, { env, detached: ownGroup, stdio: ['ignore', quiet ? 'ignore' : 'pipe', 'pipe'] })
  let output = ''
  const record = chunk => {
    output = (output + chunk).slice(-16_384)
    process.stderr.write(chunk)
  }
  child.stdout?.setEncoding('utf8').on('data', record)
  child.stderr.setEncoding('utf8').on('data', record)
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
    const [code, exitSignal] = await once(child, 'close')
    signal.throwIfAborted()
    if (code !== 0) throw Object.assign(new Error(`${label} exited ${exitSignal ?? code}`), { output })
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
