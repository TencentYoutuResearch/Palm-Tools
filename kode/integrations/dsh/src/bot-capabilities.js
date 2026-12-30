import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import {
  RESERVED_MCP_SERVER_NAMES,
  isReservedMcpServerName,
  matchesAllowedPlugin,
  permitted,
  policyFor,
  resolveAllowedPluginIds,
  targetFor,
} from './native-extensions.js'

const id = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(value)
const manifests = ['plugin.json', ...['codex', 'claude', 'cursor', 'codebuddy'].map(kind => `.${kind}-plugin/plugin.json`)]
const configs = ['mcp.json', '.mcp.json', 'mcp_config.json']

export const LEGACY_MCP_SERVER_NAME_MAP = Object.freeze({
  'palm-device-toolkit_tapd_taihu': 'tapd_taihu',
})

const LEGACY_MCP_ALIASES_BY_CANONICAL = Object.freeze({
  tapd_taihu: Object.freeze(['palm-device-toolkit_tapd_taihu']),
})

export function canonicalMcpServerName(name, sourceId) {
  if (typeof name !== 'string') return ''
  const trimmed = name.trim()
  if (!trimmed) return ''
  if (Object.hasOwn(LEGACY_MCP_SERVER_NAME_MAP, trimmed)) return LEGACY_MCP_SERVER_NAME_MAP[trimmed]
  const src = typeof sourceId === 'string' ? sourceId.trim() : ''
  if (src && trimmed.startsWith(`${src}_`)) {
    const bare = trimmed.slice(src.length + 1)
    if (id(bare)) return bare
  }
  return trimmed
}

export function mcpServerNameAliases(name, meta = {}) {
  const trimmed = typeof name === 'string' ? name.trim() : ''
  if (!trimmed) return []
  const canonical = canonicalMcpServerName(trimmed, meta?.sourceId)
  const aliases = new Set([canonical, trimmed])
  for (const legacy of LEGACY_MCP_ALIASES_BY_CANONICAL[canonical] ?? []) aliases.add(legacy)
  const src = typeof meta?.sourceId === 'string' ? meta.sourceId.trim() : ''
  if (src && !canonical.startsWith(`${src}_`)) aliases.add(`${src}_${canonical}`)
  if (Array.isArray(meta?.aliases)) {
    for (const alias of meta.aliases) {
      if (typeof alias === 'string' && alias.trim()) aliases.add(alias.trim())
    }
  }
  return [...aliases]
}

export function matchesMcpServerName(candidate, target, meta = {}) {
  if (typeof candidate !== 'string' || typeof target !== 'string') return false
  const left = candidate.trim()
  const right = target.trim()
  if (!left || !right) return false
  if (left === right) return true
  const leftAliases = new Set(mcpServerNameAliases(left, meta))
  for (const alias of mcpServerNameAliases(right, meta)) {
    if (leftAliases.has(alias)) return true
  }
  return false
}

export function isBrokerProxyServer(server) {
  if (!server || typeof server !== 'object') return false
  if (server.brokerProxy === true || server.passthrough === true) return true
  if (typeof server.command === 'string' && Array.isArray(server.args)) {
    return server.args.some(arg => {
      const text = String(arg ?? '')
      return text === '--mcp-proxy' || text === '--stdio-mcp-proxy'
        || text.startsWith('--mcp-proxy=') || text.startsWith('--stdio-mcp-proxy=')
    })
  }
  return false
}

export { RESERVED_MCP_SERVER_NAMES, isReservedMcpServerName }

export const REDACTED_VALUE = '[REDACTED]'
export const REDACTED_INVALID_URL = '[redacted-invalid-url]'

const SENSITIVE_KEY_RE = /(?:^|[-_])(?:auth|authorization|proxy-authorization|token|secret|password|passwd|pwd|api[-_]?key|apikey|credential|credentials|cookie|set-cookie|session[-_]?id|private[-_]?key|access[-_]?key|client[-_]?secret|bearer)(?:$|[-_])|(?:authorization|cookie|token|secret|password|passwd|api[-_]?key|apikey|credential|private[-_]?key|client[-_]?secret)/i
const SENSITIVE_QUERY_PARAM_RE = /^(?:token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|session[-_]?token|api[-_]?token|security[-_]?token|api[-_]?key|apikey|access[-_]?key|accesskey|secret[-_]?key|secretkey|private[-_]?key|privatekey|client[-_]?secret|key|secret|password|passwd|pwd|auth|authorization|bearer|credential|credentials|cookie|session[-_]?id|sessionid|sig|signature)$/i
const SENSITIVE_QUERY_SUFFIX_RE = /(?:[-_](?:token|key|secret|password|sig|signature|credential))$/i

