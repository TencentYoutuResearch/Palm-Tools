/** Launch parameters supplied by Kode's backend-owned extension catalog. */
import { isAbsolute, join, normalize } from 'node:path'
import { defaultIsolatedHomeFor } from './agent-session-isolation.js'

const nativeEnv = { claude: 'CLAUDE_CONFIG_DIR', codebuddy: 'CODEBUDDY_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR' }
export const usesNativePluginArgs = profile => Object.hasOwn(nativeEnv, profile.type)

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

function normalizeAllowedPluginIds(value) {
  if (value == null) return null
  if (!Array.isArray(value) && !(value instanceof Set)) return new Set()
  const ids = new Set()
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) ids.add(item.trim())
  }
  return ids
}

function pluginIdentifiers(source, plugin) {
  const ids = new Set()
  const add = value => {
    if (typeof value === 'string' && value.trim()) ids.add(value.trim())
  }
  const sourceId = typeof source?.id === 'string' ? source.id.trim() : ''
  const key = typeof (plugin?.packageKey ?? plugin?.key) === 'string' ? (plugin.packageKey ?? plugin.key).trim() : ''
  const name = typeof plugin?.name === 'string' ? plugin.name.trim() : ''
  add(plugin?.id)
  add(plugin?.pluginId)
  add(plugin?.capId)
  add(name)
  if (key && key !== '.') add(key)
  if (sourceId) {
    if (!key || key === '.') add(sourceId)
    if (key) {
      add(`${sourceId}:${key}`)
      if (key !== '.') add(`${sourceId}/${key}`)
    }
    if (name) {
      add(`${sourceId}:${name}`)
      add(`${sourceId}--${name}`)
    }
  }
  return ids
}

function matchesAllowedPlugin(source, plugin, allowedSet) {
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
  const explicit = profile.env?.KODE_SKILLS_DIR, config = profile.env?.[nativeEnv[profile.type]]
  const directory = explicit && isAbsolute(explicit) ? explicit : config && isAbsolute(config) && config !== defaultIsolatedHomeFor(profile) ? join(config, 'skills') : undefined
  if (profileTargets && (target.startsWith('directory-') || directory) &&
      (!directory || !targets?.[target] || normalize(directory) !== normalize(targets[target]))) return
  return target
}

export function withNativePlugins(profile, sources, profileTargets, targets, context) {
  if (!usesNativePluginArgs(profile)) return profile
  const target = targetFor(profile, profileTargets, targets)
  if (!target) return profile
  const ctx = normalizeContext(context)
  const allowedSet = normalizeAllowedPluginIds(ctx?.allowedPluginIds)
  const paths = []
  const existingArgs = profile.args ?? []
  const seen = new Set()
  for (let i = 0; i < existingArgs.length; i++) {
    if (existingArgs[i] === '--plugin-dir' && typeof existingArgs[i + 1] === 'string') {
      seen.add(existingArgs[i + 1])
    }
  }
  const addPath = path => {
    if (typeof path !== 'string' || !path.trim() || seen.has(path)) return
    seen.add(path)
    paths.push(path)
  }
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!(source?.syncedTargets ?? source?.targets)?.includes(target)) continue
    for (const plugin of source.plugins?.[profile.type] ?? []) {
      if (permitted(source, plugin, ctx)) addPath(plugin?.path)
    }
    if (ctx?.botId) {
      for (const plugin of source.stagedPlugins?.[profile.type] ?? []) {
        if (permitted(source, plugin, ctx) && matchesAllowedPlugin(source, plugin, allowedSet)) {
          addPath(plugin?.path)
        }
      }
    }
  }
  if (!paths.length) return profile
  return { ...profile, args: [...(profile.args ?? []), ...paths.flatMap(path => ['--plugin-dir', path])] }
}
