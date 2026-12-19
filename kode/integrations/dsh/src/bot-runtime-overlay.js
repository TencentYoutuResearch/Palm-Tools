import { permitted, policyFor } from './native-extensions.js'

export function botPluginView(hub, bot, profile) {
  const target = hub?.profileTargets?.[profile?.id] ?? profile?.type
  const plugins = []
  for (const source of hub?.sources ?? []) {
    if (!source.release) continue
    const nativeTarget = (source.syncedTargets ?? source.targets)?.includes(target)
    const packages = source.packages?.length ? source.packages : [{ name: source.id, skills: source.skills }]
    for (const pkg of packages) {
      const key = pkg.key ?? pkg.path
      const installScope = policyFor(source, key)
      if (!permitted(source, { ...pkg, key }, { botId: bot.id })) continue
      if (installScope.mode === 'selected') {
        if (!pkg.skills?.length && !pkg.mcp?.length) continue
        plugins.push({ ...pkg, hooks: [], commands: [], agents: [], rules: [], sourceId: source.id, packageKey: key, installScope, target })
      } else if (nativeTarget) {
        plugins.push({ ...pkg, sourceId: source.id, packageKey: key, installScope, target })
      }
    }
  }
  const counts = Object.fromEntries(['skills', 'mcp', 'hooks', 'commands', 'agents', 'rules'].map(key =>
    [key, plugins.reduce((n, row) => n + (row[key]?.length ?? 0), 0)]))
  counts.plugins = plugins.length
  counts.skills += bot.skills?.length ?? 0
  return { effectivePlugins: plugins, capabilityCounts: counts }
}
