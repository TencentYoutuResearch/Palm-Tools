import { providerLogin } from './cli-provider-auth.js'
import { grokProfileEnv } from './agent-session-isolation.js'
/** Host-local CLI operations. The web client supplies a profile ID, never a command. */
import { randomUUID } from 'node:crypto'
import { readCodeBuddyLogin, startCodeBuddyLogin } from './cli-access-codebuddy.js'
import { delimiter, isAbsolute, resolve } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import { mkdir } from 'node:fs/promises'
import { effectiveCliPath, findExecutable, unifiedCliPrefix } from './agent-defaults.js'
import { spawnAgent } from './managed-agent-process.js'
import { executableName, isGrokExecutable } from './spawn-command.js'

const cursor = { windowsInstaller: 'https://x.ai/cli/unified/install.ps1', installer: 'https://x.ai/cli/unified/install.sh', login: ['login'], hosts: ['cursor.com', 'www.cursor.com', 'cursor.sh', 'auth.x.ai', 'accounts.x.ai', 'accounts.spacexsi.com'] }
const tencent = { registry: 'https://mirrors.tencent.com/npm', login: ['login'], hosts: ['copilot.tencent.com', 'tencent.sso.copilot.tencent.com', 'tencent.sso.codebuddy.cn'] }
const recipes = new Map([
  ['codex', { installer: 'https://chatgpt.com/codex/install.sh', login: ['login', '--device-auth'], hosts: ['auth.openai.com'], deviceCode: true }],
  ['claude', { installer: 'https://claude.ai/install.sh', login: ['auth', 'login'], hosts: ['claude.com', 'claude.ai', 'platform.claude.com', 'console.anthropic.com'], paste: true }],
  ['grok', cursor],
  ['agent-host', cursor],
  ['gork', cursor],
  ['cursor-agent', cursor],
  ['agent', cursor],
  ['gemini', { pkg: '@google/gemini-cli', manual: 'gemini' }],
  ['opencode', { pkg: 'opencode-ai', manual: 'opencode auth login' }],
  ['kimi', { pkg: '@moonshot-ai/kimi-code', manual: 'kimi' }],
  ['kimi-code', { pkg: '@moonshot-ai/kimi-code', manual: 'kimi-code' }],
  ['codebuddy', { pkg: '@tencent-ai/codebuddy-code', login: [] }],
  ['agy', { installer: 'https://antigravity.google/cli/install.sh', login: ['acp', '--login'], hosts: ['accounts.google.com'], paste: true }],
  ['tclaude', { ...tencent, pkg: '@tencent/tclaude' }],
  ['tcodex', { ...tencent, pkg: '@tencent/tcodex' }],
])

