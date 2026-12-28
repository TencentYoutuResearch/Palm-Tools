/** Resolve Agent CLIs and launch Windows batch shims through cmd.exe without a shell. */
import { homedir } from 'node:os'
import { spawn } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { basename, delimiter, dirname, extname, isAbsolute, join, resolve } from 'node:path'

export const WINDOWS_EXECUTABLE_SUFFIXES = ['.exe', '.com', '.cmd', '.bat']
const BATCH_EXTENSION = /\.(?:bat|cmd)$/i
const TRAILING_DOTS_AND_SPACES = /[.\s]+$/
const LINE_BREAK = /[\r\n]/

function envKey(env, name) {
  const upper = name.toUpperCase()
  return Object.keys(env ?? {}).find(key => key.toUpperCase() === upper)
}

export function envPath(env = process.env) {
  const key = envKey(env, 'PATH')
  return key ? env[key] : ''
}

export function setEnvPath(env, value) {
  env[envKey(env, 'PATH') ?? 'PATH'] = value
  return env
}

function stripQuotes(value) {
  const text = String(value ?? '').trim()
  return text.startsWith('"') && text.endsWith('"') ? text.slice(1, -1) : text
}

export function executableName(command) {
  return stripQuotes(command).split(/[\\/]/).pop()?.replace(/\.(?:exe|cmd|bat)$/i, '') ?? ''
}

export function isWindowsBatch(command) {
  return BATCH_EXTENSION.test(stripQuotes(command).replace(TRAILING_DOTS_AND_SPACES, ''))
}

export function resolveWindowsExecutable(command, path = '', cwd = process.cwd()) {
  const name = stripQuotes(command).replace(TRAILING_DOTS_AND_SPACES, '')
  if (!name) return
  const explicit = name.includes('/') || name.includes('\\') || isAbsolute(name)
  const directories = explicit
    ? ['']
    : String(path ?? '').split(';').map(entry => stripQuotes(entry)).filter(Boolean)
  const suffixes = extname(name) ? [''] : WINDOWS_EXECUTABLE_SUFFIXES
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = resolve(cwd, directory, name + suffix)
      try {
        if (statSync(candidate).isFile()) return candidate
      } catch { /* try the next candidate */ }
    }
  }
}

function assertCmdSafe(value, label) {
  const text = String(value)
  if (LINE_BREAK.test(text)) throw new TypeError(`${label} cannot contain line breaks when executed through cmd.exe`)
  return text
}

// %VAR% expands even inside quotes; cmd.exe turns %%cd:~,% back into a literal % with command extensions on.
function escapePercent(value) {
  return value.replace(/%/g, '%%cd:~,%')
}

/** Quote one argument for cmd.exe and the Microsoft C runtime used by batch shims. */
function quoteArgument(value, escapedQuote) {
  let quoted = '"'
  let backslashes = 0
  for (const char of value) {
    if (char === '\\') { backslashes += 1; continue }
    if (char === '"') quoted += '\\'.repeat(backslashes * 2) + escapedQuote
    else quoted += '\\'.repeat(backslashes) + char
    backslashes = 0
  }
  return `${quoted}${'\\'.repeat(backslashes * 2)}"`
}

export function windowsBatchCommandLine(command, args = []) {
  const executable = escapePercent(`"${assertCmdSafe(command, 'The command')}"`)
  const rest = args.map(arg => escapePercent(quoteArgument(assertCmdSafe(arg, 'The arguments'), '""')))
  return [executable, ...rest].join(' ')
}

/** Return the concrete command for spawn(); non-Windows and plain executables stay unchanged. */
export function resolveSpawnInvocation(command, args = [], { platform = process.platform, env = process.env, cwd = process.cwd() } = {}) {
  const original = { command, args: [...args], windowsVerbatimArguments: false, batch: false }
  if (platform !== 'win32' || !command) return original
  const resolved = resolveWindowsExecutable(command, envPath(env), cwd)
  if (!resolved) return original
  if (!isWindowsBatch(resolved)) return { ...original, command: resolved }
  const comspecKey = envKey(env, 'ComSpec')
  const comspec = (comspecKey ? env[comspecKey] : '') || 'cmd.exe'
  return {
    command: comspec,
    args: ['/d', '/e:on', '/v:off', '/s', '/c', `"${windowsBatchCommandLine(resolved, args)}"`],
    windowsVerbatimArguments: true,
    batch: true,
  }
}

/** Windows child.kill() only terminates cmd.exe; end the wrapped Agent tree as well. */
export function terminateProcessTree(child, { platform = process.platform } = {}) {
  if (platform !== 'win32' || !child?.pid) return Promise.resolve()
  return new Promise(resolveTermination => {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    killer.once('error', () => resolveTermination())
    killer.once('exit', () => resolveTermination())
  })
}

export function isGrokExecutable(command, overrides = {}) {
  const name = executableName(command)
  if (['grok', 'agent-host', 'gork'].includes(name)) return true
  if (name !== 'agent') return false
  const env = { ...process.env, ...overrides }
  const home = env.HOME || env.USERPROFILE || homedir()
  const localBin = process.platform === 'win32' ? undefined : join(home, '.local', 'bin')
  const path = overrides.PATH ?? [process.env.PATH, localBin].filter(Boolean).join(delimiter)
  const executable = /[\\/]/.test(command) ? command
    : process.platform === 'win32' ? resolveWindowsExecutable(command, path)
      : path.split(delimiter).filter(Boolean).map(dir => resolve(dir, command))
        .find(file => { try { return statSync(file).isFile() && Boolean(statSync(file).mode & 0o111) } catch { return false } })
  try {
    if (!executable) return false
    const target = realpathSync(executable)
    const directory = dirname(target)
    const file = basename(target).toLowerCase()
    if (basename(directory) === 'downloads' && file.startsWith('agent-host-2.')) return true
    if (basename(directory) === 'bin' && file === 'agent-host.exe') return true
    if (!['grok.exe', 'agent.exe', 'gork.exe'].includes(file)) return false
    const grokHome = [overrides.GROK_HOME, process.env.GROK_HOME].find(dir => dir && isAbsolute(dir)) ?? join(home, '.grok')
    return directory === realpathSync(join(grokHome, 'bin'))
  } catch { return false }
}
