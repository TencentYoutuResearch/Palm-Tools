import type { BotRecord, BotRoster } from './ipc'
import type { TabInfo } from './sessions'

function normalizePath(path: string) {
  return path.replace(/\\/g, '/').replace(/\/+$/, '')
}

export function isBotInternalPath(cwd: string | undefined, root: string | null | undefined, homes: string[]) {
  if (!cwd) return false
  const path = normalizePath(cwd)
  return /(?:^|\/)\.kode\/plugins\/bots(?:\/|$)/i.test(path)
    || [...homes, root].some((home) => {
      if (!home) return false
      const prefix = normalizePath(home)
      return Boolean(prefix && (path === prefix || path.startsWith(prefix + '/')))
    })
}

function buildBotPersonaPrompt(bot: BotRecord, botRoster: BotRoster): string {
  const fromBackend = botRoster.effective_prompts?.[bot.id] ?? botRoster.persona_prompts?.[bot.id]
  if (fromBackend && fromBackend.trim().length > 0) {
    return fromBackend
  }
  const safeName = (bot.name || bot.id).replace(/["<>]/g, '')
  const scope = `bot:${bot.id}`
  return `<kode-agent-persona name="${safeName}">\nYou are ${safeName}, a long-lived agent the user set up in Kode.\n${(bot.persona ?? '').trim()}\n\nYour own working knowledge belongs to the Kode memory scope \`${scope}\`: search it and propose facts about how you work there; keep project facts in the project scope.\n</kode-agent-persona>`
}

function mapBotCeilingToPermission(ceiling?: string): 'plan' | 'default' | 'acceptEdits' | 'bypass' {
  if (ceiling === 'plan') return 'plan'
  if (ceiling === 'acceptEdits') return 'acceptEdits'
  if (ceiling === 'bypassPermissions' || ceiling === 'bypass') return 'bypass'
  return 'default'
}

export function botLaunchOptions(bot: BotRecord, roster: BotRoster) {
  const root = roster.root?.replace(/\/+$/, '')
  return {
    cwd: roster.workspaces?.[bot.id] || bot.default_cwd?.trim() || roster.homes?.[bot.id]
      || (root ? `${root}/${bot.id}` : undefined),
    model: bot.model ?? undefined,
    permissionMode: mapBotCeilingToPermission(bot.permission_ceiling),
    systemPrompt: buildBotPersonaPrompt(bot, roster),
    title: bot.name,
    botId: bot.id,
  }
}

export function partnerMainId(tab: TabInfo, roster: BotRoster): string | undefined {
  return roster.bots.find(bot => [tab.guiRuntimeSessionId, tab.sessionId, tab.dshSessionId]
    .some(id => id && (id === bot.main_session?.session_id || roster.main_aliases?.[bot.id]?.includes(id))))?.id
}

export function findPartnerTerminal(tabs: readonly TabInfo[], botId: string, aliases: readonly string[]) {
  const local = tabs.filter(tab =>
    !tab.sharedRuntime && !tab.exited && tab.status !== 'exited'
    && tab.transportKind !== 'acp' && tab.endpointId?.kind !== 'remote'
  )
  return local.find(tab => [tab.guiRuntimeSessionId, tab.sessionId, tab.dshSessionId]
    .some(id => id && aliases.includes(id)))
    ?? local.find(tab => tab.botId === botId && (!aliases.length || (!tab.sessionId && !tab.dshSessionId)))
}
