import { lstatSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, join, resolve } from 'node:path'
import { isolationSpecFor } from './agent-session-isolation.js'
import { permitted, policyFor } from './native-extensions.js'
import {
  REDACTED_VALUE,
  detectSensitiveHeaders,
  isReservedMcpServerName,
  redactMcpHeaders,
  redactMcpServer,
  redactMcpUrl,
} from './bot-capabilities.js'

const component = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(value)
const threadKey = value => typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(value) && !value.includes('..')
const lstat = path => lstatSync(path, { throwIfNoEntry: false })
const isRealDir = path => {
  const stat = lstat(path)
  return Boolean(stat && !stat.isSymbolicLink() && stat.isDirectory())
}
const isRealFile = path => {
  const stat = lstat(path)
  return Boolean(stat && !stat.isSymbolicLink() && stat.isFile())
}

const SECRET_FIELD_RE = /^(?:env|headers|http_headers|secret|secrets|token|tokens|password|passwd|pwd|api[-_]?key|apikey|auth|authorization|proxy[-_]?authorization|credential|credentials|cookie|cookies|set-cookie|private[-_]?key|access[-_]?token|refresh[-_]?token|oauth|oauth[-_]?token|bearer|session[-_]?id|client[-_]?secret)$/i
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
  /(\b(?:api[-_]?key|apikey|token|access[-_]?token|secret|password|passwd|pwd)\s*[:=]\s*)(?!\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*)(?!\[REDACTED\])([^\s"'`,;)\]}<>]+)/gi,
  /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi,
]

function redactInlineSecrets(value) {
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

function sanitizeMetadataValue(value, depth = 0) {
  if (depth > 4) return undefined
  if (value == null) return value
  if (typeof value === 'string') return redactInlineSecrets(value)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    return value
      .map(item => sanitizeMetadataValue(item, depth + 1))
      .filter(item => item !== undefined)
  }
  if (typeof value === 'object') {
    const clean = {}
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_FIELD_RE.test(key)) continue
      const sanitized = sanitizeMetadataValue(entry, depth + 1)
      if (sanitized !== undefined) clean[key] = sanitized
    }
    return clean
  }
  return undefined
}

function sanitizeMetadataList(entries) {
  if (!Array.isArray(entries)) return []
  return entries
    .filter(item => item != null)
    .map(item => sanitizeMetadataValue(item))
    .filter(item => item !== undefined)
}

function sanitizePackageMcpEntries(entries) {
  if (!Array.isArray(entries)) return []
  const result = []
  for (const row of entries) {
    if (!row || typeof row !== 'object') continue
    if (isReservedMcpServerName(row.name)) continue
    const clean = {}
    for (const [key, value] of Object.entries(row)) {
      if (key === 'headers' || key === 'http_headers') {
        clean.headers = redactMcpHeaders(value)
        const sensitiveHeaders = detectSensitiveHeaders(value)
        if (sensitiveHeaders.length) clean.sensitiveHeaders = sensitiveHeaders
        continue
      }
      if (key === 'env') {
        clean.env = redactMcpHeaders(value)
        const sensitiveEnv = detectSensitiveHeaders(value)
        if (sensitiveEnv.length) clean.sensitiveEnv = sensitiveEnv
        continue
      }
      if (key === 'url' || key === 'serverUrl' || key === 'httpUrl') {
        clean[key] = redactMcpUrl(value)
        continue
      }
      if (SECRET_FIELD_RE.test(key)) continue
      const sanitized = sanitizeMetadataValue(value)
      if (sanitized !== undefined) clean[key] = sanitized
    }
    result.push(clean)
  }
  return result
}

function executableStem(profile) {
  const leaf = typeof profile.executable === 'string' ? profile.executable.replace(/[/\\]+$/, '').split(/[/\\]/).pop() : ''
  return leaf ? basename(leaf, extname(leaf)).toLowerCase() : ''
}

function hasJsonlInProjects(root, threadId) {
  const projects = join(root, 'projects')
  if (!isRealDir(projects)) return false
  let entries
  try { entries = readdirSync(projects, { withFileTypes: true }) } catch { return false }
  const filename = `${threadId}.jsonl`
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue
    if (isRealFile(join(projects, entry.name, filename))) return true
  }
  return false
}

function hasCodexRollout(root, threadId) {
  const suffix = `-${threadId}.jsonl`
  const exact = `${threadId}.jsonl`
  const scan = (dir, depth) => {
    if (!isRealDir(dir)) return false
    let entries
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return false }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      if (entry.isFile() && (entry.name.endsWith(suffix) || entry.name === exact)) return true
      if (depth > 0 && entry.isDirectory() && scan(join(dir, entry.name), depth - 1)) return true
    }
    return false
  }
  return scan(join(root, 'sessions'), 4) || scan(join(root, 'archived_sessions'), 1)
}

