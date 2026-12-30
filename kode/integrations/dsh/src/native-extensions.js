import { isGrokExecutable } from './spawn-command.js'
/** Launch parameters supplied by Kode's backend-owned extension catalog. */
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { defaultIsolatedHomeFor } from './agent-session-isolation.js'

const nativeEnv = { claude: 'CLAUDE_CONFIG_DIR', codebuddy: 'CODEBUDDY_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR' }
export const usesNativePluginArgs = profile => Object.hasOwn(nativeEnv, profile.type)

export const RESERVED_MCP_SERVER_NAMES = Object.freeze([
  'kode',
  'kode-messaging',
  'memory',
  'kode-shared-services',
  'kode-memory-mcp',
  'kode-sessions-mcp',
  'kode_sessions',
])
const RESERVED_MCP_NAME_SET = new Set(RESERVED_MCP_SERVER_NAMES)
export function isReservedMcpServerName(name) {
  return typeof name === 'string' && RESERVED_MCP_NAME_SET.has(name.trim().toLowerCase())
}

const PLUGIN_MCP_CONFIG_FILES = ['mcp.json', '.mcp.json', 'mcp_config.json']
const PLUGIN_MANIFEST_FILES = [
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.cursor-plugin/plugin.json',
  '.codebuddy-plugin/plugin.json',
]

export function policyFor(source, key) {
  const override = key != null && Object.hasOwn(source.packageScopes ?? {}, key) ? source.packageScopes[key] : null
  return override?.installScope ?? override ?? source.installScope ?? { mode: 'all' }
}

function normalizeBotId(context) {
  if (typeof context === 'string') {
    const trimmed = context.trim()
    return trimmed || undefined
  }
  const trimmed = typeof context?.botId === 'string' ? context.botId.trim() : ''
  return trimmed || undefined
}

function normalizeContext(context) {
  if (!context) return undefined
  if (typeof context === 'string') {
    const botId = normalizeBotId(context)
    return botId ? { botId } : undefined
  }
  if (typeof context !== 'object') return undefined
  const botId = normalizeBotId(context)
  return { ...context, botId }
}

/**
 * Resolve `context.allowedPluginIds` strictly fail-closed:
 * - Omitted or `undefined`: `null` (no allowlist restriction active).
 * - Present (including `null`, `[]`, `[' ']`, or non-Array/non-Set): returns a
 *   `Set` of valid trimmed IDs; an empty `Set` denies all staged plugins/skills.
 */
export function resolveAllowedPluginIds(context) {
  if (!context || typeof context !== 'object') return null
  if (!Object.hasOwn(context, 'allowedPluginIds') || context.allowedPluginIds === undefined) return null
  const value = context.allowedPluginIds
  if (!Array.isArray(value) && !(value instanceof Set)) return new Set()
  const ids = new Set()
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) ids.add(item.trim())
  }
  return ids
}

export function pluginIdentifiers(source, plugin) {
  const ids = new Set()
  const add = value => {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim())
  }
  const sourceId = typeof source?.id === 'string' ? source.id.trim() : ''
  const key = typeof (plugin?.packageKey ?? plugin?.key) === 'string' ? (plugin.packageKey ?? plugin.key).trim() : ''
  const addNamed = row => {
    const name = typeof row?.name === 'string' ? row.name.trim() : ''
    const pkgName = typeof row?.packageName === 'string' ? row.packageName.trim() : ''
    add(row?.id)
    add(row?.pluginId)
    add(row?.capId)
    add(name)
    add(pkgName)
    if (sourceId) {
      if (name) {
        add(`${sourceId}:${name}`)
        add(`${sourceId}--${name}`)
      }
      if (pkgName) {
        add(`${sourceId}:${pkgName}`)
        add(`${sourceId}--${pkgName}`)
      }
    }
  }
  addNamed(plugin)
  if (key && key !== '.') add(key)
  if (sourceId) {
    if (!key || key === '.') add(sourceId)
    if (key) {
      add(`${sourceId}:${key}`)
      if (key !== '.') add(`${sourceId}/${key}`)
    }
  }
  if (key && key !== '.') {
    for (const pkg of source?.packages ?? []) {
      const pkgKey = typeof (pkg?.key ?? pkg?.path) === 'string' ? (pkg.key ?? pkg.path).trim() : ''
      if (pkgKey === key) addNamed(pkg)
    }
    for (const row of Object.values(source?.stagedPlugins ?? {}).flat()) {
      const rowKey = typeof (row?.packageKey ?? row?.key) === 'string' ? (row.packageKey ?? row.key).trim() : ''
      if (rowKey === key && row !== plugin) addNamed(row)
    }
  } else if (key === '.') {
    for (const row of Object.values(source?.stagedPlugins ?? {}).flat()) {
      const rowKey = typeof (row?.packageKey ?? row?.key) === 'string' ? (row.packageKey ?? row.key).trim() : ''
      if ((rowKey === '.' || !rowKey) && row !== plugin) addNamed(row)
    }
  }
  return ids
}

