/** Launch parameters supplied by Kode's backend-owned extension catalog. */
import { isAbsolute, join, normalize } from 'node:path'
import { defaultIsolatedHomeFor } from './agent-session-isolation.js'

const nativeEnv = { claude: 'CLAUDE_CONFIG_DIR', codebuddy: 'CODEBUDDY_CONFIG_DIR', cursor: 'CURSOR_CONFIG_DIR' }
export const usesNativePluginArgs = profile => Object.hasOwn(nativeEnv, profile.type)

export function policyFor(source, key) {
  const override = key != null && Object.hasOwn(source.packageScopes ?? {}, key) ? source.packageScopes[key] : null
  return override?.installScope ?? override ?? source.installScope ?? { mode: 'all' }
}

export function permitted(source, row, context) {
  const key = row.packageKey ?? row.key
  const scope = policyFor(source, key)
  if (source.disabledPackages?.includes(key) || row.enabled === false) return false
  return scope.mode === 'all' || Boolean(scope.mode === 'selected' && context?.botId &&
    scope.botIds?.includes(context.botId) && (!context.child || scope.inheritToChildren === true))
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
  const paths = [...new Set(sources.filter(source => (source.syncedTargets ?? source.targets)?.includes(target))
    .flatMap(source => [...(source.plugins?.[profile.type] ?? []), ...(context?.botId ? source.stagedPlugins?.[profile.type] ?? [] : [])]
      .filter(plugin => permitted(source, plugin, context))).map(plugin => plugin.path))]
  if (!paths.length) return profile
  return { ...profile, args: [...(profile.args ?? []), ...paths.flatMap(path => ['--plugin-dir', path])] }
}