function hasLegacyThread(kind, root, threadId) {
  if (kind === 'antigravity') {
    return isRealFile(join(root, '.gemini', 'antigravity-cli', 'conversations', `${threadId}.db`))
  }
  if (kind === 'codex') return hasCodexRollout(root, threadId)
  if (kind === 'claude') return hasJsonlInProjects(root, threadId)
  if (kind === 'cursor') {
    return Boolean(lstat(join(root, 'acp-sessions', threadId)) || lstat(join(root, 'chats', threadId)))
  }
  if (kind === 'codebuddy') return hasJsonlInProjects(root, threadId)
  return false
}

function hasCurrentThread(kind, profile, home, threadId) {
  const stem = executableStem(profile)
  if (kind === 'antigravity') {
    const gemini = resolve(profile.geminiDir || join(home, '.gemini'))
    const appData = profile.isolatedAppDataDir || 'antigravity-cli'
    return isRealFile(join(gemini, appData, 'conversations', `${threadId}.db`))
  }
  if (kind === 'codex') {
    const root = resolve(profile.env?.CODEX_HOME || join(home, stem === 'tcodex' ? '.tcodex' : '.codex'))
    return hasCodexRollout(root, threadId)
  }
  if (kind === 'claude') {
    const root = resolve(profile.env?.CLAUDE_CONFIG_DIR || join(home, stem === 'tclaude' ? '.tclaude' : '.claude'))
    return hasJsonlInProjects(root, threadId)
  }
  if (kind === 'cursor') {
    const root = resolve(profile.env?.CURSOR_CONFIG_DIR || join(home, '.cursor'))
    return Boolean(lstat(join(root, 'acp-sessions', threadId)) || lstat(join(root, 'chats', threadId)))
  }
  if (kind === 'codebuddy') {
    const root = resolve(profile.env?.CODEBUDDY_CONFIG_DIR || join(home, '.codebuddy'))
    return hasJsonlInProjects(root, threadId)
  }
  return true
}

function legacyTargetsFor(kind, profile) {
  const stem = executableStem(profile)
  if (kind === 'codex') return stem === 'tcodex' ? ['tcodex', 'codex'] : ['codex', 'tcodex']
  if (kind === 'claude') return stem === 'tclaude' ? ['tclaude', 'claude'] : ['claude', 'tclaude']
  return [kind]
}

// Read-only fallback for bot conversations created before protocol-boundary
// isolation (commit 35e0385b) whose native threads still live under
// ~/.kode/bots-runtime/<botId>/<main|child>/<target>. Never creates files.
export function withLegacyBotRuntime(profile, context, threadId, home = homedir()) {
  if (!context?.botId || !component(context.botId) || !threadKey(threadId)) return profile
  const spec = isolationSpecFor(profile)
  if (!spec) return profile
  const kodeDir = join(home, '.kode')
  const baseDir = join(kodeDir, 'bots-runtime')
  const botDir = join(baseDir, context.botId)
  if (!isRealDir(kodeDir) || !isRealDir(baseDir) || !isRealDir(botDir)) return profile
  if (hasCurrentThread(spec.kind, profile, home, threadId)) return profile
  const slots = context.child ? ['child', 'main'] : ['main', 'child']
  const targets = legacyTargetsFor(spec.kind, profile)
  for (const slot of slots) {
    const slotDir = join(botDir, slot)
    if (!isRealDir(slotDir)) continue
    for (const target of targets) {
      const overlay = join(slotDir, target)
      if (!isRealDir(overlay) || !hasLegacyThread(spec.kind, overlay, threadId)) continue
      if (spec.kind === 'antigravity') {
        const result = { ...profile, geminiDir: join(overlay, '.gemini') }
        delete result.isolatedAppDataDir
        return result
      }
      return { ...profile, env: { ...profile.env, [spec.envVar]: overlay } }
    }
  }
  return profile
}