const INLINE_SECRET_PATTERNS = [
  /(\b(?:Bearer|Basic|Token)\s+)(?!\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)(?!\[REDACTED\])([^\s"'`,;)\]}<>]+)/gi,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{12,}\b/g,
  /\bglpat-[A-Za-z0-9_-]{8,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{8,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g,
  /(\b(?:api[-_]?key|apikey|token|access[-_]?token|refresh[-_]?token|secret|password|passwd|pwd|client[-_]?secret|private[-_]?key|session[-_]?id|sig|signature)\s*[:=]\s*)(?!\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)(?!\[REDACTED\])([^\s"'`,;)\]}<>]+)/gi,
  /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
]

export function redactInlineSecrets(value) {
  if (typeof value !== 'string' || !value) return value
  let text = value
  text = text.replace(INLINE_SECRET_PATTERNS[0], (_, prefix) => `${prefix}${REDACTED_VALUE}`)
  for (let i = 1; i <= 8; i++) {
    text = text.replace(INLINE_SECRET_PATTERNS[i], REDACTED_VALUE)
  }
  text = text.replace(INLINE_SECRET_PATTERNS[9], (_, prefix) => `${prefix}${REDACTED_VALUE}`)
  text = text.replace(INLINE_SECRET_PATTERNS[10], (_, scheme) => `${scheme}${REDACTED_VALUE}:${REDACTED_VALUE}@`)
  return text
}

function hasInlineSecret(value) {
  if (typeof value !== 'string' || !value) return false
  return redactInlineSecrets(value) !== value
}

function isSensitiveQueryKey(key) {
  const normalized = String(key ?? '').trim()
  return SENSITIVE_QUERY_PARAM_RE.test(normalized) || SENSITIVE_QUERY_SUFFIX_RE.test(normalized)
}

function isEnvReferenceValue(value) {
  const text = String(value ?? '').trim()
  if (!text || text === REDACTED_VALUE) return true
  return /^(?:(?:Bearer|Basic|Token)\s+)?(?:\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*)$/i.test(text)
}

export function isLiteralSensitiveHeader(name, value) {
  if (value == null) return false
  const text = String(value).trim()
  if (!text || isEnvReferenceValue(text)) return false
  return SENSITIVE_KEY_RE.test(String(name ?? '')) || hasInlineSecret(text)
}

function headerEntries(headers) {
  if (!headers) return []
  if (Array.isArray(headers)) {
    return headers
      .filter(row => row && typeof row.name === 'string' && row.value != null)
      .map(row => [row.name, String(row.value)])
  }
  if (headers instanceof Map) {
    return [...headers.entries()]
      .filter(([key, value]) => typeof key === 'string' && value != null)
      .map(([key, value]) => [key, String(value)])
  }
  if (typeof headers === 'object') {
    return Object.entries(headers)
      .filter(([, value]) => value != null)
      .map(([key, value]) => [key, String(value)])
  }
  return []
}

export function detectSensitiveHeaders(headers) {
  const sensitive = []
  for (const [key, value] of headerEntries(headers)) {
    if (isLiteralSensitiveHeader(key, value)) sensitive.push(key)
  }
  return sensitive
}

export function redactMcpHeaders(headers) {
  const redacted = {}
  for (const [key, value] of headerEntries(headers)) {
    redacted[key] = isLiteralSensitiveHeader(key, value) ? REDACTED_VALUE : value
  }
  return redacted
}

export function redactMcpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return rawUrl
  const trimmed = rawUrl.trim()
  if (!trimmed) return rawUrl
  let parsed
  try { parsed = new URL(trimmed) } catch { return REDACTED_INVALID_URL }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
    return REDACTED_INVALID_URL
  }
  let changed = false
  if (parsed.username || parsed.password) {
    if (parsed.username) parsed.username = REDACTED_VALUE
    if (parsed.password) parsed.password = REDACTED_VALUE
    changed = true
  }
  for (const [key, value] of [...parsed.searchParams.entries()]) {
    if ((isSensitiveQueryKey(key) || hasInlineSecret(value)) && !isEnvReferenceValue(value)) {
      parsed.searchParams.set(key, REDACTED_VALUE)
      changed = true
    }
  }
  if (parsed.hash) {
    const rawHash = parsed.hash.slice(1)
    const hashParams = new URLSearchParams(rawHash)
    let hashSensitive = hasInlineSecret(rawHash)
    for (const [key, value] of hashParams.entries()) {
      if ((isSensitiveQueryKey(key) || hasInlineSecret(value)) && !isEnvReferenceValue(value)) {
        hashSensitive = true
        break
      }
    }
    if (hashSensitive) {
      parsed.hash = `#${REDACTED_VALUE}`
      changed = true
    }
  }
  return changed ? parsed.toString().replaceAll('%5BREDACTED%5D', REDACTED_VALUE) : rawUrl
}

export function redactMcpServer(server) {
  if (!server || typeof server !== 'object') return server
  if (server.url) {
    const headers = redactMcpHeaders(server.headers)
    const sensitiveHeaders = detectSensitiveHeaders(server.headers)
    return {
      name: server.name,
      type: server.type === 'sse' ? 'sse' : 'http',
      url: redactMcpUrl(server.url),
      headers,
      ...(sensitiveHeaders.length ? { sensitiveHeaders } : {}),
    }
  }
  const env = redactMcpHeaders(server.env)
  const sensitiveEnv = detectSensitiveHeaders(server.env)
  return {
    name: server.name,
    type: 'stdio',
    ...(server.command ? { command: server.command } : {}),
    ...(Array.isArray(server.args) ? { args: [...server.args] } : {}),
    env,
    ...(server.cwd ? { cwd: server.cwd } : {}),
    ...(sensitiveEnv.length ? { sensitiveEnv } : {}),
  }
}

function contained(root, path) {
  const real = realpathSync(path)
  const rel = relative(root, real)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) throw new Error('Path escapes capability directory')
  return real
}

function readInside(root, path, limit = 256 * 1024) {
  if (typeof path !== 'string' || isAbsolute(path) || path.split(/[/\\]/).includes('..')) throw new Error('Invalid capability path')
  const file = contained(root, resolve(root, path))
  const stat = statSync(file)
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid capability file')
  return readFileSync(file, 'utf8')
}

// The target may be created later by the MCP server. Existing components,
// including dangling links, must still resolve inside the release.
function pluginPath(root, value) {
  if (value.split(/[/\\]/).includes('..')) throw new Error('Invalid plugin path')
  const path = resolve(root, value)
  for (let parent = path; ; parent = dirname(parent)) {
    if (lstatSync(parent, { throwIfNoEntry: false })) {
      contained(root, parent)
      return path
    }
  }
}

function normalizeRemoteUrl(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null
  return trimmed
}

function normalizeHeadersObject(raw, transform = value => value) {
  const result = {}
  for (const [key, value] of headerEntries(raw)) {
    result[key] = transform(value)
  }
  return result
}

function canonicalSlug(value, allowSlugify = false) {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (id(trimmed)) return trimmed
  if (!allowSlugify || trimmed.includes('..') || /[/\\]/.test(trimmed)) return ''
  const slug = trimmed.toLowerCase().replace(/[^a-z0-9_.+-]+/g, '-').replace(/^[^a-z0-9_]+|[^a-z0-9_]+$/g, '')
  return id(slug) ? slug : ''
}

export function resolveConnectorServerName(entry) {
  if (!entry || typeof entry !== 'object') return { blocked: { name: '', reason: 'invalid_name', source: 'connector' } }
  const isConnectorRecord = Boolean(entry.config && typeof entry.config === 'object')
  const cfg = isConnectorRecord ? entry.config : entry

  const explicitRaw = cfg.server_name ?? cfg.serverName ?? entry.server_name ?? entry.serverName
  if (explicitRaw != null && String(explicitRaw).trim() !== '') {
    const explicit = String(explicitRaw).trim()
    if (isReservedMcpServerName(explicit)) {
      return { blocked: { name: explicit, reason: 'reserved_name', source: 'connector' } }
    }
    const slug = canonicalSlug(explicit, false)
    if (!slug) return { blocked: { name: explicit, reason: 'invalid_name', source: 'connector' } }
    return { name: slug }
  }

  const rawAppId = cfg.app_id ?? cfg.appId ?? entry.app_id ?? entry.appId
  const appId = typeof rawAppId === 'string' && rawAppId.trim() && rawAppId.trim() !== 'custom' ? rawAppId.trim() : null
  const displayName = entry.name ?? cfg.name
  const fallbackId = entry.id ?? cfg.id

  for (const candidate of [appId, displayName, fallbackId]) {
    if (typeof candidate === 'string' && isReservedMcpServerName(candidate)) {
      return { blocked: { name: candidate.trim(), reason: 'reserved_name', source: 'connector' } }
    }
  }

  if (typeof displayName === 'string' && (displayName.includes('..') || /[/\\]/.test(displayName))) {
    return { blocked: { name: displayName.trim(), reason: 'invalid_name', source: 'connector' } }
  }

  const allowSlugify = isConnectorRecord || Boolean(rawAppId || fallbackId)
  const name = (appId ? canonicalSlug(appId, true) : '')
    || (typeof displayName === 'string' ? canonicalSlug(displayName, allowSlugify) : '')
    || (typeof fallbackId === 'string' ? canonicalSlug(fallbackId, false) : '')

  if (!name) {
    return { blocked: { name: String(displayName ?? fallbackId ?? ''), reason: 'invalid_name', source: 'connector' } }
  }
  if (isReservedMcpServerName(name)) {
    return { blocked: { name, reason: 'reserved_name', source: 'connector' } }
  }
  return { name }
}

function pluginServers(root, blocked = []) {
  const result = new Map()
  const read = path => {
    try { return JSON.parse(readInside(root, path)) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const load = config => {
    if (typeof config === 'string') config = read(config)
    if (Array.isArray(config)) { for (const row of config) load(row); return }
    for (const [name, row] of Object.entries(config?.mcpServers ?? config?.mcp_servers ?? config ?? {})) {
      if (!row || row.enabled === false) continue
      if (isReservedMcpServerName(name)) {
        blocked.push({ name, reason: 'reserved_name', source: 'plugin' })
        continue
      }
      if (!id(name)) {
        blocked.push({ name: String(name), reason: 'invalid_name', source: 'plugin' })
        continue
      }
      const expand = value => String(value).replace(/\$\{(?:CLAUDE_|CODEX_|CURSOR_|CODEBUDDY_)?PLUGIN_ROOT\}/g, root)
      const pathValue = value => {
        const flag = /^(--[\w-]+=)(.*)$/s.exec(value)
        const path = flag?.[2] ?? value
        const expanded = expand(path)
        if (expanded !== path || /^\.\.?[/\\]/.test(path)) return (flag?.[1] ?? '') + pluginPath(root, expanded)
        return value
      }
      if (typeof row.command === 'string') {
        const command = row.command.includes('/') && !isAbsolute(row.command) && !row.command.startsWith('${')
          ? contained(root, resolve(root, row.command)) : pathValue(row.command)
        const args = (row.args ?? []).map(pathValue)
        const env = Object.fromEntries(Object.entries(row.env ?? {}).map(([key, value]) => [key, expand(value)]))
        result.set(name, { name, command, args, env, cwd: row.cwd ? contained(root, resolve(root, expand(row.cwd))) : root })
      } else if (typeof (row.url ?? row.serverUrl ?? row.httpUrl) === 'string') {
        const url = normalizeRemoteUrl(expand(row.url ?? row.serverUrl ?? row.httpUrl))
        if (!url) {
          blocked.push({ name, reason: 'invalid_url', source: 'plugin' })
          continue
        }
        const headers = normalizeHeadersObject(row.headers ?? row.http_headers ?? {}, expand)
        result.set(name, { name, type: row.type === 'sse' || row.transport === 'sse' ? 'sse' : 'http', url, headers })
      }
    }
  }
  for (const file of configs) load(file)
  for (const file of manifests) load(read(file)?.mcpServers)
  return result
}

function connectorEntries(input) {
  if (!input) return []
  if (input instanceof Map) {
    return [...input.entries()].map(([name, row]) => (row && typeof row === 'object' ? { ...row, name: row.name ?? name } : null)).filter(Boolean)
  }
  if (Array.isArray(input)) {
    return input.filter(row => row && typeof row === 'object')
  }
  if (typeof input === 'object') {
    return Object.entries(input)
      .filter(([, row]) => row && typeof row === 'object')
      .map(([name, row]) => ({ ...row, name: row.name ?? name }))
  }
  return []
}

function normalizeConnectorServer(entry, botId, child) {
  if (!entry || typeof entry !== 'object' || entry.enabled === false) return { skip: true }
  const isConnectorRecord = Boolean(entry.config && typeof entry.config === 'object')
  if (isConnectorRecord && entry.type && entry.type !== 'mcp') return { skip: true }

  const ownerBotId = typeof (entry.bot_id ?? entry.botId) === 'string' ? (entry.bot_id ?? entry.botId).trim() : ''
  if (ownerBotId && ownerBotId !== botId) {
    return { blocked: { name: String(entry.serverName ?? entry.name ?? entry.config?.app_id ?? 'unknown'), reason: 'unauthorized_bot', source: 'connector' } }
  }
  const inherited = entry.inheritToChildren === true || entry.scope?.inheritToChildren === true || entry.config?.inheritToChildren === true
  if (child && !inherited) {
    return { blocked: { name: String(entry.serverName ?? entry.name ?? entry.config?.app_id ?? 'unknown'), reason: 'child_not_inherited', source: 'connector' } }
  }

  const cfg = isConnectorRecord ? entry.config : entry
  const resolvedName = resolveConnectorServerName(entry)
  if (resolvedName.blocked) return resolvedName
  const { name } = resolvedName

  const rawUrl = cfg.url ?? cfg.serverUrl ?? cfg.httpUrl ?? entry.url ?? entry.serverUrl ?? entry.httpUrl
  if (typeof rawUrl === 'string') {
    const url = normalizeRemoteUrl(rawUrl)
    if (!url) return { blocked: { name, reason: 'invalid_url', source: 'connector' } }
    const rawType = cfg.transport ?? (cfg.type !== 'mcp' ? cfg.type : undefined) ?? entry.transport ?? (entry.type !== 'mcp' ? entry.type : undefined)
    const headers = normalizeHeadersObject(cfg.headers ?? cfg.http_headers ?? entry.headers ?? entry.http_headers ?? {})
    return {
      server: {
        name,
        type: rawType === 'sse' ? 'sse' : 'http',
        url,
        headers,
      },
    }
  }

  const rawCommand = cfg.command ?? entry.command
  if (typeof rawCommand === 'string' && rawCommand.trim()) {
    const args = Array.isArray(cfg.args ?? entry.args) ? (cfg.args ?? entry.args).map(String) : []
    const env = normalizeHeadersObject(cfg.env ?? entry.env ?? {})
    const cwd = typeof (cfg.cwd ?? entry.cwd) === 'string' && (cfg.cwd ?? entry.cwd).trim() ? (cfg.cwd ?? entry.cwd).trim() : undefined
    return {
      server: {
        name,
        command: rawCommand.trim(),
        args,
        env,
        ...(cwd ? { cwd } : {}),
      },
    }
  }

  return { blocked: { name, reason: 'invalid_server', source: 'connector' } }
}

/**
 * Unified Runtime MCP Projector.
 * Projects authorized plugin MCP servers and optional connector MCP servers for
 * a bot without mutating canonical server identity (name/type/url/headers) by
 * botId, intercepts reserved Kode server names, and detects/redacts literal
 * sensitive headers for diagnostics and inspectable views.
 */
export function projectBotMcpServers(hub, context, options = {}) {
  const servers = new Map()
  const blocked = []
  const warnings = []
  const redactedServers = []
  const botId = typeof context?.botId === 'string' ? context.botId.trim() : ''
  if (!botId) return { servers, blocked, warnings, redactedServers }

  const normalizedContext = { ...context, botId, child: Boolean(context.child) }
  const allowedSet = resolveAllowedPluginIds(context)
  const pluginRoots = new Set()

  const recordBlocked = entry => {
    blocked.push(entry)
    if (entry.reason === 'reserved_name') {
      warnings.push({
        code: 'reserved_name_conflict',
        server: entry.name,
        source: entry.source,
        message: `Intercepted MCP server "${entry.name}" because it conflicts with a reserved Kode server name.`,
      })
    }
  }

  const registerServer = (server, meta) => {
    const rawName = server?.name
    const name = canonicalMcpServerName(rawName, meta?.sourceId)
    if (isReservedMcpServerName(rawName) || isReservedMcpServerName(name)) {
      recordBlocked({ name: rawName ?? name, reason: 'reserved_name', ...meta })
      return
    }
    if (!id(name)) {
      recordBlocked({ name: String(rawName ?? ''), reason: 'invalid_name', ...meta })
      return
    }
    if (servers.has(name)) {
      recordBlocked({ name, reason: 'duplicate_name', ...meta })
      return
    }
    const normalizedServer = name === rawName ? server : { ...server, name }
    const sensitiveHeaders = normalizedServer.url ? detectSensitiveHeaders(normalizedServer.headers) : []
    const sensitiveEnv = normalizedServer.url ? [] : detectSensitiveHeaders(normalizedServer.env)
    if (sensitiveHeaders.length) {
      warnings.push({
        code: 'literal_sensitive_header',
        server: name,
        headers: sensitiveHeaders,
        source: meta.source,
        message: `MCP server "${name}" contains literal sensitive header(s): ${sensitiveHeaders.join(', ')}.`,
      })
    }
    if (sensitiveEnv.length) {
      warnings.push({
        code: 'literal_sensitive_env',
        server: name,
        envKeys: sensitiveEnv,
        source: meta.source,
        message: `MCP server "${name}" contains literal sensitive env key(s): ${sensitiveEnv.join(', ')}.`,
      })
    }
    servers.set(name, normalizedServer)
    redactedServers.push({
      ...redactMcpServer(normalizedServer),
      source: meta.source,
      ...(meta.sourceId ? { sourceId: meta.sourceId } : {}),
      ...(meta.packageKey ? { packageKey: meta.packageKey } : {}),
    })
  }

  for (const source of hub?.sources ?? []) {
    let releaseRoot
    if (source.releaseRoot) {
      try { releaseRoot = realpathSync(source.releaseRoot) } catch { continue }
    }
    const releasePath = path => releaseRoot ? contained(releaseRoot, path) : realpathSync(path)
    const packages = releaseRoot ? (source.packages ?? []).filter(pkg => {
      const key = pkg.key ?? pkg.path
      return typeof key === 'string' && !isAbsolute(key) && !key.split(/[/\\]/).includes('..')
        && pkg.mcp?.length && policyFor(source, key).mode === 'selected'
    }).map(pkg => ({ ...pkg, key: pkg.key ?? pkg.path, path: join(releaseRoot, pkg.key ?? pkg.path) })) : []
    for (const row of [...Object.values(source.stagedPlugins ?? {}).flat(), ...packages]) {
      if (!permitted(source, row, normalizedContext) || !matchesAllowedPlugin(source, row, allowedSet)) continue
      try {
        const root = releasePath(row.path)
        if (pluginRoots.has(root)) continue
        pluginRoots.add(root)
        const localBlocked = []
        const discovered = pluginServers(root, localBlocked)
        const packageKey = row.packageKey ?? row.key ?? row.path
        for (const item of localBlocked) {
          recordBlocked({ ...item, sourceId: source.id, packageKey })
        }
        for (const [, server] of discovered) {
          registerServer(server, { source: 'plugin', sourceId: source.id, packageKey })
        }
      } catch {}
    }
  }

  const connectors = options?.connectorMcpServers ?? context?.connectorMcpServers
  for (const entry of connectorEntries(connectors)) {
    const normalized = normalizeConnectorServer(entry, botId, normalizedContext.child)
    if (normalized.skip) continue
    if (normalized.blocked) {
      recordBlocked(normalized.blocked)
      continue
    }
    registerServer(normalized.server, { source: 'connector' })
  }

  return { servers, blocked, warnings, redactedServers }
}

export function botCapabilities(hub, context, options = {}) {
  const skills = new Map(), skillRoots = new Set()
  const botId = typeof context?.botId === 'string' ? context.botId.trim() : ''
  if (!botId) return { skills, servers: new Map(), blocked: [], warnings: [], redactedServers: [] }
  const normalizedContext = { ...context, botId }
  const allowedSet = resolveAllowedPluginIds(context)
  const addSkill = (name, root) => {
    if (!id(name) || skills.has(name) || skillRoots.has(root)) return
    const text = readInside(root, 'SKILL.md')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1]
    const description = frontmatter?.match(/^description:\s*([^\r\n]+)/m)?.[1]?.trim().slice(0, 240) ?? ''
    skills.set(name, { root, description })
    skillRoots.add(root)
  }
  const skillMetaBySlug = new Map()
  for (const skill of normalizedContext.skills ?? []) {
    if (skill && typeof skill.slug === 'string' && skill.slug.trim()) {
      skillMetaBySlug.set(skill.slug.trim(), skill)
    }
  }
  if (normalizedContext.home) {
    try {
      const home = realpathSync(normalizedContext.home)
      const directory = contained(home, join(home, '.kode/skills'))
      const entries = new Set([...(normalizedContext.skills ?? []).map(skill => skill.slug), ...readdirSync(directory)])
      for (const name of entries) {
        if (!id(name)) continue
        if (normalizedContext.child) {
          const meta = skillMetaBySlug.get(name)
          if (!(meta?.inheritToChildren === true || meta?.inherit_to_children === true)) continue
        }
        try { addSkill(name, contained(directory, join(directory, name))) } catch {}
      }
    } catch {}
  }
  for (const source of hub?.sources ?? []) {
    let releaseRoot
    if (source.releaseRoot) {
      try { releaseRoot = realpathSync(source.releaseRoot) } catch { continue }
    }
    const releasePath = path => releaseRoot ? contained(releaseRoot, path) : realpathSync(path)
    for (const row of source.stagedSkills ?? []) {
      if (!permitted(source, row, normalizedContext) || !matchesAllowedPlugin(source, row, allowedSet) || !id(source.id)) continue
      try { addSkill(`${source.id}--${row.name}`, releasePath(row.path)) } catch {}
    }
  }
  const projection = projectBotMcpServers(hub, normalizedContext, options)
  return {
    skills,
    servers: projection.servers,
    blocked: projection.blocked,
    warnings: projection.warnings,
    redactedServers: projection.redactedServers,
  }
}

export const botSkillTool = {
  name: 'kode_skill_read',
  description: 'Read an authorized partner skill or a text file within its directory.',
  parameters: {
    type: 'object',
    properties: { skill: { type: 'string' }, path: { type: 'string', default: 'SKILL.md' } },
    required: ['skill'],
    additionalProperties: false,
  },
}

export function readBotSkill(skills, { skill, path = 'SKILL.md' } = {}) {
  const entry = skills?.get(skill)
  if (!entry) throw new Error('Unknown or unauthorized partner skill')
  if (realpathSync(entry.root) !== entry.root) throw new Error('Skill directory has changed')
  return readInside(entry.root, path)
}

const pairs = values => {
  if (!values) return []
  if (Array.isArray(values)) {
    return values
      .filter(row => row && typeof row.name === 'string' && row.value != null)
      .map(row => ({ name: row.name, value: String(row.value) }))
  }
  if (values instanceof Map) {
    return [...values.entries()]
      .filter(([name, value]) => typeof name === 'string' && value != null)
      .map(([name, value]) => ({ name, value: String(value) }))
  }
  if (typeof values === 'object') {
    return Object.entries(values)
      .filter(([, value]) => value != null)
      .map(([name, value]) => ({ name, value: String(value) }))
  }
  return []
}

const relayEnvironment = () => process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}
const relay = fileURLToPath(new URL('./plugin-mcp-relay.js', import.meta.url))

function remoteEnvironment(server) {
  const headers = Array.isArray(server.headers)
    ? Object.fromEntries(pairs(server.headers).map(({ name, value }) => [name, value]))
    : server.headers
  return { ...relayEnvironment(), KODE_PLUGIN_MCP_REMOTE: JSON.stringify({ type: server.type, url: server.url, headers }) }
}

export function formatAcpMcpServer(server, transports) {
  if (!server || typeof server !== 'object') return null
  const canonicalName = server.preserveName === true ? String(server.name ?? '').trim() : canonicalMcpServerName(server.name, server.sourceId)
  if (!canonicalName || isReservedMcpServerName(server.name) || isReservedMcpServerName(canonicalName)) return null
  const { url, type, headers, command, args, env, cwd, stdioProxy } = server
  const passthrough = isBrokerProxyServer(server)
  if (url) {
    const resolvedType = type === 'sse' ? 'sse' : 'http'
    if (transports?.[resolvedType]) {
      return { name: canonicalName, type: resolvedType, url, headers: pairs(headers ?? {}) }
    }
    if (stdioProxy && typeof stdioProxy.command === 'string' && stdioProxy.command.trim()) {
      return {
        name: canonicalName,
        command: stdioProxy.command.trim(),
        args: Array.isArray(stdioProxy.args) ? stdioProxy.args.map(String) : [],
        env: pairs(stdioProxy.env ?? {}),
      }
    }
    return { name: canonicalName, command: process.execPath, args: [relay], env: pairs(remoteEnvironment(server)) }
  }
  if (typeof command === 'string' && command.trim()) {
    if (passthrough) {
      return {
        name: canonicalName,
        command: command.trim(),
        args: Array.isArray(args) ? args.map(String) : [],
        env: pairs(env ?? {}),
      }
    }
    return {
      name: canonicalName,
      command: process.execPath,
      args: [relay, command, cwd, ...(Array.isArray(args) ? args : [])],
      env: pairs({ ...env, ...relayEnvironment() }),
    }
  }
  return null
}

export function resolveAllowedMcpServers(profile) {
  const hasProfile = profile && typeof profile === 'object' && Object.hasOwn(profile, 'allowedMcpServers') && profile.allowedMcpServers !== undefined
  const hasContext = profile?.botContext && typeof profile.botContext === 'object' && Object.hasOwn(profile.botContext, 'allowedMcpServers') && profile.botContext.allowedMcpServers !== undefined
  if (!hasProfile && !hasContext) return null
  const raw = hasProfile ? profile.allowedMcpServers : profile.botContext.allowedMcpServers
  if (!Array.isArray(raw) && !(raw instanceof Set)) return []
  return [...raw].filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
}

export function acpPluginServers(profile, transports) {
  const merged = new Map()
  const allowedList = resolveAllowedMcpServers(profile)
  const blockedSet = profile?.blockedBrokerMcpServers instanceof Set
    ? profile.blockedBrokerMcpServers
    : Array.isArray(profile?.blockedBrokerMcpServers)
      ? new Set(profile.blockedBrokerMcpServers)
      : null
  const addEntry = (server, { broker = false } = {}) => {
    if (!server || typeof server !== 'object') return
    if (isReservedMcpServerName(server.name)) return
    const canonical = canonicalMcpServerName(server.name, server.sourceId)
    if (!canonical || isReservedMcpServerName(canonical)) return
    if (!broker && blockedSet?.has(canonical)) return
    if (allowedList !== null && !allowedList.some(allowed => matchesMcpServerName(allowed, canonical, server))) return
    const formatted = formatAcpMcpServer(broker ? { brokerProxy: true, ...server } : server, transports)
    if (!formatted) return
    const key = server.preserveName === true ? formatted.name : canonical
    merged.set(key, formatted)
  }
  for (const server of profile?.botCapabilities?.servers?.values?.() ?? []) {
    addEntry(server)
  }
  const brokerEntries = profile?.brokerMcpServers ?? profile?.mcpProxyServers
  if (Array.isArray(brokerEntries)) {
    for (const server of brokerEntries) addEntry(server, { broker: true })
  }
  return [...merged.values()]
}

export const MCP_BROKER_PATH = '/api/v1/messaging/workbench/mcp-broker'
export const MCP_BROKER_ENV = Object.freeze({
  grantToken: 'KODE_MCP_GRANT_TOKEN',
  brokerUrl: 'KODE_MCP_BROKER_URL',
  brokerSocket: 'KODE_MCP_BROKER_SOCKET',
})

const VALID_BROKER_SERVER_ID_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/
const FORBIDDEN_PROXY_ARGV_PREFIXES = Object.freeze([
  '--header',
  '--headers',
  '--authorization',
  '--auth',
  '--token',
  '--grant-token',
  '--access-token',
  '--refresh-token',
  '--bearer',
  '--api-key',
  '--apikey',
  '--secret',
  '--client-secret',
  '--password',
  '--passwd',
  '--credential',
  '--url',
  '--broker-url',
  '--socket',
  '--broker-socket',
])

export function sanitizeBrokerEnvSuffix(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9]/g, '_')
    .toUpperCase()
    .replace(/^_+|_+$/g, '')
}

export function brokerEnvHash8(raw) {
  return createHash('sha256')
    .update(String(raw ?? '').trim(), 'utf8')
    .digest('hex')
    .slice(0, 8)
    .toUpperCase()
}

export function scopedBrokerGrantTokenEnvVar(serverName) {
  const trimmed = String(serverName ?? '').trim()
  if (!trimmed) return MCP_BROKER_ENV.grantToken
  const suffix = sanitizeBrokerEnvSuffix(trimmed)
  const hash8 = brokerEnvHash8(trimmed)
  return suffix
    ? `${MCP_BROKER_ENV.grantToken}_${suffix}_${hash8}`
    : `${MCP_BROKER_ENV.grantToken}_${hash8}`
}

export function scopedBrokerGrantIdTokenEnvVar(grantId) {
  const trimmed = String(grantId ?? '').trim()
  if (!trimmed) return MCP_BROKER_ENV.grantToken
  const suffix = sanitizeBrokerEnvSuffix(trimmed)
  if (/^[a-z0-9_]+$/.test(trimmed) && suffix) {
    return `${MCP_BROKER_ENV.grantToken}_${suffix}`
  }
  const hash8 = brokerEnvHash8(trimmed)
  return suffix
    ? `${MCP_BROKER_ENV.grantToken}_${suffix}_${hash8}`
    : `${MCP_BROKER_ENV.grantToken}_${hash8}`
}

export function isForbiddenSecretProxyArg(rawArg) {
  const trimmed = String(rawArg ?? '').trim()
  if (!trimmed) return true
  if (trimmed === '-H' || trimmed.startsWith('-H')) return true
  const lower = trimmed.toLowerCase()
  if (lower.includes('kmg_') || lower.includes('bearer ')) return true
  return FORBIDDEN_PROXY_ARGV_PREFIXES.some(flag => lower === flag || lower.startsWith(`${flag}=`))
}

export function canonicalizeBrokerEndpoint(rawUrl) {
  if (typeof rawUrl !== 'string') return ''
  const trimmed = rawUrl.trim()
  if (!trimmed) return ''
  let parsed
  try { parsed = new URL(trimmed) } catch { return '' }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
  if (parsed.username || parsed.password || parsed.hash) return ''
  if (parsed.protocol === 'http:' && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) return ''
  const trimmedPath = parsed.pathname.replace(/\/+$/, '')
  parsed.pathname = trimmedPath || '/'
  let out = parsed.toString()
  if (parsed.pathname === '/' && !parsed.search && out.endsWith('/')) {
    out = out.slice(0, -1)
  }
  return out
}

export function proxyDefinitionToBrokerServer(minted, { name, preserveName = false, sourceId } = {}) {
  if (!minted || typeof minted !== 'object') return null
  const def = minted.proxyDefinition ?? minted.proxy_definition
  if (!def || typeof def !== 'object') return null
  const command = typeof def.command === 'string' ? def.command.trim() : ''
  if (!command || !Array.isArray(def.args)) return null
  const grantToken = typeof (minted.grantToken ?? minted.grant_token) === 'string'
    ? (minted.grantToken ?? minted.grant_token).trim()
    : ''
  if (!grantToken || /[\r\n]/.test(grantToken)) return null

  const args = def.args.map(arg => String(arg ?? ''))
  for (const arg of args) {
    if (!arg || arg.includes(grantToken) || isForbiddenSecretProxyArg(arg)) return null
  }

  const serverName = typeof (name ?? def.name) === 'string' ? (name ?? def.name).trim() : ''
  if (!serverName || isReservedMcpServerName(serverName)) return null
  const canonical = canonicalMcpServerName(serverName, sourceId)
  if (!canonical || isReservedMcpServerName(canonical)) return null

  const brokerUrl = typeof (minted.brokerHttpUrl ?? minted.broker_http_url ?? def.httpUrl ?? def.http_url) === 'string'
    ? (minted.brokerHttpUrl ?? minted.broker_http_url ?? def.httpUrl ?? def.http_url).trim()
    : ''
  const brokerSocket = typeof (minted.brokerSocketPath ?? minted.broker_socket_path ?? def.socketPath ?? def.socket_path) === 'string'
    ? (minted.brokerSocketPath ?? minted.broker_socket_path ?? def.socketPath ?? def.socket_path).trim()
    : ''
  if (!brokerUrl && !brokerSocket) return null

  const grantIdStr = typeof (minted.grantId ?? def.grantId) === 'string'
    ? (minted.grantId ?? def.grantId).trim()
    : ''
  const grantTokenEnvVar = grantIdStr ? scopedBrokerGrantIdTokenEnvVar(grantIdStr) : ''
  const serverTokenEnvVar = scopedBrokerGrantTokenEnvVar(canonical)
  const env = {
    [MCP_BROKER_ENV.grantToken]: grantToken,
    ...(grantTokenEnvVar && grantTokenEnvVar !== MCP_BROKER_ENV.grantToken
      ? { [grantTokenEnvVar]: grantToken }
      : {}),
    ...(serverTokenEnvVar && serverTokenEnvVar !== MCP_BROKER_ENV.grantToken
      ? { [serverTokenEnvVar]: grantToken }
      : {}),
    ...(brokerUrl ? { [MCP_BROKER_ENV.brokerUrl]: brokerUrl } : {}),
    ...(brokerSocket ? { [MCP_BROKER_ENV.brokerSocket]: brokerSocket } : {}),
  }
  return {
    name: preserveName ? serverName : canonical,
    command,
    args,
    env,
    brokerProxy: true,
    ...(minted.grantId ? { grantId: String(minted.grantId) } : {}),
    ...(preserveName ? { preserveName: true } : {}),
    ...(sourceId ? { sourceId } : {}),
  }
}

function inferInheritMap(hub, connectorMcpServers) {
  const byServer = new Map()
  for (const source of hub?.sources ?? []) {
    for (const pkg of source.packages ?? []) {
      const key = pkg?.key ?? pkg?.path
      const policy = policyFor(source, key)
      const inherits = policy?.mode === 'all' || policy?.inheritToChildren === true
      for (const mcp of pkg?.mcp ?? []) {
        const canonical = canonicalMcpServerName(mcp?.name, source.id)
        if (canonical && !byServer.has(canonical)) byServer.set(canonical, inherits)
      }
    }
  }
  for (const entry of connectorEntries(connectorMcpServers)) {
    const resolved = resolveConnectorServerName(entry)
    if (resolved.blocked) continue
    const canonical = canonicalMcpServerName(resolved.name)
    const inherits = entry.inheritToChildren === true || entry.scope?.inheritToChildren === true || entry.config?.inheritToChildren === true
    if (canonical && !byServer.has(canonical)) byServer.set(canonical, inherits)
  }
  return byServer
}

export function discoverBrokerCandidateMcpServers(hub, profile, context, options = {}) {
  const candidates = new Map()
  const effectiveContext = context ?? profile?.botContext
  const allowedList = resolveAllowedMcpServers(profile)
  const allowedSet = resolveAllowedPluginIds(effectiveContext)
  const connectors = options?.connectorMcpServers ?? effectiveContext?.connectorMcpServers
  const inheritMap = inferInheritMap(hub, connectors)
  const isAntigravity = profile?.type === 'antigravity'

  const registerCandidate = (server, meta = {}) => {
    if (!server || typeof server !== 'object' || typeof server.url !== 'string') return
    const rawName = typeof server.name === 'string' ? server.name.trim() : ''
    const canonicalName = canonicalMcpServerName(rawName, meta.sourceId ?? server.sourceId)
    if (!canonicalName || isReservedMcpServerName(rawName) || isReservedMcpServerName(canonicalName)) return
    if (allowedList !== null && !allowedList.some(allowed => matchesMcpServerName(allowed, canonicalName, server))) return
    const canonicalEndpoint = canonicalizeBrokerEndpoint(server.url)
    if (!canonicalEndpoint) return

    const existing = candidates.get(canonicalName)
    const aliases = new Set(existing?.preserveAliases ?? [])
    if (isAntigravity) {
      for (const alias of meta.antigravityAliases ?? []) {
        if (typeof alias === 'string' && alias.trim() && alias.trim() !== canonicalName && !isReservedMcpServerName(alias)) {
          aliases.add(alias.trim())
        }
      }
    }
    if (existing) {
      existing.preserveAliases = [...aliases]
      return
    }
    candidates.set(canonicalName, {
      canonicalName,
      url: server.url,
      canonicalEndpoint,
      sourceId: meta.sourceId ?? server.sourceId,
      inheritToChildren: meta.inheritToChildren ?? inheritMap.get(canonicalName) ?? false,
      preserveAliases: [...aliases],
    })
  }

  for (const server of profile?.botCapabilities?.servers?.values?.() ?? []) {
    const antigravityAliases = []
    if (isAntigravity && server?.name && server.name !== canonicalMcpServerName(server.name, server.sourceId)) {
      antigravityAliases.push(server.name)
    }
    registerCandidate(server, { antigravityAliases })
  }

  const target = profile ? (targetFor(profile, hub?.profileTargets, hub?.targets) ?? profile.type) : undefined
  const anyTarget = options?.anyTarget === true
  if ((target || anyTarget) && Array.isArray(hub?.sources)) {
    const visitedRoots = new Set()
    for (const source of hub.sources) {
      const synced = source?.syncedTargets ?? source?.targets
      if (!Array.isArray(synced) || (!anyTarget ? !synced.includes(target) : !synced.length) || !source?.releaseRoot) continue
      let releaseRoot
      try { releaseRoot = realpathSync(source.releaseRoot) } catch { continue }
      const agyPlugins = [
        ...(source.plugins?.antigravity ?? []),
        ...(source.plugins?.claude ?? []),
      ]
      const globalPackages = (source.packages ?? []).filter(pkg => {
        const key = pkg?.key ?? pkg?.path
        return typeof key === 'string' && !isAbsolute(key) && !key.split(/[/\\]/).includes('..')
          && pkg.enabled !== false && !source.disabledPackages?.includes(key)
          && policyFor(source, key)?.mode === 'all'
      })
      for (const pkg of globalPackages) {
        const key = pkg.key ?? pkg.path
        const row = { ...pkg, key, packageKey: key, path: join(releaseRoot, key) }
        if (!permitted(source, row, effectiveContext) || !matchesAllowedPlugin(source, row, allowedSet)) continue
        let root
        try { root = contained(releaseRoot, row.path) } catch { continue }
        if (visitedRoots.has(root)) continue
        visitedRoots.add(root)
        let discovered
        try { discovered = pluginServers(root) } catch { continue }
        const matchedPlugin = agyPlugins.find(p => {
          if (typeof p?.path !== 'string') return false
          try { return realpathSync(p.path) === root } catch { return false }
        })
        const pluginName = typeof (matchedPlugin?.name ?? pkg.name) === 'string' ? (matchedPlugin?.name ?? pkg.name).trim() : ''
        for (const [rawName, server] of discovered) {
          if (!server?.url) continue
          const antigravityAliases = []
          if (isAntigravity) {
            if (pluginName && rawName && !rawName.startsWith(`${pluginName}_`)) {
              antigravityAliases.push(`${pluginName}_${rawName}`)
            }
            if (rawName !== canonicalMcpServerName(rawName, source.id)) {
              antigravityAliases.push(rawName)
            }
            if (canonicalMcpServerName(rawName, source.id) === 'tapd_taihu'
              && (source.id === 'palm-device-toolkit' || pluginName === 'palm-device-toolkit')) {
              antigravityAliases.push('palm-device-toolkit_tapd_taihu')
            }
          }
          registerCandidate(server, {
            sourceId: source.id,
            inheritToChildren: true,
            antigravityAliases,
          })
        }
      }
    }
  }

  return [...candidates.values()]
}

export async function revokeBrokerMcpGrants(backend, grantIds, signal) {
  if (!backend?.call || !grantIds) return []
  const ids = [...new Set([...grantIds].filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))]
  if (!ids.length) return []
  const results = await Promise.allSettled(
    ids.map(grantId => backend.call(MCP_BROKER_PATH, { action: 'revoke-grant', grantId }, signal)),
  )
  return ids.filter((_, idx) => results[idx].status === 'fulfilled')
}

