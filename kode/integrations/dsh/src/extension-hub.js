/** Thin adapter to Kode's authoritative backend. */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { permitted, policyFor, usesNativePluginArgs, withNativePlugins } from './native-extensions.js'
import { materializeBotOverlay } from './bot-runtime-overlay.js'
export const HUB_PATH = '/api/v1/messaging/workbench/agent-hub'
const BOTS = '/api/v1/messaging/workbench/bots'
const TREE = '/api/v1/messaging/workbench/documents/session-tree'

function contextOf(roster, botId, child) {
  const bot = roster.bots?.find(row => row.id === botId)
  if (bot) return { botId, child, skills: bot.skills, home: roster.homes?.[botId], updatedAt: bot.updated_at }
}

// Never infer authorization from a project's cwd, even when it is a bot's
// default workspace. Only the roster, Host creation records and lineage count.
export function sessionOverlayContext(roster, links, agent, alias) {
  const records = agent.session?.snapshotEvents?.() ?? []
  const creation = records.find(row => row.type === 'plugin:kode/bot-runtime')?.data
  const header = agent.session?.header
  const seen = new Set()
  let ids = [agent.id, alias].filter(Boolean)
  let child = Boolean(header?.parentSession || header?.origin === 'subagent' || creation?.child)
  while (ids.length && !seen.has(ids[0])) {
    seen.add(ids[0])
    const link = ids.map(id => links[id]).find(Boolean)
    const parent = link?.parent ?? (seen.size === 1 ? header?.parentSession ?? creation?.parent : undefined)
    child ||= Boolean(parent)
    const main = roster.bots?.find(bot => ids.some(id => bot.main_session?.session_id === id || roster.main_aliases?.[bot.id]?.includes(id)))
    if (main) return contextOf(roster, main.id, child)
    const adopted = ids.map(id => roster.adopted?.[id] ?? roster.adopted_aliases?.[id]).find(Boolean)
    if (adopted) return contextOf(roster, adopted, true)
    if (seen.size === 1 && creation?.botId) return contextOf(roster, creation.botId, child)
    ids = parent ? [parent] : []
  }
}

export class ExtensionHub {
  constructor(backend) { this.backend = backend }
  read(signal) { return this.backend.call(HUB_PATH, undefined, signal) }
  change(input) { return this.backend.call(HUB_PATH, input) }
  logo(source, index) {
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(source ?? '') || !/^\d+$/.test(index ?? '')) throw new Error('Invalid plugin logo request')
    return this.backend.asset(`${HUB_PATH}?logo=${encodeURIComponent(source)}&package=${index}`)
  }
  async context(agent, alias) {
    if (!agent?.id) return
    const [roster, tree] = await Promise.all([this.backend.call(BOTS), this.backend.call(TREE)])
    return sessionOverlayContext(roster, tree?.value?.links ?? {}, agent, alias)
  }
  async nativeProfile(profile, context, snapshot) {
    if (!context && !usesNativePluginArgs(profile)) return profile
    const hub = snapshot ?? await this.read()
    const native = withNativePlugins(profile, hub.sources, hub.profileTargets, hub.targets, context)
    return materializeBotOverlay(native, hub, context)
  }
  async *reviewCodexHomes({ home = homedir(), signal, onUnavailable } = {}) {
    const hub = await this.read(signal)
    const sources = (hub.sources ?? []).filter(source => (source.syncedTargets ?? source.targets)?.includes('codex'))
    const botIds = new Set()
    for (const source of sources) {
      for (const plugin of source.stagedPlugins?.codex ?? []) {
        const pkg = source.packages?.find(row => (row.key ?? row.path) === plugin.packageKey)
        if (pkg?.enabled === false || !(pkg?.mcp?.some(server => server.name === 'gongfeng' || server.name === 'tapd_taihu') || plugin.name === 'palm-device-toolkit')) continue
        for (const botId of policyFor(source, plugin.packageKey).botIds ?? []) {
          if (/^[a-zA-Z0-9_][a-zA-Z0-9_.+-]*$/.test(botId) && permitted(source, plugin, { botId })) botIds.add(botId)
        }
      }
    }
    // Require an existing local main home and a current roster entry. A stale
    // directory, removed bot or child home is not evidence of permission.
    const local = [...botIds].filter(id => existsSync(join(home, '.kode/bots-runtime', id, 'main/codex/config.toml')))
    if (!local.length) return
    const roster = await this.backend.call(BOTS, undefined, signal)
    const profile = {
      id: 'builtin-codex', type: 'codex', env: { CODEX_HOME: join(home, '.codex') },
    }
    const snapshot = { ...hub, profileTargets: { ...hub.profileTargets, [profile.id]: 'codex' } }
    for (const botId of local) {
      signal?.throwIfAborted()
      const context = contextOf(roster, botId, false)
      if (!context) continue
      let codexHome
      try {
        codexHome = materializeBotOverlay(profile, snapshot, context, home).env.CODEX_HOME
      } catch {
        onUnavailable?.()
        continue
      }
      yield codexHome
    }
  }
  async prepareMcp(profile, input) {
    const hub = await this.read()
    const source = hub.sources?.find(row => row.id === input.id)
    if (!source) return
    const pkgs = Array.isArray(source.packages) && source.packages.length ? source.packages : null
    const targetPkgs = pkgs
      ? pkgs.filter(pkg => pkg.enabled !== false && !source.disabledPackages?.includes(pkg.key ?? pkg.path) && (input.packageKey == null || pkg.key === input.packageKey || pkg.path === input.packageKey))
      : []
    const policies = targetPkgs.length
      ? targetPkgs.map(pkg => policyFor(source, pkg.key ?? pkg.path))
      : [policyFor(source, input.packageKey)]
    const explicitBotId = typeof input.botId === 'string' && input.botId.trim() ? input.botId.trim() : null
    const botIds = explicitBotId
      ? [explicitBotId]
      : [...new Set(policies.filter(scope => scope.mode === 'selected').flatMap(scope => scope.botIds ?? []))]
    if (!botIds.length) return
    const roster = await this.backend.call(BOTS)
    if (explicitBotId) {
      const context = contextOf(roster, explicitBotId, false)
      if (!context) throw new Error('伙伴不存在')
      const resolved = await this.nativeProfile(profile, context, hub)
      input.botId = explicitBotId
      return resolved
    }
    if (input.action === 'mcp-login' && botIds.length > 1) return
    const overlaysByBot = new Map()
    for (const botId of botIds) {
      const context = contextOf(roster, botId, false)
      if (!context) continue
      overlaysByBot.set(botId, await this.nativeProfile(profile, context, hub))
    }
    if (!overlaysByBot.size) throw new Error('伙伴不存在')
    if (overlaysByBot.size === 1) {
      const [[onlyBotId, resolved]] = overlaysByBot
      return { ...resolved, botId: onlyBotId, overlaysByBot }
    }
    return { overlaysByBot }
  }
}
