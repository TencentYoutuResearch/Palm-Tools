/**
 * The static desktop mailbox (`mcp_servers.kode_sessions`) gives a plain Codex
 * CLI the kode_sessions tools. A managed session carries the session-bound
 * `kode` proxy instead and disables that server. Codex validates a server's
 * transport before it reads `enabled`, so the disable entry is only valid in a
 * configuration that already defines the server.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { defaultSourceHomeFor } from './agent-session-isolation.js'

export const DESKTOP_MAILBOX_SERVER = 'kode_sessions'

/** The lines of a TOML document without comments or multi-line string content. */
function structure(text) {
  const lines = []
  let open
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    if (open) { if (line.includes(open)) open = undefined; continue }
    let code = '', quote
    for (let i = 0; i < line.length; i++) {
      const char = line[i]
      code += char
      if (quote) {
        if (quote === '"' && char === '\\') code += line[++i] ?? ''
        else if (char === quote) quote = undefined
        continue
      }
      if (char === '#') { code = code.slice(0, -1); break }
      if (char !== '"' && char !== "'") continue
      const fence = char.repeat(3)
      if (!line.startsWith(fence, i)) { quote = char; continue }
      const end = line.indexOf(fence, i + 3)
      if (end < 0) { open = fence; break }
      code = `${code.slice(0, -1)}""`
      i = end + 2
    }
    lines.push(code)
  }
  return lines
}

const keyPath = text => text.split('.').map(part => part.trim().replace(/^(["'])(.*)\1$/, '$2')).filter(Boolean)
const isMailbox = path => path[0] === 'mcp_servers' && path[1] === DESKTOP_MAILBOX_SERVER

/** Index of the `=` that separates a key from its value, or -1. */
function assignment(code) {
  let quote
  for (let i = 0; i < code.length; i++) {
    const char = code[i]
    if (quote) {
      if (quote === '"' && char === '\\') i++
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '=') return i
  }
  return -1
}

/** Keys defined directly inside an inline table. */
function inlineKeys(value) {
  const keys = []
  let depth = 0, quote, token = '', key = true
  for (let i = 0; i < value.length; i++) {
    const char = value[i]
    if (quote) {
      if (quote === '"' && char === '\\') i++
      else if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'") { quote = char; continue }
    if (char === '{' || char === '[') { depth++; token = ''; key = true; continue }
    if (char === '}' || char === ']') { depth--; continue }
    if (depth !== 1) continue
    if (char === '=' && key) { keys.push(keyPath(token)[0]); key = false; continue }
    if (char === ',') { token = ''; key = true; continue }
    token += char
  }
  return keys.filter(Boolean)
}

/** Whether a Codex config.toml defines `mcp_servers.kode_sessions` at the top level. */
export function definesDesktopMailbox(text) {
  if (typeof text !== 'string' || !text.includes(DESKTOP_MAILBOX_SERVER)) return false
  let table = []
  for (const code of structure(text)) {
    const header = /^\s*\[([^\]]+)\]/.exec(code)
    if (header) {
      table = keyPath(header[1])
      if (isMailbox(table)) return true
      continue
    }
    const separator = assignment(code)
    if (separator < 0) continue
    const path = [...table, ...keyPath(code.slice(0, separator))]
    if (isMailbox(path)) return true
    if (path.length === 1 && path[0] === 'mcp_servers' && inlineKeys(code.slice(separator + 1)).includes(DESKTOP_MAILBOX_SERVER)) return true
  }
  return false
}

/**
 * The config files the Codex process of `profile` consults. The `user` files
 * are loaded when the app-server starts; the project file only joins threads
 * of a project the user config trusts.
 */
export function desktopMailboxConfigFiles(profile, cwd, { env = process.env, home = homedir() } = {}) {
  // The same environment RpcProcess hands to the Agent: profile values over the Host's.
  const child = { ...env, ...profile.env }
  const user = new Set()
  if (child.CODEX_HOME?.trim()) user.add(join(resolve(child.CODEX_HOME), 'config.toml'))
  else {
    // KODE_CODEX_SOURCE_HOME relocates what session isolation copies, not what Codex reads.
    const { KODE_CODEX_SOURCE_HOME, ...readable } = child
    try {
      user.add(join(defaultSourceHomeFor(profile, { env: readable, home: child.HOME?.trim() ? resolve(child.HOME) : home }), 'config.toml'))
    } catch { user.add(join(home, '.codex', 'config.toml')) }
  }
  return { user: [...user], project: join(cwd, '.codex', 'config.toml') }
}

const defines = file => {
  try { return definesDesktopMailbox(readFileSync(file, 'utf8')) } catch { return false }
}

/**
 * Where a managed session may disable the mailbox. `startup` licenses the `-c`
 * override: an override for a server the startup config does not define aborts
 * the app-server. `thread` licenses the per-thread entry, which also merges
 * with the project configuration.
 */
export function desktopMailboxState(profile, cwd, options) {
  const { user, project } = desktopMailboxConfigFiles(profile, cwd, options)
  const startup = user.some(defines)
  return { startup, thread: startup || defines(project) }
}
