/** Host-local CLI operations. The web client supplies a profile ID, never a command. */
import { basename, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { stripVTControlCharacters } from 'node:util'
import { findExecutable } from './agent-defaults.js'
import { spawnAgent } from './managed-agent-process.js'

const recipes = new Map([
  ['codex', { pkg: '@openai/codex', login: ['login', '--device-auth'] }],
  ['claude', { pkg: '@anthropic-ai/claude-code', login: ['auth', 'login'] }],
  ['agent', { installer: 'https://cursor.com/install', login: ['login'] }],
  ['cursor-agent', { installer: 'https://cursor.com/install', login: ['login'] }],
  ['codebuddy', { pkg: '@tencent-ai/codebuddy-code', manual: '在目标主机启动 CodeBuddy，按其登录提示操作。' }],
  ['agy', { installer: 'https://antigravity.google/cli/install.sh', manual: '在目标主机启动 Antigravity，按其登录提示操作。' }],
  ['tclaude', { pkg: '@tencent/tclaude', registry: 'https://mirrors.tencent.com/npm', login: ['login'] }],
  ['tcodex', { pkg: '@tencent/tcodex', registry: 'https://mirrors.tencent.com/npm', login: ['login'] }],
])

export function requiresCliLogin(error) {
  return error?.rpcCode === -32000 || /\b(?:not (?:logged|signed) in|please (?:log|sign) in|please run \/login|authentication required)\b/i.test(error?.message ?? '')
}

// Publish only the authorization link and device code, never CLI stdout or tokens.
function challenge(output) {
  const clean = stripVTControlCharacters(output)
  const candidates = clean.match(/https:\/\/[^\s<>"']+(?=[\s<>"'])/g) ?? []
  for (const candidate of candidates) {
    let url
    try { url = new URL(candidate.replace(/[).,]+$/, '')) } catch { continue }
    if (url.username || url.password || url.hash || /(?:access_token|refresh_token|id_token)=/i.test(url.search)) continue
    if (!/(?:auth|login|oauth|device|activate|verify)/i.test(url.hostname + url.pathname)) continue
    const code = clean.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/)?.[0]
    return { url: url.href, ...(code ? { deviceCode: code } : {}) }
  }
  return {}
}

// Use each CLI's own credential store. A timeout, incompatible CLI or network error
// is unknown; only explicit provider output may mark the account as signed out.
async function readLogin(profile, executable, launch) {
  const name = basename(profile.executable).replace(/\.exe$/i, '')
  let args
  if (['claude', 'tclaude', 'tcodex'].includes(name)) args = ['auth', 'status']
  else if (['agent', 'cursor-agent'].includes(name)) args = ['status', '--format', 'json']
  else if (name === 'codex') args = ['login', 'status']
  else return 'unknown'
  const proc = launch(executable, args, homedir(), profile.env)
  let output = ''
  const collect = chunk => { output = (output + chunk).slice(-8192) }
  proc.child.stdout.on('data', collect); proc.child.stderr.on('data', collect)
  const timer = setTimeout(() => { void proc.close().catch(() => {}) }, 6000)
  try {
    await new Promise(resolve => proc.child.once('close', resolve))
    if (name === 'codex') {
      if (/^not logged in\s*$/im.test(output)) return 'signed-out'
      if (/^logged in(?: using| as|\s*$)/im.test(output)) return 'signed-in'
    } else {
      const json = JSON.parse(output)
      const value = json.loggedIn ?? json.isAuthenticated
      if (typeof value === 'boolean') return value ? 'signed-in' : 'signed-out'
    }
    return 'unknown'
  } catch { return 'unknown' }
  finally { clearTimeout(timer) }
}

export function createCliAccess({ locate = findExecutable, launch = spawnAgent, timeout = 600000 } = {}) {
  const jobs = new Map()
  let closed = false
  async function run(profile, operation) {
    const env = profile.env ?? {}
    const executable = profile.executable
    if (!executable) throw new Error('该 Agent 不使用独立 CLI。')
    const recipe = recipes.get(basename(executable).replace(/\.exe$/i, ''))
    const resolved = await locate(executable, env.PATH)
    const automaticInstall = !isAbsolute(executable) && process.platform !== 'win32' && Boolean(recipe?.pkg || recipe?.installer)
    const info = { installed: Boolean(resolved), canInstall: !resolved && automaticInstall, canLogin: Boolean(resolved && recipe?.login),
      manual: recipe?.manual ?? (!recipe ? '请使用该 CLI 提供的登录方式。' : undefined) }
    if (closed) throw new Error('Host 已关闭。')
    if (operation === 'cli-auth-status') return { ...info, login: resolved ? await readLogin(profile, resolved, launch) : 'unknown' }
    if (operation === 'cli-access') return { ...info, job: jobs.get(profile.id)?.view }
    if (operation === 'cli-cancel') {
      const job = jobs.get(profile.id)
      if (job?.active) { job.stop('cancelled'); await job.finished }
      return { ...info, job: job?.view }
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
        args = ['install', '--global', ...(recipe.registry ? ['--@tencent:registry=' + recipe.registry] : []), recipe.pkg]
        if (!command) throw new Error('目标主机缺少 npm。')
      } else {
        // Only the fixed vendor recipe may select the downloaded script.
        command = await locate('bash', env.PATH)
        if (!command) throw new Error('目标主机缺少 bash。')
        args = ['-o', 'pipefail', '-c', 'curl --proto "=https" --proto-redir "=https" -fsSL "$1" | bash', 'install-cli', recipe.installer]
      }
    }
    if (closed) throw new Error('Host 已关闭。')
    if (jobs.get(profile.id)?.active) return run(profile, operation)
    const proc = launch(command, args, homedir(), { ...env, NO_COLOR: '1', NO_OPEN_BROWSER: '1' })
    const job = { active: true, view: { operation, phase: 'running' } }
    jobs.set(profile.id, job)
    let tail = '', stopped
    const stop = reason => { stopped = reason; void proc.close().catch(() => {}) }
    job.stop = stop
    const timer = setTimeout(() => stop('timeout'), timeout)
    timer.unref?.()
    const collect = chunk => {
      if (operation !== 'cli-login') return
      tail = (tail + chunk).slice(-16384)
      const fields = challenge(tail)
      if (fields.url) Object.assign(job.view, fields, { phase: 'authorization' })
    }
    for (const stream of [proc.child.stdout, proc.child.stderr]) {
      stream.setEncoding('utf8'); stream.on('data', collect)
    }
    job.finished = new Promise(resolve => proc.child.once('close', async code => {
      clearTimeout(timer)
      let phase = stopped ?? (code === 0 ? 'completed' : 'failed')
      if (phase === 'completed' && operation === 'cli-install' && !await locate(executable, env.PATH).catch(() => undefined)) phase = 'missing-after-install'
      job.view = { operation, phase, ...(code !== null ? { exitCode: code } : {}) }
      job.active = false; tail = ''; resolve()
    }))
    return { ...info, job: job.view }
  }
  return { run, close() { closed = true; for (const job of jobs.values()) if (job.active) job.stop('cancelled'); jobs.clear() } }
}