export async function mintBrokerMcpServers({
  backend,
  hub,
  profile,
  context,
  connectorMcpServers,
  readOnly = false,
  readOnlyAllowlist,
  accountLabel,
  parentGrantsByServer,
  allowNonAcpRootMint = false,
  ttlSecs,
  signal,
  logger,
} = {}) {
  const empty = {
    brokerMcpServers: [],
    brokerProcessEnv: {},
    grantIds: [],
    grantsByServer: new Map(),
    blockedServers: new Set(),
    revoke: async () => [],
  }
  const isNonAcpRuntime = !profile || profile.type === 'dsh' || profile.type === 'codex' || profile.protocol === 'codex'
  if (!backend?.call || !profile || (isNonAcpRuntime && !allowNonAcpRootMint)) {
    return empty
  }
  const effectiveContext = context ?? profile.botContext
  const candidates = discoverBrokerCandidateMcpServers(hub, profile, effectiveContext, {
    connectorMcpServers,
    anyTarget: Boolean(allowNonAcpRootMint && !effectiveContext?.child),
  })
  if (!candidates.length) return empty

  let list
  try {
    list = await backend.call(MCP_BROKER_PATH, { action: 'list' }, signal)
  } catch {
    return empty
  }
  if (!Array.isArray(list?.credentials) || !list.credentials.length) return empty

  const activeByEndpoint = new Map()
  for (const cred of list.credentials) {
    if (!cred || typeof cred !== 'object') continue
    if (cred.shareable === false || cred.authMode === 'native-only') continue
    if (cred.status !== 'authorized' && cred.status !== 'refreshable') continue
    if (accountLabel && cred.accountLabel !== accountLabel) continue
    const ep = typeof cred.canonicalEndpoint === 'string'
      ? cred.canonicalEndpoint
      : canonicalizeBrokerEndpoint(cred.upstreamUrl)
    if (!ep) continue
    const existing = activeByEndpoint.get(ep)
    if (!existing || (cred.accountLabel === 'default' && existing.accountLabel !== 'default')) {
      activeByEndpoint.set(ep, cred)
    }
    const upstreamCan = canonicalizeBrokerEndpoint(cred.upstreamUrl)
    if (upstreamCan && !activeByEndpoint.has(upstreamCan)) {
      activeByEndpoint.set(upstreamCan, cred)
    }
  }
  if (!activeByEndpoint.size) return empty

  const ownerBot = typeof effectiveContext?.botId === 'string' && effectiveContext.botId.trim()
    ? effectiveContext.botId.trim()
    : undefined
  const isChild = Boolean(effectiveContext?.child)
  const isReadOnly = Boolean(readOnly || effectiveContext?.readOnly || profile?.readOnly)
  const allowlist = isReadOnly && Array.isArray(readOnlyAllowlist)
    ? readOnlyAllowlist.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim())
    : undefined

  const brokerMcpServers = []
  const brokerProcessEnv = {}
  const grantIds = []
  const grantsByServer = new Map()
  const blockedServers = new Set()

  for (const candidate of candidates) {
    const cred = activeByEndpoint.get(candidate.canonicalEndpoint)
    if (!cred) continue
    const brokerServerId = VALID_BROKER_SERVER_ID_RE.test(candidate.canonicalName) && !candidate.canonicalName.includes('..')
      ? candidate.canonicalName
      : undefined

    // `[P1-1]` & `[P1-2]` & `[P1-3]`: Child sessions MUST derive exclusively from an explicit
    // `parentGrantsByServer` Map (`parentGrantId`). Whenever `isChild` is true and
    // `!(parentGrantsByServer instanceof Map)` (e.g. Host restart cleared memory, parent session
    // disposed/invalidated, or parent has not minted) OR the direct parent holds no grant for
    // this server, fail closed immediately without ever touching the raw root endpoint credential.
    const parentGrant = isChild && parentGrantsByServer instanceof Map
      ? parentGrantsByServer.get(candidate.canonicalName)
      : undefined
    if (isChild && (!parentGrant || !parentGrant.grantId)) {
      blockedServers.add(candidate.canonicalName)
      continue
    }

    // `[P2-3]`: Intersect capability-level `inheritToChildren` (plugin/connector/credential)
    // with session-level `effectiveContext.inheritToChildren` (defaulting to `false` fail-closed).
    const candidateAllowsInherit = Boolean(candidate.inheritToChildren) && cred.inheritToChildren !== false
    const canInheritToChildren = isChild
      ? candidateAllowsInherit
        && parentGrant?.inheritToChildren !== false
        && effectiveContext?.inheritToChildren === true
      : candidateAllowsInherit

    const requestBody = {
      action: 'mint-grant',
      ...(isChild
        ? { parentGrantId: parentGrant.grantId }
        : {
            endpoint: cred.canonicalEndpoint ?? candidate.url,
            ...(cred.accountLabel ? { accountLabel: cred.accountLabel } : {}),
            ...(brokerServerId ? { serverName: brokerServerId } : {}),
          }),
      inheritToChildren: canInheritToChildren,
      ...(brokerServerId ? { allowedServers: [brokerServerId] } : {}),
      readOnly: isReadOnly,
      ...(allowlist?.length ? { readOnlyAllowlist: allowlist } : {}),
      ...(ttlSecs ? { ttlSecs } : {}),
      ...(ownerBot ? { ownerBot } : {}),
      child: isChild,
    }

    // `[P1-2]`: Strictly fail-closed — if `mint-grant` fails for ANY reason, NEVER retry against
    // the raw endpoint credential.
    let minted = null
    try {
      minted = await backend.call(MCP_BROKER_PATH, requestBody, signal)
    } catch (err) {
      logger?.warn?.('[kode] MCP broker mint-grant failed for %s: %s', candidate.canonicalName, err.message)
    }

    if (!minted) {
      if (isChild || isReadOnly) blockedServers.add(candidate.canonicalName)
      continue
    }

    const primaryEntry = proxyDefinitionToBrokerServer(minted, {
      name: candidate.canonicalName,
      sourceId: candidate.sourceId,
    })
    if (!primaryEntry) {
      if (minted.grantId) void revokeBrokerMcpGrants(backend, [minted.grantId]).catch(() => {})
      if (isChild || isReadOnly) blockedServers.add(candidate.canonicalName)
      continue
    }
    grantIds.push(minted.grantId)
    grantsByServer.set(candidate.canonicalName, {
      grantId: minted.grantId,
      endpoint: cred.canonicalEndpoint ?? candidate.canonicalEndpoint,
      accountLabel: cred.accountLabel ?? 'default',
      serverName: candidate.canonicalName,
      ownerBot,
      child: isChild,
      readOnly: isReadOnly,
      inheritToChildren: canInheritToChildren,
    })
    brokerMcpServers.push(primaryEntry)
    const tok = primaryEntry.env?.[MCP_BROKER_ENV.grantToken]
    if (tok) {
      brokerProcessEnv[scopedBrokerGrantTokenEnvVar(candidate.canonicalName)] = tok
      if (minted.grantId) brokerProcessEnv[scopedBrokerGrantIdTokenEnvVar(minted.grantId)] = tok
    }
    if (primaryEntry.env?.[MCP_BROKER_ENV.brokerSocket]) {
      brokerProcessEnv[MCP_BROKER_ENV.brokerSocket] = primaryEntry.env[MCP_BROKER_ENV.brokerSocket]
    }
    if (primaryEntry.env?.[MCP_BROKER_ENV.brokerUrl]) {
      try {
        const parsedUrl = new URL(primaryEntry.env[MCP_BROKER_ENV.brokerUrl])
        brokerProcessEnv[MCP_BROKER_ENV.brokerUrl] = `${parsedUrl.protocol}//${parsedUrl.host}`
      } catch {}
    }

    for (const alias of candidate.preserveAliases ?? []) {
      if (alias && alias !== primaryEntry.name && !isReservedMcpServerName(alias)) {
        const aliasEntry = proxyDefinitionToBrokerServer(minted, {
          name: alias,
          preserveName: true,
          sourceId: candidate.sourceId,
        })
        if (aliasEntry) brokerMcpServers.push(aliasEntry)
      }
    }
  }

  let revoked = false
  const revoke = async revokeSignal => {
    if (revoked || !grantIds.length) return []
    revoked = true
    return revokeBrokerMcpGrants(backend, grantIds, revokeSignal)
  }

  return {
    brokerMcpServers,
    brokerProcessEnv,
    grantIds,
    grantsByServer,
    blockedServers,
    revoke,
  }
}

export function codexPluginServers(profile) {
  return Object.fromEntries([...(profile.botCapabilities?.servers ?? [])]
    .filter(([name]) => !isReservedMcpServerName(name))
    .map(([name, server]) => {
      const { url, headers, command, args, env, cwd } = server
      return [name, server.type === 'sse' ? { command: process.execPath, args: [relay], env: remoteEnvironment(server) }
        : url ? { url, http_headers: headers ?? {} } : { command, args, env, cwd }]
    }))
}

export function botSkillCommands(profile) {
  return [...(profile.botCapabilities?.skills ?? [])].map(([name, { description }]) =>
    ({ name, description, kind: 'skill', partner: true, input: { hint: '技能参数或任务' } }))
}
