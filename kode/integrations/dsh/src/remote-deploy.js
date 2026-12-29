/** DSH is a frontend: the shared bridge deployment job does all core work.
 * Only the DSH web install step remains here, and it uses the bridge's
 * admin exec/upload primitives (no ssh argv, no remote orchestration). */
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

const pluginRoot = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_DSH_VERSION = '0.2.3-alpha.4'
const tarCreateFlags = process.platform === 'darwin' ? ['--no-xattrs', '--no-mac-metadata'] : []
const tarCreateEnv = { COPYFILE_DISABLE: '1' }
export const DEPLOY_STEPS = ['connect', 'package', 'upload', 'runtime', 'dependencies', 'start', 'health', 'pair', 'save']
/** Core job steps -> the DSH progress UI's step keys. */
export const CORE_STEP_MAP = { probe: 'connect', package: 'package', upload: 'upload', bootstrap: 'start', register_peer: 'pair', save_host: 'save' }
export const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`
export function deploymentHost(input) {
  const host = String(input.host ?? '').trim(), name = String(input.name ?? '').trim(), port = Number(input.port || 22)
  if (!host || host.startsWith('-') || /[\s\x00-\x1f]/.test(host) || host.length > 255 || !name || name.length > 100) throw new Error('请输入主机名称和有效 SSH 地址。')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SSH 端口必须在 1–65535 之间。')
  const configFile = input.configFile ?? input.config_file
  if (configFile && (typeof configFile !== 'string' || /[\x00-\x1f]/.test(configFile))) throw new Error('无效 SSH 配置路径。')
  return { name, host, port, ...(configFile ? { config_file: configFile } : {}), ...(input.node_id ? { node_id: input.node_id } : {}) }
}
/** Local-only process runner (packaging). SSH argv belongs to the Rust core. */
export function runProcess(command, args, { input, signal, onLine, timeout = 600000, env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false, ...(env ? { env: { ...process.env, ...env } } : {}) })
    let stdout = '', stderr = '', pending = '', timer, forced, failure
    const stop = () => { failure ??= signal?.reason ?? new Error('部署超时。'); child.kill('SIGTERM'); forced ??= setTimeout(() => child.kill('SIGKILL'), 3000) }
    signal?.addEventListener('abort', stop, { once: true }); timer = setTimeout(stop, timeout)
    child.on('error', error => { failure = error })
    child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-65536); pending += chunk; const lines = pending.split('\n'); pending = lines.pop(); for (const line of lines) onLine?.(line) })
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-2048) })
    child.stdin.on('error', () => {})
    child.on('close', code => {
      if (input?.destroy) input.destroy()
      clearTimeout(timer); clearTimeout(forced); signal?.removeEventListener('abort', stop)
      if (pending) onLine?.(pending)
      if (failure || code !== 0) reject(failure ?? new Error(stderr.trim() || `远端操作失败（${code}）。`))
      else resolve(stdout)
    })
    if (input?.pipe) { input.on('error', error => { failure = error; stop() }); input.pipe(child.stdin) }
    else child.stdin.end(input ?? '')
    if (signal?.aborted) stop()
  })
}
async function contentRevision(directory) {
  const hash = createHash('sha256')
  async function visit(path, prefix = '') {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      const name = `${prefix}/${entry.name}`
      if (entry.isDirectory()) await visit(join(path, entry.name), name)
      else if (entry.isFile()) { hash.update(name); hash.update('\0'); hash.update(await readFile(join(path, entry.name))) }
      else throw new Error('部署安装包中包含不支持的符号链接。')
    }
  }
  await visit(directory); return hash.digest('hex')
}
/** DSH-only remote installer entrypoint. The core job already installed/upgraded the shared service. */
export function bootstrapScript(jobId, digest, request, stage) {
  if (!/^[a-f0-9-]+$/.test(jobId) || !/^[a-f0-9]{64}$/.test(digest) || !/^\/tmp\/kode-dsh-[a-f0-9-]+$/.test(stage)) throw new Error('Invalid deployment identity')
  const data = Buffer.from(JSON.stringify(request)).toString('base64')
  return `set -eu