export function requiresCliLogin(error, profile) {
  const acp = profile?.type !== 'codex' && profile?.protocol !== 'codex'
  const message = error?.message ?? ''
  if (/\bmcp\b/i.test(message)) return false
  if (acp && (error?.code === -32000 || error?.rpcCode === -32000)) return true
  return /\b(?:not (?:logged|signed) in|not authenticated|please (?:log|sign) in|login required|(?:please )?run ['"]?\/login|authentication required|refresh token (?:has expired|was revoked))\b/i.test(message)
}

// Publish only the authorization link and device code, never CLI stdout or tokens.
function challenge(output, recipe) {
  const clean = stripVTControlCharacters(output)
  const candidates = clean.match(/https:\/\/[^\s<>"']+(?=$|[\s<>"'])/g) ?? []
  for (const candidate of candidates) {
    let url
    try { url = new URL(candidate.replace(/[).,]+$/, '')) } catch { continue }
    if (!recipe.hosts?.includes(url.hostname) || url.port || url.username || url.password || url.hash) continue
    if (Array.from(url.searchParams.keys()).some(key => /^(?:code|access_token|refresh_token|id_token|client_secret|token)$/i.test(key))) continue
    if (!recipe.registry && !/(?:auth|login|device|activate|verify)/i.test(url.hostname + url.pathname)) continue
    const code = recipe.deviceCode && clean.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/)?.[0]
    const matching = recipe === cursor && clean.match(/Matching code:\s*(\d{3} \d{3})\b/i)?.[1]
    return { url: url.href, ...(matching && { matchingCode: matching }), ...(recipe.paste && { needsCode: true }), ...(code ? { deviceCode: code } : {}) }
  }
  return {}
}

function loginCode(value, agy) {
  if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x20\x7f]/.test(value)) return
  if (/^[A-Za-z0-9._~/#=+%-]{4,4096}$/.test(value)) return value
  if (!agy) return
  try {
    const url = new URL(value)
    // agy also accepts Google's final redirect, preserving state for its own verification.
    if (url.origin === 'https://antigravity.google' && !url.username && !url.password && !url.hash &&
        url.pathname === '/oauth-callback' && url.searchParams.get('code')) return value
  } catch { /* Not a provider callback. */ }
}

// Use each CLI's own credential store. A timeout, incompatible CLI or network error
// is unknown; only explicit provider output may mark the account as signed out.
async function readLogin(profile, executable, launch) {
  const name = isGrokExecutable(executable, profile.env) ? 'grok' : executableName(profile.executable)
  if (name === 'codebuddy') return readCodeBuddyLogin(profile, executable, launch)
  const isCursor = isGrokExecutable(name) || name === 'cursor-agent' || (name === 'agent' && (profile.origin === 'builtin' || profile.id === 'kode-cursor'))
  let args
  if (['claude', 'tclaude', 'tcodex'].includes(name)) args = ['auth', 'status']
  else if (isCursor) args = ['status', '--format', 'json']
  else if (name === 'codex') args = ['login', 'status']
  else if (name === 'agy') args = ['usage', '--json']
  else return 'unknown'
  const proc = launch(executable, args, name === 'agy' ? tmpdir() : homedir(), grokProfileEnv({ ...profile, executable }))
  let stdout = '', stderr = ''
  proc.child.stdout.on('data', chunk => { stdout = (stdout + chunk).slice(-16384) })
  proc.child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192) })
  const timer = setTimeout(() => { void proc.close(250).catch(() => {}) }, isCursor ? 20_000 : name === 'agy' ? 10000 : 6000)
  try {
    const exitCode = await new Promise(resolve => proc.child.once('close', resolve))
    if (name === 'agy') {
      if (/please sign in to view (?:account usage|available models)/i.test(stripVTControlCharacters(stderr + '\n' + stdout))) return 'signed-out'
      if (exitCode === 0) {
        const result = JSON.parse(stdout)
        if (result?.status === 'SUCCESS' && result.command?.name === 'usage' &&
            result.command.data && typeof result.command.data === 'object') return 'signed-in'
      }
      return 'unknown'
    }
    if (name === 'codex') {
      const output = stripVTControlCharacters(stdout + '\n' + stderr)
      if (/^not logged in\s*$/im.test(output)) return 'signed-out'
      if (/^logged in(?: using| as|\s*$)/im.test(output)) return 'signed-in'
    } else {
      const json = JSON.parse(stdout)
      const value = json.loggedIn ?? json.isAuthenticated
      if (typeof value === 'boolean') return value ? 'signed-in' : 'signed-out'
    }
    return 'unknown'
  } catch { return 'unknown' }
  finally { clearTimeout(timer) }
}

// Some wrappers exit before advertising models. Probe only after a user-selected
// profile fails discovery, never while browsing the catalog or on a timer.
export async function loginBlocksSelection(error, profile) {
  if (requiresCliLogin(error, profile)) return true
  if (!profile.executable) return false
  try {
    const executable = await findExecutable(profile.executable, profile.env?.PATH, undefined, { ...process.env, ...profile.env })
    const name = isGrokExecutable(executable, profile.env) ? 'grok' : executableName(profile.executable)
    return Boolean(executable && recipes.has(name) && await readLogin(profile, executable, spawnAgent) === 'signed-out')
  } catch { return false }
}

function isBareExecutableCommand(executable) {
  if (typeof executable !== 'string') return false
  const trimmed = executable.trim()
  if (!trimmed || /[\\/]/.test(trimmed) || isAbsolute(trimmed)) return false
  return executableName(executable) === trimmed
}

