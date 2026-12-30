/** Resolve defaults on the executing Host; never use a GUI launcher as a CLI. */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readdirSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve, sep, extname } from 'node:path'
import { grokProfileEnv } from './agent-session-isolation.js'
import { AGENT_TYPES } from './agent-profiles.js'
import { WINDOWS_EXECUTABLE_SUFFIXES } from './spawn-command.js'

function resolveHome(homeOrOptions) {
  if (typeof homeOrOptions === 'string' && homeOrOptions) return homeOrOptions
  if (homeOrOptions && typeof homeOrOptions === 'object' && typeof homeOrOptions.home === 'string' && homeOrOptions.home) {
    return homeOrOptions.home
  }
  return homedir()
}

/** Unified npm `--prefix` for Host-managed CLI installs on Unix (`~/.local` -> `~/.local/bin`). */
export function unifiedCliPrefix(home = homedir()) {
  if (process.platform === 'win32') return undefined
  const override = process.env.KODE_CLI_PREFIX?.trim()
  return override || join(resolveHome(home), '.local')
}

function legacyKodeNodeBins(home = homedir()) {
  if (process.platform === 'win32') return []
  const dataRoot = process.platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'kode', 'extensions', 'data', 'kode.new-ui')
    : join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'kode', 'extensions', 'data', 'kode.new-ui')
  return [...versionedNodeBins(join(dataRoot, 'node-runtime')), join(dataRoot, 'node-24', 'node_modules', 'node', 'bin')]
}

function versionedNodeBins(root) {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map(version => join(root, version, 'bin'))
  } catch { return [] }
}

/** Fallback CLI bin dirs appended after the user's PATH so Kode Tauri and Electron Desktop share CLIs. */
export function defaultCliSearchDirs(home = homedir()) {
  const resolvedHome = resolveHome(home)
  const prefix = unifiedCliPrefix(resolvedHome)
  if (!prefix) return []
  const localBin = join(resolvedHome, '.local', 'bin')
  const prefixBin = join(prefix, 'bin')
  const managedBins = prefixBin === localBin ? [localBin] : [prefixBin, localBin]
  const homebrew = process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : []
  const nvm = versionedNodeBins(join(process.env.NVM_DIR || join(resolvedHome, '.nvm'), 'versions', 'node'))
  return [...managedBins, ...legacyKodeNodeBins(resolvedHome), ...homebrew, ...nvm]
}

/** Preserve an explicit PATH or append fallback directories to the Host's PATH. */
export function effectiveCliPath(path, { home = homedir() } = {}) {
  const resolvedHome = resolveHome(home)
  const base = path ?? (process.env.PATH ?? '')
  if (path !== undefined) return base
  const seen = new Set()
  const dirs = []
  for (const dir of [...base.split(delimiter), ...defaultCliSearchDirs(resolvedHome)]) {
    if (!dir || seen.has(dir)) continue
    seen.add(dir)
    dirs.push(dir)
  }
  return dirs.join(delimiter)
}

export async function findExecutable(command, path = undefined, cwd = process.cwd(), envOrOptions = process.env) {
  if (!command) return
  const opts = cwd && typeof cwd === 'object' ? cwd : envOrOptions
  const env = opts && typeof opts === 'object' && !('home' in opts) ? opts : process.env
  const resolvedCwd = cwd && typeof cwd === 'object' ? (cwd.cwd ?? process.cwd()) : cwd
  const home = resolveHome(opts?.home ? opts : env?.HOME || homedir())
  const explicitPath = command.includes('/') || command.includes(sep)
  const searchPath = effectiveCliPath(path, { home })
  const grok = command === 'grok'
  const vendorBin = command === 'opencode' ? join(home, '.opencode', 'bin')
    : ['kimi', 'kimi-code'].includes(command) ? join(env.KIMI_CODE_HOME || join(home, '.kimi-code'), 'bin') : null
  const preferred = vendorBin && path === undefined ? [vendorBin] : grok ? [join(env.GROK_HOME || join(home, '.grok'), 'bin'), join(home, '.local', 'bin')] : []
  const directories = explicitPath ? [''] : [...new Set([...preferred, ...searchPath.split(delimiter).filter(Boolean)])]
  const suffixes = process.platform === 'win32' && !extname(command) ? WINDOWS_EXECUTABLE_SUFFIXES : ['']
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = resolve(resolvedCwd, directory, command + suffix)
      try {
        await access(candidate, constants.X_OK)
        if (!(await stat(candidate)).isFile()) continue
        if (grok) {
          const { stdout } = await promisify(execFile)(candidate, ['--version'], { timeout: 3000, windowsHide: true, env: grokProfileEnv({ type: 'cursor', executable: candidate, env }) })
          if (!/\bv?2\.\d+\.\d+\b/.test(stdout)) continue
        }
        return candidate
      } catch { /* try the next candidate */ }
    }
  }
}
export async function requireProfileExecutable(profile, cwd) {
  if (profile.type !== 'dsh' && !await findExecutable(profile.executable, profile.env?.PATH, cwd, { ...process.env, ...profile.env })) {
    throw new Error(`所选执行主机未找到 ${profile.name} 的 CLI，请先在该主机安装或更新 Agent 配置。`)
  }
}

export async function agentDefaults(path = undefined, env = process.env) {
  const types = structuredClone(AGENT_TYPES)
  const commandsByType = {
    codex: ['codex'], claude: ['claude'], codebuddy: ['codebuddy'],
    cursor: ['grok', 'cursor-agent', 'agent'], gemini: ['gemini'],
    opencode: ['opencode'], kimi: ['kimi', 'kimi-code'], antigravity: ['agy'],
  }
  await Promise.all(Object.entries(commandsByType).map(async ([type, commands]) => {
    let resolved
    for (const command of commands) { resolved = await findExecutable(command, path, undefined, env); if (resolved) break }
    types[type] = { ...types[type], executable: resolved ?? commands[0], available: Boolean(resolved) }
  }))
  return types
}
export const builtinProfiles = types => ['dsh', 'codex', 'cursor', 'claude', 'codebuddy', 'antigravity', 'gemini', 'opencode', 'kimi'].map(type => ({ id: `builtin-${type}`, name: types[type].name, type, ...(type === 'dsh' ? {} : { executable: types[type].executable, args: [], env: {} }) }))