umask 077
base="$HOME/.local/share/kode/dsh-host"
stage=${shellQuote(stage)}
cd "$stage"
if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum payload.tar.gz | cut -d' ' -f1); else actual=$(shasum -a 256 payload.tar.gz | cut -d' ' -f1); fi
[ "$actual" = '${digest}' ] || { echo '安装包校验失败。' >&2; exit 1; }
tar -xzf payload.tar.gz
printf '%s\\n' '{"step":"runtime","status":"running","message":"检查 Node.js 运行环境"}'
node_bin=$(command -v node || true)
if [ -z "$node_bin" ] || ! "$node_bin" -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a>24||a===24&&(b>22||b===22&&c>=3)?0:1)' >/dev/null 2>&1; then
  node_bin="$base/node/bin/node"
  if [ ! -x "$node_bin" ] || ! "$node_bin" -e 'const [a,b,c]=process.versions.node.split(".").map(Number);process.exit(a>24||a===24&&(b>22||b===22&&c>=3)?0:1)' >/dev/null 2>&1; then
    command -v curl >/dev/null 2>&1 || { echo '远端需要 curl 下载 Node.js。' >&2; exit 1; }
    case $(uname -s) in Linux) os=linux;; Darwin) os=darwin;; *) exit 1;; esac
    case $(uname -m) in x86_64) arch=x64;; aarch64|arm64) arch=arm64;; *) exit 1;; esac
    name="node-v24.22.3-$os-$arch.tar.gz"
    curl -fsSL --connect-timeout 15 --max-time 300 --retry 2 "https://nodejs.org/dist/v24.22.3/$name" -o node.tar.gz
    curl -fsSL --connect-timeout 15 --max-time 60 --retry 2 https://nodejs.org/dist/v24.22.3/SHASUMS256.txt -o node-sha.txt
    expected=$(awk -v name="$name" '$2==name {print $1}' node-sha.txt)
    if command -v sha256sum >/dev/null 2>&1; then actual=$(sha256sum node.tar.gz | cut -d' ' -f1); else actual=$(shasum -a 256 node.tar.gz | cut -d' ' -f1); fi
    [ -n "$expected" ] && [ "$actual" = "$expected" ] || { echo 'Node.js 校验失败。' >&2; exit 1; }
    rm -rf "$base/node" && mkdir -p "$base/node"
    tar -xzf node.tar.gz --strip-components=1 -C "$base/node"
  fi
