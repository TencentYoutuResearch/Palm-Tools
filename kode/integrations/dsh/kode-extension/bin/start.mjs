#!/usr/bin/env node
/**
 * kode-new-ui backend: attaches to Desktop when possible; otherwise runs
 * `dsh web` with the @kode/dsh integration using the shared session store.
 *
 * Kode extension backend contract (kode.extension/v1):
 * - print exactly one `{"type":"kode.extension.ready",...}` line on stdout;
 * - exit when stdin reaches EOF (Kode closed or disabled the extension).
 * Before ready, stdout also carries kode.extension.progress. All other
 * output goes to stderr, which Kode shows in Settings → Extensions.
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
import { homedir, totalmem } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { stageUpgrade } from './stage-upgrade.mjs'
import { withInstallLock } from './install-lock.mjs'
import { recoverStalePluginOperation } from './plugin-recovery.mjs'
import { clearStaleLock, damagedPlugin, installWithRegistryFallback, integrationReady, packageReady, probeLocalStyles,
  quarantineDependencies, quarantineProfile, startupEnvironment } from './startup-health.mjs'

const PROFILE = 'kode'
const here = resolve(fileURLToPath(new URL('..', import.meta.url)))
import { trimOptionalEngines } from './optional-engines.mjs'
const dshRunner = join(here, 'bin', 'run-dsh.mjs')
const installSpec = new URL('./install-spec.mjs', import.meta.url).href
const data = process.env.KODE_EXTENSION_DATA ?? join(here, '.data')
const pkg = JSON.parse(await readFile(join(here, 'package.json'), 'utf8'))
const dshVersion = process.env.KODE_NEW_UI_DSH_VERSION ?? pkg.kodeNewUi.dsh
const pnpmVersion = pkg.kodeNewUi.pnpm
const log = (...parts) => console.error('[kode-new-ui]', ...parts)
const locale = process.env.KODE_UI_LOCALE
const chinese = locale === 'zh-CN' || (locale !== 'en' && /^zh\b|^zh_/i.test(
  process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale,
))
// Match the engine's Node bootstrap. Retries can revisit an earlier task
// without making the stage counter move backwards.
const STEPS = 6
let step = process.env.KODE_DSH_REPAIR_RESUME === '1' ? 5 : 0
function progress(stage, zh, en = zh) {
  const message = chinese ? zh : en
  step = Math.max(step, stage)
  process.stdout.write(JSON.stringify({ type: 'kode.extension.progress', step, total: STEPS, message }) + '\n')
}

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
  progress(6, '正在复用已有 DSH 服务，检查页面和样式', 'Reusing the running DSH service and checking the page and stylesheets')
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
const lockOptions = {
  signal: lifetime.signal, log,
  onWait: () => progress(1, '正在等待另一个 Kode 进程完成 DSH 安装', 'Waiting for another Kode process to finish installing DSH'),
}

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
  progress(4, '会话插件依赖异常，正在备份并重建插件缓存', 'Damaged plugin dependencies found. Backing up and rebuilding the cache')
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
  signal: lifetime.signal,
  onWait: () => progress(1, '共享 DSH 服务正在启动，等待本地连接地址', 'Waiting for the shared DSH service to publish its local address'),
})
try {
  progress(1, '正在检查是否有可复用的 DSH 服务', 'Looking for a running DSH service')
  const existing = await sharedHost()
  if (existing) await attach(existing)
  dsh = await withInstallLock(data, async () => {
    progress(2, '正在检查 Node.js 和 DSH 运行环境', 'Checking the Node.js and DSH runtimes')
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
    launcher.checkUpgrade = await preparePlugin(launcher)
    return launcher
  }, lockOptions)
  // Desktop may have finished booting while the runtime was being installed.
  progress(5, '正在确认 DSH 服务的连接状态', 'Checking the DSH service connection')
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
      dsh.checkUpgrade = null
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
      const replacing = existsSync(nodeManifest)
      progress(2, `正在${replacing ? '替换' : '安装'} DSH 专用 Node.js ${fallbackNode}`,
        `${replacing ? 'Replacing' : 'Installing'} Node.js ${fallbackNode} for DSH`)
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
  const omitted = join(runtime, 'optional-engines.omitted')
  const full = env.KODE_DSH_FULL_RUNTIME === '1'
  if (complete && full && existsSync(omitted)) {
    await installWithRegistryFallback(run, [...installArgs, '--include=optional'], log)
    for (const name of (await readFile(omitted, 'utf8')).trim().split('\n')) {
      if (!existsSync(join(runtime, 'node_modules', name, 'package.json'))) throw new Error('Optional engine unavailable: ' + name)
    }
    await unlink(omitted)
  }
  if (complete && (!requirePnpm || await pnpmReady())) return { entry, pnpm: pnpmEntry }
  if (existsSync(join(runtime, 'package.json.lock'))) throw new Error('DSH runtime install is in use')
  if (complete) {
    // Existing runtimes predate the launcher-owned package manager.
    progress(2, `正在为已有的 DSH 补装插件管理器 pnpm ${pnpmVersion}`,
      `Installing pnpm ${pnpmVersion} for the existing dsh runtime`)
    log(`installing pnpm@${pnpmVersion} into the existing dsh runtime`)
    await installWithRegistryFallback(run, installArgs, log)
    if (!await dshReady() || !await pnpmReady()) throw new Error('Installed dsh runtime is incomplete')
    return { entry, pnpm: pnpmEntry }
  }
  await rm(join(runtime, 'install.complete'), { force: true })
  await rm(join(data, 'plugin.stamp'), { force: true })
  if (existsSync(installed)) {
    progress(2, `正在替换 DSH 运行环境，安装 DSH ${dshVersion} 和 pnpm ${pnpmVersion}`,
      `Replacing the DSH runtime with DSH ${dshVersion} and pnpm ${pnpmVersion}`)
  } else {
    progress(2, `正在安装 DSH ${dshVersion} 和 pnpm ${pnpmVersion}，首次安装可能需要几分钟`,
      `Installing DSH ${dshVersion} and pnpm ${pnpmVersion}. First setup may take a few minutes`)
  }
  log(`installing @deepseek-ai/dsh@${dshVersion} and pnpm@${pnpmVersion} (first start can take a few minutes)`)
  if (!existsSync(join(runtime, 'package.json'))) await writeFile(join(runtime, 'package.json'), '{"private":true}\n')
  const lean = !full && (!existsSync(installed) || existsSync(omitted))
  await quarantineDependencies(runtime, log)
  await installWithRegistryFallback(run, installArgs, log)
  await rm(omitted, { force: true })
  if (lean) await trimOptionalEngines(runtime, log)
  progress(2, '正在校验 DSH 运行环境和插件管理器', 'Verifying the DSH runtime and package manager')
  if (!await dshReady() || !await pnpmReady()) throw new Error('Installed dsh runtime is incomplete')
  await writeFile(join(runtime, 'install.complete'), dshVersion + '\n')
  return { entry, pnpm: pnpmEntry }
}

async function ensureProfile(dsh) {
  if (existsSync(join(dshHome, 'profiles', PROFILE, 'cordis.yml'))) {
    progress(3, '正在使用已有的 DSH 配置', 'Using the existing DSH profile')
    return
  }
  // Creating the profile runs dsh, which needs the launcher-owned pnpm.
  await ensureDsh(true)
  progress(3, '正在为 Kode 创建 DSH 配置', 'Creating a DSH profile for Kode')
  log(`creating dsh profile ${PROFILE}`)
  await runDsh(dsh, ['--profile', PROFILE, '--from-default-profile', 'web', '--dump-config'], { quiet: true })
}

// Reuse the installed plugin only when its stamp matches the current vendor
// archive sha256 and no staged pending tarball is waiting. Never swap
// dependencies underneath a running Host.
async function preparePlugin(dsh) {
  const stampFile = join(data, 'plugin.stamp')
  const pending = join(data, 'plugin.pending.tgz')
  const tgz = join(here, 'vendor/kode-dsh.tgz')
  const installed = (await readFile(stampFile, 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return ''
  })).trim()
  if (installed.startsWith(`${dshVersion}:`) && /^[a-f0-9]{64}$/.test(installed.slice(dshVersion.length + 1))
    && !existsSync(pending) && existsSync(tgz)) {
    const vendorSha = createHash('sha256').update(await readFile(tgz)).digest('hex')
    if (installed === `${dshVersion}:${vendorSha}`) {
      await withProfileLock(recoverPluginOperation)
      if (await integrationReady(join(profileDirectory, 'node_modules', '@kode', 'dsh', 'package.json'))) {
        progress(4, '会话插件校验通过，直接使用已安装的版本', 'Verified the installed session plugin and will reuse it')
        dsh.installedStamp = installed
        return () => stageUpgrade(data, tgz, installed, lifetime.signal, log)
      }
    }
  }
  await installPlugin(dsh)
}

async function ensurePlugin(dsh) {
  progress(4, '正在校验 Kode 会话插件，检查是否需要更新', 'Checking whether the Kode session plugin needs an update')
  const tgz = join(here, 'vendor/kode-dsh.tgz')
  if (!existsSync(tgz)) throw new Error('vendor/kode-dsh.tgz is missing; run `npm run build:kode-extension (in integrations/dsh)`')
  const stamp = createHash('sha256').update(await readFile(tgz)).digest('hex')
  const stampFile = join(data, 'plugin.stamp')
  const pending = join(data, 'plugin.pending.tgz')
  const installStamp = `${dshVersion}:${stamp}`
  const pluginManifest = join(dshHome, 'profiles', PROFILE, 'node_modules', '@kode', 'dsh', 'package.json')
  if (existsSync(stampFile) && (await readFile(stampFile, 'utf8')).trim() === installStamp) {
    await rm(pending, { force: true })
    await withProfileLock(recoverPluginOperation)
    if (await integrationReady(pluginManifest)) {
      progress(4, '会话插件校验通过，直接使用已安装的版本', 'Verified the installed session plugin and will reuse it')
      return
    }
    throw new Error('Cannot find module @kode/dsh in the previously installed profile')
  }
  await ensureDsh(true)
  await rm(stampFile, { force: true })
  const updating = existsSync(pluginManifest)
  if (updating) progress(4, '正在检查旧版会话插件及依赖，准备替换', 'Checking the existing session plugin and dependencies before replacement')
  else progress(4, '正在准备 Kode 会话插件安装包', 'Preparing the Kode session plugin package')
  log('installing the vendored @kode/dsh integration')
  // A new file name per build: pnpm does not reliably re-resolve a changed
  // tarball behind the same `file:` spec.
  const packages = join(data, 'packages')
  await mkdir(packages, { recursive: true })
  const copy = resolve(packages, `kode-dsh-${stamp.slice(0, 12)}.tgz`)
  // The bundle may have changed again since staging; only promote an
  // archive matching the current vendor digest.
  if (existsSync(pending) && createHash('sha256').update(await readFile(pending)).digest('hex') === stamp) {
    await rename(pending, copy)
  } else {
    await rm(pending, { force: true })
    await copyFile(tgz, copy)
  }
  // Release package.json.lock before dsh takes the same lock for the add.
  await prepareProfile()
  const args = ['plugin', '--profile', PROFILE, 'add', `@kode/dsh@file:${copy}`, '--reporter=append-only']
  const started = performance.now()
  try {
    if (existsSync(pluginManifest)) {
      // Most bundled updates change only Kode's files. Keep dsh's normal
      // installation and validation, using pnpm's local cache first.
      try {
        progress(4, '正在替换 Kode 会话插件，优先使用本地缓存', 'Replacing the Kode session plugin using the local cache first')
        await runDsh(dsh, [...args, '--offline'], { preload: true })
      } catch (error) {
        if (error.name === 'AbortError' || damagedPlugin(error.output ?? error.message)) throw error
        log('offline integration update failed; retrying online:', error.message)
        progress(4, '本地更新未完成，正在联网更新会话插件及依赖', 'The offline update failed. Updating the session plugin and dependencies online')
        await runDsh(dsh, args, { preload: true })
      }
    } else {
      if (updating) progress(4, '旧版会话插件不完整，正在重新安装', 'Reinstalling the incomplete session plugin')
      else progress(4, '正在安装 Kode 会话插件及依赖', 'Installing the Kode session plugin and dependencies')
      await runDsh(dsh, args, { preload: true })
    }
  } catch (error) {
    const profileLock = join(dshHome, 'profiles', PROFILE, 'package.json.lock')
    if (existsSync(profileLock)) {
      log(chinese ? `dsh profile 仍有写锁：${profileLock}。请确认其他 dsh 或 pnpm 安装已结束后重试。`
        : `DSH profile locked at ${profileLock}. Wait for other DSH or pnpm installs to finish before retrying.`)
    }
    throw error
  }
  await writeFile(stampFile + '.tmp', installStamp + '\n')
  await rename(stampFile + '.tmp', stampFile)
  log(`installed the vendored @kode/dsh integration in ${Math.round(performance.now() - started)} ms`)
}

async function serve(dsh) {
  progress(5, '正在启动本地 DSH 服务，等待服务响应', 'Starting the local DSH service and waiting for a response')
  const [program, args] = dshCommand(dsh, ['--profile', PROFILE, '--no-open', '--host', '127.0.0.1', '--port', '0'])
  // Set the libuv default before the Host process starts.
  const poolKey = process.platform === 'win32'
    ? Object.keys(env).find(key => key.toUpperCase() === 'UV_THREADPOOL_SIZE') ?? 'UV_THREADPOOL_SIZE'
    : 'UV_THREADPOOL_SIZE'
  if (!/^[0-9]+$/.test(env[poolKey]) || !Number.isSafeInteger(Number(env[poolKey])) || Number(env[poolKey]) <= 0) {
    env[poolKey] = '8'
  }
  const heap = env.KODE_DSH_HEAP_MB
  // The Host keeps session directories, projections and recent transcripts in
  // one V8 heap. The old 2 GiB cap OOMed on large histories and killed the
  // extension backend, so every send/sync failed with HTTP 502 until restart.
  const defaultHeapMb = Math.min(6144, Math.max(2048, Math.floor(totalmem() / (8 * 1024 * 1024))))
  args.unshift('--max-old-space-size=' + (/^[1-9]\d{1,4}$/.test(heap) && Number(heap) >= 128 ? heap : defaultHeapMb))
  // Keep legacy profiles supervised so missing pnpm can still be repaired.
  if (process.platform !== 'win32' && process.execve && env.KODE_DSH_SUPERVISED !== '1'
      && existsSync(dsh.packageManager.args[0])) {
    lifetime.signal.throwIfAborted()
    const message = chinese ? 'DSH 服务已响应，正在检查页面和样式' : 'DSH is responding. Checking the page and stylesheets'
    process.execve(program, [program, ...args], { ...env, KODE_DSH_HANDOFF: String(process.pid),
      KODE_DSH_INSTALLED_STAMP: dsh.checkUpgrade ? dsh.installedStamp : '', KODE_EXTENSION_DATA: data,
      KODE_DSH_PROBE_FRAME: JSON.stringify({ type: 'kode.extension.progress', step: 6, total: STEPS, message }) })
  }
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
        progress(6, 'DSH 服务已响应，正在检查页面和样式', 'DSH is responding. Checking the page and stylesheets')
        await probeLocalStyles(url, { signal: lifetime.signal })
        if (child.exitCode !== null || child.signalCode !== null || lifetime.signal.aborted) return
        ready = true
        process.stdout.write(JSON.stringify({ type: 'kode.extension.ready', protocol_version: 1, url: url.href }) + '\n')
        if (dsh.checkUpgrade) void dsh.checkUpgrade().catch(error => {
          if (!lifetime.signal.aborted) log('background integration check skipped:', error.message)
        })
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

// The pnpm reporter can spend minutes validating the lock or fetching
// metadata. Only forward counts from recognised lines, never URLs or raw
// package-manager output.
function pluginInstallReporter(offline) {
  const action = chinese ? (offline ? '替换会话插件' : '安装会话插件')
    : (offline ? 'Replacing the session plugin' : 'Installing the session plugin')
  let previous
  return line => {
    const verifying = /Verifying lockfile against supply-chain policies \((\d+) entr(?:y|ies)\)/.exec(line)
    const retry = /Will retry in (\d+) (second|minute)s?\./.exec(line)
    const counts = /^Progress: resolved (\d+), reused (\d+), downloaded (\d+), added (\d+)/.exec(line)
    let detail
    if (verifying) detail = chinese ? `正在校验 ${verifying[1]} 项依赖`
      : `Verifying ${verifying[1]} ${verifying[1] === '1' ? 'dependency' : 'dependencies'}`
    else if (retry) detail = chinese ? `网络请求失败，${retry[1]} ${retry[2] === 'minute' ? '分钟' : '秒'}后重试`
      : `Network request failed. Retrying in ${retry[1]} ${retry[2]}${retry[1] === '1' ? '' : 's'}`
    else if (counts) detail = chinese ? `已解析 ${counts[1]} 项，复用 ${counts[2]} 项，下载 ${counts[3]} 项`
      : `Resolved ${counts[1]}, reused ${counts[2]}, downloaded ${counts[3]}`
    if (!detail || previous === detail) return
    previous = detail
    progress(4, `${action} · ${detail}`)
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
  const report = argv.includes('--reporter=append-only') ? pluginInstallReporter(argv.includes('--offline')) : null
  const record = line => {
    output = (output + line + '\n').slice(-16_384)
    report?.(line)
    // Strip registry credentials and signed queries before Kode logs them.
    process.stderr.write(line.replace(/https?:\/\/\S+/gi, url => url.replace(/\/\/[^/?#]*@/, '//').replace(/[?#].*/, '')) + '\n')
  }
  for (const input of [child.stdout, child.stderr]) {
    if (input) createInterface({ input, crlfDelay: Infinity }).on('line', record)
  }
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