export function botPluginView(hub, bot, profile) {
  const target = hub?.profileTargets?.[profile?.id] ?? profile?.type
  const botId = typeof bot?.id === 'string' && bot.id.trim() ? bot.id.trim() : undefined
  const permitContext = botId ? { botId, ...(bot?.child ? { child: true } : {}) } : undefined
  const plugins = []
  for (const source of hub?.sources ?? []) {
    if (!source.release) continue
    const nativeTarget = (source.syncedTargets ?? source.targets)?.includes(target)
    const packages = source.packages?.length ? source.packages : [{ name: source.id, skills: source.skills }]
    for (const pkg of packages) {
      const key = pkg.key ?? pkg.path
      const installScope = policyFor(source, key)
      if (!permitted(source, { ...pkg, key }, permitContext)) continue
      const safePkg = Object.fromEntries(Object.entries(pkg).filter(([field]) => !SECRET_FIELD_RE.test(field)))
      const skills = sanitizeMetadataList(pkg.skills)
      const mcp = sanitizePackageMcpEntries(pkg.mcp)
      const commands = sanitizeMetadataList(pkg.commands)
      const agents = sanitizeMetadataList(pkg.agents)
      const rules = sanitizeMetadataList(pkg.rules)
      const hooks = sanitizeMetadataList(pkg.hooks)
      if (installScope.mode === 'selected') {
        if (!skills.length && !mcp.length && !commands.length && !agents.length && !rules.length && !hooks.length) continue
        plugins.push({ ...safePkg, skills, mcp, commands, agents, rules, hooks, sourceId: source.id, packageKey: key, installScope, target })
      } else if (nativeTarget) {
        plugins.push({ ...safePkg, skills, mcp, commands, agents, rules, hooks, sourceId: source.id, packageKey: key, installScope, target })
      }
    }
  }
  const counts = Object.fromEntries(['skills', 'mcp', 'hooks', 'commands', 'agents', 'rules'].map(key =>
    [key, plugins.reduce((n, row) => n + (row[key]?.length ?? 0), 0)]))
  counts.plugins = plugins.length
  counts.skills += bot?.skills?.length ?? 0
  return { effectivePlugins: plugins, capabilityCounts: counts }
}

function iterableServers(input) {
  if (!input) return []
  if (input instanceof Map) {
    return [...input.entries()].map(([name, row]) => (row && typeof row === 'object' ? { ...row, name: row.name ?? name } : null)).filter(Boolean)
  }
  if (Array.isArray(input)) return input.filter(row => row && typeof row === 'object')
  if (typeof input === 'object') {
    return Object.entries(input)
      .filter(([, row]) => row && typeof row === 'object')
      .map(([name, row]) => ({ ...row, name: row.name ?? name }))
  }
  return []
}

function normalizeManifestConnector(entry, botId) {
  if (!entry || typeof entry !== 'object' || entry.enabled === false) return null
  const isRecord = Boolean(entry.config && typeof entry.config === 'object')
  if (isRecord && entry.type && entry.type !== 'mcp') return null
  const owner = typeof (entry.bot_id ?? entry.botId) === 'string' ? (entry.bot_id ?? entry.botId).trim() : ''
  if (owner && botId && owner !== botId) return null
  if (owner && !botId) return null
  const cfg = isRecord ? entry.config : entry
  const name = isRecord
    ? (cfg.server_name ?? cfg.serverName ?? (cfg.app_id && cfg.app_id !== 'custom' ? cfg.app_id : null) ?? entry.serverName ?? entry.name)
    : (entry.serverName ?? entry.name)
  if (typeof name !== 'string' || !name.trim() || isReservedMcpServerName(name)) return null
  const url = cfg.url ?? cfg.serverUrl ?? cfg.httpUrl ?? entry.url ?? entry.serverUrl ?? entry.httpUrl
  if (typeof url === 'string' && url.trim()) {
    const rawType = cfg.transport ?? (cfg.type !== 'mcp' ? cfg.type : undefined) ?? entry.transport ?? (entry.type !== 'mcp' ? entry.type : undefined)
    const headers = cfg.headers ?? cfg.http_headers ?? entry.headers ?? entry.http_headers ?? {}
    return { ...redactMcpServer({ name: name.trim(), type: rawType === 'sse' ? 'sse' : 'http', url: url.trim(), headers }), source: 'connector' }
  }
  if (typeof (cfg.command ?? entry.command) === 'string' && (cfg.command ?? entry.command).trim()) {
    return {
      ...redactMcpServer({
        name: name.trim(),
        command: (cfg.command ?? entry.command).trim(),
        args: Array.isArray(cfg.args ?? entry.args) ? (cfg.args ?? entry.args).map(String) : [],
        env: cfg.env ?? entry.env ?? {},
        cwd: cfg.cwd ?? entry.cwd,
      }),
      source: 'connector',
    }
  }
  return null
}

/**
 * Pure formatter for a redacted readable MCP/Plugin capability manifest.
 */
