/** Thin adapter to Kode's authoritative backend. */
import { resolveAllowedPluginIds, usesNativePluginArgs, withNativePlugins } from './native-extensions.js'
import { botCapabilities, codexPluginServers } from './bot-capabilities.js'
import { withLegacyBotRuntime } from './bot-runtime-overlay.js'
export const HUB_PATH = '/api/v1/messaging/workbench/agent-hub'
const BOTS = '/api/v1/messaging/workbench/bots'
const TREE = '/api/v1/messaging/workbench/documents/session-tree'

function sanitizeBotContext(context) {
  if (!context || typeof context !== 'object') return undefined
  const botId = typeof context.botId === 'string' ? context.botId.trim() : ''
  if (!botId) return undefined
  const sanitized = { ...context, botId }
  if (Object.hasOwn(context, 'child')) sanitized.child = Boolean(context.child)
  if (Object.hasOwn(context, 'inheritToChildren') && context.inheritToChildren !== undefined) {
    sanitized.inheritToChildren = context.inheritToChildren === true
  }
  const allowedSet = resolveAllowedPluginIds(context)
  if (allowedSet !== null) {
    sanitized.allowedPluginIds = [...allowedSet]
  }
  return sanitized
}

function creationAllowedPluginIds(creation) {
  if (!creation || typeof creation !== 'object') return undefined
  const candidates = []
  if (Object.hasOwn(creation, 'allowedPluginIds') && creation.allowedPluginIds !== undefined) {
    candidates.push(resolveAllowedPluginIds({ allowedPluginIds: creation.allowedPluginIds }))
  }
  if (Object.hasOwn(creation, 'allowed_plugin_ids') && creation.allowed_plugin_ids !== undefined) {
    candidates.push(resolveAllowedPluginIds({ allowedPluginIds: creation.allowed_plugin_ids }))
  }
  if (!candidates.length) return undefined
  let intersection = new Set(candidates[0])
  for (let i = 1; i < candidates.length; i++) {
    const next = candidates[i]
    intersection = new Set([...intersection].filter(id => next.has(id)))
  }
  return [...intersection]
}

function resolveChildInheritToChildren(bot, creation, header, link) {
  if (
    bot?.delegation_enabled === false
    || bot?.delegationEnabled === false
    || bot?.delegation?.enabled === false
  ) return false
  let vetoed = false
  let authorized = false
  for (const obj of [creation, header, header?.delegation, link]) {
    if (!obj || typeof obj !== 'object') continue
    if (obj.delegationEnabled === false || obj.delegation_enabled === false) vetoed = true
    if (obj.inheritToChildren === false || obj.inherit_to_children === false) vetoed = true
    if (obj.inheritToChildren === true || obj.inherit_to_children === true) authorized = true
    const rem = obj.remainingDepth ?? obj.remaining_depth
    if (Number.isInteger(rem)) {
      if (rem <= 0) vetoed = true
      else authorized = true
    }
    const maxD = obj.maxDepth ?? obj.max_depth
    if (Number.isInteger(maxD)) {
      const rawDepth = obj.delegationDepth ?? obj.delegation_depth ?? header?.delegationDepth
      const curD = Number.isInteger(rawDepth) && rawDepth > 0 ? rawDepth : 1
      if (curD >= maxD) vetoed = true
      else authorized = true
    }
  }
  if (vetoed) return false
  if (authorized) return true
  return undefined
}

function contextOf(roster, botId, child, allowedPluginIds, inheritToChildren) {
  const bot = roster.bots?.find(row => row.id === botId)
  if (!bot) return
  const resolved = allowedPluginIds !== undefined
    ? resolveAllowedPluginIds({ allowedPluginIds })
    : null
  return {
    botId,
    child,
    skills: bot.skills,
    home: roster.homes?.[botId],
    updatedAt: bot.updated_at,
    ...(resolved !== null ? { allowedPluginIds: [...resolved] } : {}),
    ...(child && typeof inheritToChildren === 'boolean' ? { inheritToChildren } : {}),
  }
}

// Never infer authorization from a project's cwd, even when it is a bot's
// default workspace. Only the roster, Host creation records and lineage count.
export function sessionOverlayContext(roster, links, agent, alias) {
  const records = agent.session?.snapshotEvents?.() ?? []
  const creation = records.find(row => row.type === 'plugin:kode/bot-runtime')?.data
  const allowedPluginIds = creationAllowedPluginIds(creation)
  const header = agent.session?.header
  const directLink = [agent.id, alias].filter(Boolean).map(id => links?.[id]).find(Boolean)
  const seen = new Set()
  let ids = [agent.id, alias].filter(Boolean)
  let child = Boolean(header?.parentSession || header?.origin === 'subagent' || creation?.child)
  const buildContext = (botId, isChild) => {
    const bot = roster.bots?.find(row => row.id === botId)
    const inheritToChildren = isChild
      ? resolveChildInheritToChildren(bot, creation, header, directLink)
      : undefined
    return contextOf(roster, botId, isChild, allowedPluginIds, inheritToChildren)
  }
  while (ids.length && !seen.has(ids[0])) {
    seen.add(ids[0])
    const link = ids.map(id => links?.[id]).find(Boolean)
    const parent = link?.parent ?? (seen.size === 1 ? header?.parentSession ?? creation?.parent : undefined)
    child ||= Boolean(parent)
    const main = roster.bots?.find(bot => ids.some(id => bot.main_session?.session_id === id || roster.main_aliases?.[bot.id]?.includes(id)))
    if (main) return buildContext(main.id, child)
    const adopted = ids.map(id => roster.adopted?.[id] ?? roster.adopted_aliases?.[id]).find(Boolean)
    if (adopted) return buildContext(adopted, true)
    if (seen.size === 1 && creation?.botId) return buildContext(creation.botId, child)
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
  async nativeProfile(profile, context, snapshot, threadId, options) {
    const safeContext = sanitizeBotContext(context)
    if (!safeContext && !usesNativePluginArgs(profile)) return profile
    const hub = snapshot ?? await this.read()
    const native = withNativePlugins(profile, hub?.sources ?? [], hub?.profileTargets, hub?.targets, safeContext, options)
    const scoped = threadId ? withLegacyBotRuntime(native, safeContext, threadId) : native
    if (!safeContext) return scoped
    const capabilities = botCapabilities(hub, safeContext, options)
    if (native.nativePluginWarnings?.length) {
      capabilities.warnings = [...capabilities.warnings, ...native.nativePluginWarnings]
    }
    return { ...scoped, botContext: safeContext, botCapabilities: capabilities }
  }
  async *reviewCodexServers({ signal, server = 'gongfeng' } = {}) {
    const hub = await this.read(signal)
    const roster = await this.backend.call(BOTS, undefined, signal)
    const seen = new Set()
    for (const bot of roster.bots ?? []) {
      signal?.throwIfAborted()
      const capabilities = botCapabilities(hub, contextOf(roster, bot.id, false))
      const config = codexPluginServers({ botCapabilities: capabilities })[server]
      const key = JSON.stringify(config)
      if (config && !seen.has(key)) {
        seen.add(key)
        yield { [server]: config }
      }
    }
  }
}