function nativeInstallerInPath(recipe, env, hostHome) {
  if (!recipe?.installer) return true
  const targetHome = env.HOME?.trim() || hostHome
  const targetBin = resolve(targetHome, '.local', 'bin')
  const searchPath = effectiveCliPath(env.PATH, { home: hostHome })
  return searchPath.split(delimiter).filter(Boolean).some(dir => resolve(dir) === targetBin)
}

export function createCliAccess({ locate = findExecutable, launch = spawnAgent, timeout = 600000, home = homedir() } = {}) {
  const jobs = new Map()
  let closed = false
  async function run(profile, operation, input = {}) {
    const env = grokProfileEnv(profile) ?? profile.env ?? {}
    const rawExecutable = profile.executable
    const executable = typeof rawExecutable === 'string' ? rawExecutable.trim() : rawExecutable
    if (!executable) throw new Error('该 Agent 不使用独立 CLI。')
    const resolved = await locate(executable, env.PATH, undefined, { ...process.env, ...env })
    const name = isGrokExecutable(resolved || executable, env) ? 'grok' : executableName(executable)
    const recipe = recipes.get(name)
    const automaticInstall = isBareExecutableCommand(rawExecutable)
      && (process.platform === 'win32'
        ? Boolean(recipe?.windowsInstaller)
        : Boolean(recipe?.pkg || recipe?.installer)
          && (env.PATH === undefined || Boolean(String(env.PATH).trim()))
          && nativeInstallerInPath(recipe, env, home))
    const info = {
      installed: Boolean(resolved),
      canInstall: !resolved && automaticInstall,
      canLogin: Boolean(resolved && recipe?.login),
      ...(name === 'agy' && { acceptsCallbackUrl: true }),
      authMode: !recipe?.login ? 'terminal' : name === 'codex' ? 'device-code' : 'browser',
      loginCommand: recipe?.manual ?? (recipe ? [name, ...recipe.login].join(' ') : undefined),
      ...(!recipe && { manual: '请在目标主机终端使用该 CLI 的登录方式。' }),
    }
    if (closed) throw new Error('Host 已关闭。')
    if (operation === 'cli-auth-status') return { ...info, login: resolved ? (await providerLogin(profile, home) ?? await readLogin(profile, resolved, launch)) : 'unknown' }
    if (operation === 'cli-access') return { ...info, job: jobs.get(profile.id)?.view }
    if (operation === 'cli-cancel') {
      const job = jobs.get(profile.id)
      if (input.jobId && input.jobId !== job?.view.id) throw new Error('该任务已更换。')
      if (job?.active) { job.stop('cancelled'); await job.finished }
      return { ...info, job: job?.view }
    }
    if (operation === 'cli-login-code') {
      const job = jobs.get(profile.id)
      if (!job?.active || job.stopped || !job.view.needsCode || job.view.id !== input.jobId || !job.stdin?.writable) throw new Error('此授权已失效，请重新登录。')
      const code = loginCode(input.code, job.agy)
      if (!code) throw new Error(job.agy ? '请输入授权页的一次性码或 Antigravity 回调链接。' : '请输入授权页面给出的一次性授权码。')
      delete job.view.needsCode
      job.view.phase = 'running'
      job.submitted = true
      job.stdin.write(code + '\n')
      return { ...info, job: job.view }
    }
    if (!['cli-login', 'cli-install'].includes(operation)) throw new Error('Unknown CLI operation')
    const existing = jobs.get(profile.id)
    if (existing?.active) {
      if (existing.view.operation !== operation) throw new Error('该 Agent 正在执行其他操作。')
      return { ...info, job: existing.view }
    }
    let command, args
    if (operation === 'cli-login') {
      if (!info.canLogin) throw new Error(info.manual || '请先在目标主机安装 CLI。')
      command = resolved; args = recipe.login
    } else {
      if (resolved) return { ...info }
      if (!automaticInstall) throw new Error('请使用此 CLI 的安装渠道并检查配置的路径。')
      if (recipe.pkg) {
        command = await locate('npm', env.PATH)
        if (!command) throw new Error('目标主机缺少 npm。')
        const prefix = !env.PATH ? unifiedCliPrefix(home) : undefined
        if (prefix) await mkdir(prefix, { recursive: true })
        args = ['install', '--global', ...(prefix ? ['--prefix', prefix] : []), ...(recipe.registry ? ['--@tencent:registry=' + recipe.registry] : []), recipe.pkg]
      } else if (process.platform === 'win32') {
        command = await locate('powershell.exe', env.PATH)
        if (!command) throw new Error('目标主机缺少 PowerShell。')
        args = ['-NoProfile', '-NonInteractive', '-Command', `irm '${recipe.windowsInstaller}' | iex`]
      } else {
        // Only the fixed vendor recipe may select the downloaded script.
        command = await locate('bash', env.PATH)
        if (!command) throw new Error('目标主机缺少 bash。')
        // i18n-allow-next-line: Host API error message (not Client UI bundle)
        if (!await locate('curl', env.PATH)) throw new Error('目标主机缺少 curl。')
        args = ['-o', 'pipefail', '-c', 'curl --proto "=https" --proto-redir "=https" -fsSL "$1" | bash', 'install-cli', recipe.installer]
      }
    }
    if (closed) throw new Error('Host 已关闭。')
    if (jobs.get(profile.id)?.active) return run(profile, operation, input)
    const id = randomUUID()
    const job = { active: true, agy: name === 'agy', view: { operation, id, phase: 'running' } }
    const publish = fields => {
      if (fields?.url && job.active && !job.stopped && !job.submitted) Object.assign(job.view, fields, { phase: 'authorization' })
    }
    let close, exit
    if (operation === 'cli-login' && name === 'codebuddy') {
      const login = startCodeBuddyLogin(profile, resolved, launch, url => publish({ url }))
      close = () => login.close()
      exit = login.finished.then(ok => ok ? 0 : 1)
    } else {
      const proc = launch(command, args, name === 'agy' && operation === 'cli-login' ? tmpdir() : home, {
        ...grokProfileEnv({ ...profile, executable: resolved || executable, env }), NO_COLOR: '1', NO_OPEN_BROWSER: '1',
        ...(name === 'claude' && { CLAUDE_CODE_FULL_SIGN_IN_LINK: '1' }),
      })
      close = () => proc.close()
      exit = new Promise(resolve => proc.child.once('close', resolve))
      if (operation === 'cli-login') {
        job.stdin = proc.child.stdin
        job.stdin?.on('error', () => {}) // The CLI can exit as an authorization code arrives.
        let tail = ''
        for (const stream of [proc.child.stdout, proc.child.stderr]) {
          stream.setEncoding('utf8')
          stream.on('data', chunk => {
            if (job.submitted) return
            tail = (tail + chunk).slice(-16384)
            publish(challenge(tail, recipe))
          })
        }
      }
    }
    jobs.set(profile.id, job)
    job.stop = reason => {
      if (job.stopped) return
      job.stopped = reason
      void close().catch(() => {})
    }
    const timer = setTimeout(() => job.stop('timeout'), timeout)
    timer.unref?.()
    job.finished = exit.then(async code => {
      let phase = job.stopped ?? (code === 0 ? 'completed' : 'failed')
      if (phase === 'completed' && operation === 'cli-install' && !await locate(executable, env.PATH, undefined, { ...process.env, ...env }).catch(() => undefined)) phase = 'missing-after-install'
      job.view = { operation, id, phase, ...(Number.isInteger(code) ? { exitCode: code } : {}) }
    }, error => {
      job.view = { operation, id, phase: job.stopped ?? (error?.code === 'MANUAL_AUTH' ? 'manual' : 'failed') }
    }).finally(() => { clearTimeout(timer); job.active = false; job.stdin = undefined; job.stop = undefined })
    return { ...info, job: job.view }
  }
  return { run, close() { closed = true; for (const job of jobs.values()) if (job.active) job.stop('cancelled'); jobs.clear() } }
}