export function matchesAllowedPlugin(source, plugin, allowedSet) {
  if (!allowedSet) return true
  if (allowedSet.size === 0) return false
  for (const candidate of pluginIdentifiers(source, plugin)) {
    if (allowedSet.has(candidate)) return true
  }
  return false
}

export function permitted(source, row, context) {
  const key = row.packageKey ?? row.key
  const scope = policyFor(source, key)
  if (source.disabledPackages?.includes(key) || row.enabled === false) return false
  const botId = normalizeBotId(context)
  return scope.mode === 'all' || Boolean(scope.mode === 'selected' && botId &&
    scope.botIds?.includes(botId) && (!context?.child || scope.inheritToChildren === true))
}

export function targetFor(profile, profileTargets, targets) {
  const target = profileTargets ? profileTargets[profile.id] : profile.type
  if (!target || !/^[a-z0-9_-]+$/.test(target)) return
  if (!usesNativePluginArgs(profile)) return target
  const grok = profile.type === 'cursor' && isGrokExecutable(profile.executable, profile.env)
  const explicit = profile.env?.KODE_SKILLS_DIR
  const grokHome = profile.env?.GROK_HOME
  const config = grok ? (grokHome && isAbsolute(grokHome) ? grokHome : process.env.GROK_HOME) : profile.env?.[nativeEnv[profile.type]]
  const directory = explicit && isAbsolute(explicit) ? explicit : config && isAbsolute(config) && config !== defaultIsolatedHomeFor(profile) ? join(config, 'skills') : undefined
  if (profileTargets && (target.startsWith('directory-') || directory) &&
      (!directory || !targets?.[target] || normalize(directory) !== normalize(targets[target]))) return
  return target
}

function readPluginJsonInside(rootReal, relPath, limit = 256 * 1024) {
  if (typeof relPath !== 'string' || !relPath.trim() || isAbsolute(relPath) || relPath.split(/[/\\]/).includes('..')) {
    throw new Error('Invalid plugin MCP config path')
  }
  const candidate = resolve(rootReal, relPath)
  let real
  try {
    real = realpathSync(candidate)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
  const rel = relative(rootReal, real)
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error('Plugin MCP config escapes plugin directory')
  }
  const st = statSync(real)
  if (!st.isFile() || st.size > limit) throw new Error('Invalid plugin MCP config file')
  return JSON.parse(readFileSync(real, 'utf8'))
}

function findReservedMcpInDirectory(pluginPath, pluginRow = null) {
  const conflicts = []
  if (Array.isArray(pluginRow?.mcp)) {
    for (const entry of pluginRow.mcp) {
      if (entry && isReservedMcpServerName(entry.name)) conflicts.push(String(entry.name).trim())
    }
  }
  let rootReal
  try {
    lstatSync(pluginPath)
    rootReal = realpathSync(pluginPath)
    if (!statSync(rootReal).isDirectory()) return ['[invalid-plugin-dir]']
  } catch (error) {
    if (error?.code === 'ENOENT') return conflicts
    return ['[unreadable-plugin-dir]']
  }

  const inspectConfig = (cfg, depth = 0) => {
    if (depth > 4) throw new Error('Nested plugin MCP config depth exceeded')
    if (cfg == null) return
    if (typeof cfg === 'string') {
      inspectConfig(readPluginJsonInside(rootReal, cfg), depth + 1)
      return
    }
    if (Array.isArray(cfg)) {
      for (const item of cfg) inspectConfig(item, depth + 1)
      return
    }
    if (typeof cfg === 'object') {
      const servers = cfg.mcpServers ?? cfg.mcp_servers ?? cfg
      if (servers && typeof servers === 'object' && !Array.isArray(servers)) {
        for (const [name, row] of Object.entries(servers)) {
          if (row && typeof row === 'object' && row.enabled === false) continue
          if (isReservedMcpServerName(name)) conflicts.push(name)
        }
      }
    }
  }

  try {
    for (const file of PLUGIN_MCP_CONFIG_FILES) {
      inspectConfig(readPluginJsonInside(rootReal, file))
    }
    for (const manifestFile of PLUGIN_MANIFEST_FILES) {
      const manifest = readPluginJsonInside(rootReal, manifestFile)
      if (manifest && typeof manifest === 'object') {
        inspectConfig(manifest.mcpServers ?? manifest.mcp_servers)
      }
    }
  } catch {
    conflicts.push('[invalid-mcp-config]')
  }

  return [...new Set(conflicts)]
}