export function formatBotCapabilityManifest(manifest) {
  const lines = []
  const plugins = manifest?.plugins ?? []
  const servers = manifest?.mcpServers ?? []
  lines.push(`Plugins (${plugins.length}):`)
  if (!plugins.length) {
    lines.push('- (none)')
  } else {
    for (const plugin of plugins) {
      const parts = ['skills', 'commands', 'agents', 'rules', 'hooks', 'mcp']
        .filter(key => plugin[key]?.length)
        .map(key => `${key}(${plugin[key].length})`)
      const label = [plugin.sourceId, plugin.name ?? plugin.packageKey].filter(Boolean).join(' / ')
      lines.push(`- ${label} [${plugin.scope ?? 'all'}]${parts.length ? `: ${parts.join(', ')}` : ''}`)
    }
  }
  lines.push(`MCP Servers (${servers.length}):`)
  if (!servers.length) {
    lines.push('- (none)')
  } else {
    for (const server of servers) {
      const headerEntries = Object.entries(server.headers ?? {})
      const headerText = headerEntries.length
        ? ` (headers: ${headerEntries.map(([k, v]) => `${k}=${v}`).join(', ')})`
        : ''
      const location = server.url ?? server.command ?? ''
      const sourceTag = server.source ? ` [${server.source}]` : ''
      lines.push(`- ${server.name} [${server.type ?? 'http'}]${sourceTag}${location ? ` ${location}` : ''}${headerText}`)
    }
  }
  return lines.join('\n')
}

/**
 * Pure function producing a redacted, human-readable MCP/Plugin manifest for a bot.
 * Never touches the filesystem and never mutates input objects.
 */
export function botCapabilityManifest(hub, bot, profile, options = {}) {
  const target = hub?.profileTargets?.[profile?.id] ?? profile?.type ?? null
  const botId = typeof bot?.id === 'string' && bot.id.trim() ? bot.id.trim() : null
  const { effectivePlugins, capabilityCounts } = botPluginView(hub, bot, profile)

  const plugins = effectivePlugins.map(pkg => ({
    sourceId: pkg.sourceId,
    packageKey: pkg.packageKey,
    name: pkg.name ?? pkg.packageKey ?? pkg.sourceId,
    scope: pkg.installScope?.mode ?? 'all',
    skills: pkg.skills ?? [],
    commands: pkg.commands ?? [],
    agents: pkg.agents ?? [],
    rules: pkg.rules ?? [],
    hooks: pkg.hooks ?? [],
    mcp: pkg.mcp ?? [],
  }))

  const mcpServers = []
  const seenServers = new Set()
  const addServer = entry => {
    if (!entry || typeof entry.name !== 'string' || !entry.name.trim()) return
    if (isReservedMcpServerName(entry.name) || seenServers.has(entry.name)) return
    seenServers.add(entry.name)
    mcpServers.push(entry)
  }

  for (const row of iterableServers(options?.servers)) {
    if (isReservedMcpServerName(row.name)) continue
    addServer({
      ...redactMcpServer(row),
      ...(row.source ? { source: row.source } : { source: 'plugin' }),
      ...(row.sourceId ? { sourceId: row.sourceId } : {}),
      ...(row.packageKey ? { packageKey: row.packageKey } : {}),
    })
  }

  for (const pkg of effectivePlugins) {
    for (const row of pkg.mcp ?? []) {
      if (!row?.name || isReservedMcpServerName(row.name)) continue
      const normalized = row.url
        ? redactMcpServer({ name: row.name, type: row.type === 'sse' ? 'sse' : 'http', url: row.url, headers: row.headers ?? {} })
        : {
            name: row.name,
            type: row.type ?? 'stdio',
            ...(row.command ? { command: row.command } : {}),
            ...(row.headers ? { headers: redactMcpHeaders(row.headers) } : {}),
            ...(row.sensitiveHeaders?.length ? { sensitiveHeaders: [...row.sensitiveHeaders] } : {}),
          }
      addServer({ ...normalized, source: 'plugin', sourceId: pkg.sourceId, packageKey: pkg.packageKey })
    }
  }

  for (const row of iterableServers(options?.connectorMcpServers)) {
    const normalized = normalizeManifestConnector(row, botId)
    if (normalized) addServer(normalized)
  }

  const counts = {
    ...capabilityCounts,
    mcp: mcpServers.length,
  }

  const manifest = {
    botId,
    target,
    plugins,
    mcpServers,
    counts,
  }
  return {
    ...manifest,
    summary: formatBotCapabilityManifest(manifest),
  }
}