fi
"$node_bin" -e 'require("fs").writeFileSync("request.json",Buffer.from(process.argv[1],"base64"),{mode:384})' '${data}'
exec "$node_bin" ./install.mjs
`
}
async function resolveDshVersion(config) {
  const valid = value => typeof value === 'string' && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(value.trim()) ? value.trim() : undefined
  if (valid(config?.dshVersion)) return valid(config.dshVersion)
  if (valid(process.env.KODE_NEW_UI_DSH_VERSION)) return valid(process.env.KODE_NEW_UI_DSH_VERSION)
  const argv = process.argv[1]
  const candidates = [...(argv ? [join(dirname(argv), '..', 'package.json')] : []), resolve(pluginRoot, 'kode-extension/package.json'), resolve(pluginRoot, 'node_modules/@deepseek-ai/dsh/package.json')]
  if (argv) { try { candidates.unshift(createRequire(argv).resolve('@deepseek-ai/dsh/package.json')) } catch {} }
  for (const pkgName of ['@deepseek-ai/dsh/package.json', '@deepseek-ai/dsh-web-app/package.json']) { try { candidates.push(createRequire(import.meta.url).resolve(pkgName)) } catch {} }
  for (const path of candidates) {
    try {
      const pkg = JSON.parse(await readFile(path, 'utf8'))
      if (['@deepseek-ai/dsh', '@deepseek-ai/dsh-desktop', '@deepseek-ai/dsh-desktop-host', '@deepseek-ai/dsh-web-app'].includes(pkg.name) && valid(pkg.version)) return valid(pkg.version)
      if (valid(pkg.kodeNewUi?.dsh)) return valid(pkg.kodeNewUi.dsh)
    } catch {}
  }
  return DEFAULT_DSH_VERSION
}
// Installed hosts ship the compiled client without the development toolchain.
// Source checkouts rebuild so local changes are included in the SSH payload.
async function stageAgentClient(outputDir) {
  try {
    import.meta.resolve('esbuild')
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    await mkdir(outputDir, { recursive: true })
    await copyFile(join(pluginRoot, 'lib/agent-client.js'), join(outputDir, 'agent-client.js'))
    return
  }
  const { buildAgentClient } = await import('../scripts/build-agent-client.js')
  await buildAgentClient(outputDir)
}

async function buildPayload(local, { signal, run, dshVersion }) {
  const bundle = join(local, 'bundle')
  await mkdir(join(bundle, 'plugin'), { recursive: true })
  const sourceArchive = join(local, 'plugin.tar.gz')
  await run('tar', ['-czf', sourceArchive, ...tarCreateFlags, '--exclude=node_modules', '--exclude=assets/remote', '-C', pluginRoot, 'package.json', 'src', 'assets', 'packages', 'locale', 'scripts/build-remote.js', 'scripts/build-agent-client.js', 'scripts/i18n-table.js', 'scripts/repair-inbox-history.py', 'cordis.patch.yml', 'cordis.remote.patch.yml', 'README.md'], { signal, env: tarCreateEnv })
  await run('tar', ['-xzf', sourceArchive, '-C', join(bundle, 'plugin')], { signal })
  await stageAgentClient(join(bundle, 'plugin/lib'))
  const manifestPath = join(bundle, 'plugin/package.json'), manifest = JSON.parse(await readFile(manifestPath, 'utf8'))
  if (manifest.bundledDependencies?.length) {
    for (const entry of await readdir(join(bundle, 'plugin/packages'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const pkg = JSON.parse(await readFile(join(bundle, 'plugin/packages', entry.name, 'package.json'), 'utf8'))
      if (manifest.bundledDependencies.includes(pkg.name)) manifest.dependencies[pkg.name] = `file:packages/${entry.name}`
    }
    delete manifest.bundledDependencies
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n')
  }
  await copyFile(new URL('./remote-install.mjs', import.meta.url), join(bundle, 'install.mjs'))
  const revision = createHash('sha256').update(await contentRevision(bundle)).update('\0').update(dshVersion).digest('hex')
  const payload = join(local, 'payload.tar.gz')
  await run('tar', ['-czf', payload, ...tarCreateFlags, '-C', bundle, '.'], { signal, env: tarCreateEnv })
  return { payload, digest: createHash('sha256').update(await readFile(payload)).digest('hex'), revision }
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Core deployment job + DSH-only remote web install through shared primitives. */
export async function deployRemote(host, config, { signal, progress, run = runProcess } = {}) {
  const client = config.backendClient
  if (!client) throw new Error('请先更新本机 Kode 服务，以支持自动配对 SSH 主机。')
  let coreJob, cancelled = false
  const opId = randomUUID()
  const cancelJob = () => { if (coreJob) void client.call(`/api/v1/hosts/deploy/${encodeURIComponent(coreJob)}/cancel`, {}).catch(() => {}) }
  const cancel = () => {
    cancelled = true
    cancelJob()
    if (client.request) void client.request('POST', `/api/v1/hosts/ops/${opId}/cancel`).catch(() => {})
  }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    progress('connect', 'running', '连接 SSH 并检查远端系统')
    const job = await client.call('/api/v1/hosts/deploy', {
      display_name: host.name,
      ssh: { host: host.host, port: host.port, ...(host.config_file ? { config_file: host.config_file } : {}) },
      ...(host.node_id ? { node_id: host.node_id } : {}),
    }, signal)
    coreJob = job.id
    if (cancelled) { cancelJob(); signal?.throwIfAborted() }
    let node
    for (;;) {
      const state = await client.call(`/api/v1/hosts/deploy/${encodeURIComponent(job.id)}`, undefined, signal)
      for (const step of state.steps ?? []) {
        const key = CORE_STEP_MAP[step.step]
        if (key) progress(key, step.status, String(step.message ?? '').slice(0, 300))
      }
      if (state.status === 'succeeded') { node = state.node_id; break }
      if (state.status === 'failed' || state.status === 'cancelled') throw new Error(state.error ?? '远端服务健康检查失败。')
      signal?.throwIfAborted()
      await sleep(250)
    }
    if (!node) throw new Error('远端服务未返回有效的连接信息。')
    progress('health', 'done', '远端服务已就绪')
    progress('runtime', 'running', '准备与远端系统匹配的服务和插件')
    const local = await mkdtemp(join(tmpdir(), 'kode-dsh-package-'))
    try {
      const dshVersion = await resolveDshVersion(config)
      const { payload, digest, revision } = await buildPayload(local, { signal, run, dshVersion })
      const stage = `/tmp/kode-dsh-${randomUUID()}`
      const request = { revision, dshVersion }
      progress('upload', 'running', '上传服务安装包')
      await client.call(`/api/v1/hosts/${encodeURIComponent(node)}/exec`, { command: `umask 077; mkdir -p ${shellQuote(stage)}`, op_id: `${opId}-mkdir` }, signal)
      await client.call(`/api/v1/hosts/${encodeURIComponent(node)}/upload`, { local_path: payload, remote_path: `${stage}/payload.tar.gz`, op_id: `${opId}-upload` }, signal)
      progress('upload', 'done', '安装包上传完成')
      const output = await client.call(`/api/v1/hosts/${encodeURIComponent(node)}/exec`, {
        command: 'sh -s', stdin_base64: Buffer.from(bootstrapScript(opId, digest, request, stage)).toString('base64'),
        op_id: `${opId}-install`, timeout_ms: 900000,
      }, signal)
      // The installer streams step events on stdout even when it exits nonzero;
      // replay them before throwing so the UI stops at the step that failed.
      let ready, failedStep
      for (const line of Buffer.from(output.stdout_base64 ?? '', 'base64').toString('utf8').split('\n')) {
        try {
          const event = JSON.parse(line)
          if (event.kind === 'ready') ready = event
          else if (DEPLOY_STEPS.includes(event.step) && ['running', 'done', 'failed'].includes(event.status)) {
            progress(event.step, event.status, String(event.message ?? '').slice(0, 300))
            if (event.status === 'failed') failedStep = event.step
          }
        } catch {}
      }
      if (output.code !== 0) {
        const message = Buffer.from(output.stderr_base64 ?? '', 'base64').toString('utf8').trim().slice(-800) || '远端服务健康检查失败。'
        if (!failedStep) progress('runtime', 'failed', message.slice(0, 300))
        throw new Error(message)
      }
      if (!ready?.token || !Number.isInteger(ready.webPort) || !Number.isInteger(ready.backendPort) || !/^[a-zA-Z0-9_.:-]+$/.test(ready.nodeId)) throw new Error('远端服务未返回有效的连接信息。')
      progress('pair', 'running', '保存主机并检查连接')
      await client.request('PATCH', `/api/v1/hosts/${encodeURIComponent(node)}`, { services: { dsh_web: { remote_port: ready.webPort, token: ready.token } } })
      progress('pair', 'done', '会话服务已配对')
      return { ...host, id: node, managed: true, node_id: node, remote_port: ready.webPort, token: ready.token }
    } finally { await rm(local, { recursive: true, force: true }) }
  } finally { signal?.removeEventListener('abort', cancel) }
}