export function withNativePlugins(profile, sources, profileTargets, targets, context, options = {}) {
  if (!usesNativePluginArgs(profile)) return profile
  const target = targetFor(profile, profileTargets, targets)
  if (!target) return profile
  const ctx = normalizeContext(context)
  const allowedSet = resolveAllowedPluginIds(ctx)
  const logger = options?.logger ?? ctx?.logger ?? console
  const nativeWarnings = []

  const recordConflictWarnings = (pluginPath, conflictNames, meta = {}) => {
    for (const server of conflictNames) {
      const warning = {
        code: 'reserved_name_conflict',
        server,
        source: 'native_plugin_dir',
        pluginDir: pluginPath,
        ...(meta.sourceId ? { sourceId: meta.sourceId } : {}),
        ...(meta.packageKey ? { packageKey: meta.packageKey } : {}),
        message: `Skipped native --plugin-dir "${pluginPath}" because MCP server "${server}" conflicts with a reserved Kode server name or has an unsafe MCP config.`,
      }
      nativeWarnings.push(warning)
      if (Array.isArray(options?.warnings)) options.warnings.push(warning)
      options?.onWarning?.(warning)
      logger?.warn?.(warning.message)
    }
  }

  const existingArgs = profile.args ?? []
  const keptExistingArgs = []
  const seen = new Set()
  let removedExisting = false
  for (let i = 0; i < existingArgs.length; i++) {
    if (existingArgs[i] === '--plugin-dir' && typeof existingArgs[i + 1] === 'string') {
      const dir = existingArgs[i + 1]
      const conflicts = findReservedMcpInDirectory(dir)
      if (conflicts.length) {
        removedExisting = true
        recordConflictWarnings(dir, conflicts)
      } else {
        seen.add(dir)
        keptExistingArgs.push('--plugin-dir', dir)
      }
      i++
      continue
    }
    keptExistingArgs.push(existingArgs[i])
  }

  const paths = []
  const checkedConflicts = new Map()
  const addPath = (path, plugin, source) => {
    if (typeof path !== 'string' || !path.trim() || seen.has(path)) return
    let conflicts = checkedConflicts.get(path)
    if (!conflicts) {
      conflicts = findReservedMcpInDirectory(path, plugin)
      checkedConflicts.set(path, conflicts)
    }
    if (conflicts.length) {
      recordConflictWarnings(path, conflicts, {
        sourceId: source?.id,
        packageKey: plugin?.packageKey ?? plugin?.key ?? path,
      })
      return
    }
    seen.add(path)
    paths.push(path)
  }

  for (const source of Array.isArray(sources) ? sources : []) {
    if (!(source?.syncedTargets ?? source?.targets)?.includes(target)) continue
    for (const plugin of source.plugins?.[profile.type] ?? []) {
      if (permitted(source, plugin, ctx)) addPath(plugin?.path, plugin, source)
    }
    if (ctx?.botId) {
      for (const plugin of source.stagedPlugins?.[profile.type] ?? []) {
        if (permitted(source, plugin, ctx) && matchesAllowedPlugin(source, plugin, allowedSet)) {
          addPath(plugin?.path, plugin, source)
        }
      }
    }
  }
  if (!paths.length && !removedExisting && !nativeWarnings.length) return profile
  return {
    ...profile,
    args: [...keptExistingArgs, ...paths.flatMap(path => ['--plugin-dir', path])],
    ...(nativeWarnings.length
      ? { nativePluginWarnings: [...(profile.nativePluginWarnings ?? []), ...nativeWarnings] }
      : {}),
  }
}
