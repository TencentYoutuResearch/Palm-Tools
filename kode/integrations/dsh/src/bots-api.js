import { isDeepStrictEqual } from 'node:util'
import { appendPluginRecord } from './session-store-compat.js'
import { realpathSync, statSync } from 'node:fs'
import { controllerOwner, getCachedSessionList, invalidateSessionList, readSessionList, readSessionListSnapshot, sessionListRevision } from './session-list-read.js'
import { eventLoopLagMs, memoryUsageMb, startupTrace } from './startup-trace.js'
import { markViewInteractive } from './startup-priority.js'
/**
 * Bots ("伙伴") in the dsh view. The roster lives in the Kode backend and is
 * shared with Kode GUI, extensions and phones; dsh runs a bot's conversation
 * as an ordinary dsh session started with the bot's Agent, persona and
 * permission limit, and records it as the bot's main session.
 */
import { mkdir, readFile, realpath, stat } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { homedir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { admitHostRequest } from './host-admission.js'
import { GLOBAL_SKILL_DIRS, GLOBAL_SKILL_STORE, GlobalSkillStore, installLocal, installSkillHub, linkSkill, localSkills, removeSkill, repairSkillLinks, skillhub, skillRecord, validSlug } from './bot-skills.js'
import { botPluginView } from './bot-runtime-overlay.js'
import { HUB_PATH } from './extension-hub.js'
import { BotConnectors, CONNECTOR_CATALOG, MCP_APP_CATALOG, connectorsPrompt } from './bot-connectors.js'
import { BotVoiceStore, DEFAULT_TONE, TONE_PRESETS, normalizeTone, tonePrompt } from './bot-voice.js'
import { runWeComTool } from './wecom-bridge.js'
import { readSessionTree, sessionExecution } from './messaging-api.js'
import { BOT_CONFIG_SYNC_SOURCE, recordBotMainPrompt } from './bot-main-prompt.js'
import { BackendDocument } from './backend-state.js'
import { assertChangedRoleRoutes, readDelegationRoles } from './delegation-roles.js'
import { delegationEditorPrompt } from './delegation-editor-prompt.js'
export { delegationEditorPrompt }
import { importSavedSession } from './workbench-import.js'
import { readNativeSessionSummary } from './native-session-summary.js'
import { DEFAULT_WORKTREE_ROOT, expandWorktreeRoot } from './worktree-api.js'
import { CONFIG_RELOAD_NOTICE, rulesPointer, rulesSupported, writeBotRuleFiles } from './bot-rule-files.js'

const STORES = new WeakMap()

const BOTS = '/api/v1/messaging/workbench/bots'
const WATCHES = '/api/v1/messaging/workbench/watches'
const TASKS = '/api/v1/messaging/workbench/bot-tasks'
const ROSTER_FIELDS = new Map([
  ['upsert', ['bot']],
  ['delete', ['id']],
  ['set_pinned', ['id', 'pinned']],
  ['mark_notifications_read', ['id']],
  ['set_root', ['root']],
  ['adopt', ['session', 'id']],
  ['set_quiet_hours', ['quiet_hours']],
])
// Task board: `task_<action>` is Kode's task action.
const TASK_ACTIONS = ['task_upsert', 'task_delete', 'task_approve', 'task_reject', 'task_approve_once', 'task_draft_worktree', 'task_trust_category_l3', 'task_ignore_demote']
// 关注 (bot watches): `watch_<action>` is Kode's watch action.
const WATCH_ACTIONS = ['watch_upsert', 'watch_toggle', 'watch_delete', 'watch_run', 'watch_seen']
const TEMPLATES = new URL('../assets/bot-templates.json', import.meta.url)
const BUILDER_SKILL = new URL('../assets/skills/kode-bot-builder/SKILL.md', import.meta.url)
// Fields accepted by the Rust Bot record.
const DYNAMIC_TTL_MS = 1500
const APPEARANCE_FIELDS = new Set(['avatar', 'banner', 'created_at', 'updated_at'])
const botBehavior = bot => Object.fromEntries(Object.entries(storedBot(bot)).filter(([key]) => !APPEARANCE_FIELDS.has(key)))
const BOT_FIELDS = [
  'id', 'name', 'avatar', 'banner', 'persona', 'tagline', 'skills', 'template',
  'outbound', 'backend_key', 'model', 'reasoning_effort', 'permission_ceiling', 'default_cwd',
  'workspaces', 'auto_workspace_binding', 'dismissed_workspaces', 'main_session', 'pinned', 'pinned_at', 'policies', 'delegation', 'memory', 'evolution', 'created_at', 'updated_at',
]
export const storedBot = bot => Object.fromEntries(Object.entries(bot).filter(([key]) => BOT_FIELDS.includes(key)))
let catalog
function templateCatalog() {
  catalog ??= readFile(TEMPLATES, 'utf8').then(text => JSON.parse(text)).catch(error => { catalog = undefined; throw error })
  return catalog
}
export async function botTemplates() { return (await templateCatalog()).templates }
/** Recurring routines (standup, weekly brief, …) a bot can be given. */
export async function botRoutines() { return (await templateCatalog()).routines ?? [] }
// Map each partner's permission ceiling directly to the DSH sandbox mode.
const MODES = { plan: 'read-only', default: 'workspace-write', acceptEdits: 'workspace-write', bypassPermissions: 'danger-full-access' }
const permissionMode = bot => MODES[bot.permission_ceiling ?? 'default'] ?? 'read-only'

/** The dsh Agent profile that runs `backendKey`, if this Host has one. */
// The Agents dsh offers: shadowed built-in twins of a desktop-configured
// Agent are hidden there, and session creation only accepts what is offered.
// `dsh` is DeepSeek Harness itself: it runs in-process and needs its own model
// provider, so it cannot be a bot's Agent the way a CLI can.
export const botAgentTypes = profile => profile.type !== 'dsh'
function offered(runtime) {
  return (runtime?.appearance?.profilesView() ?? runtime?.profiles.list() ?? []).filter(profile => runtime.hasRuntime(profile.type) && botAgentTypes(profile))
}

export function agentFor(runtime, backendKey) {
  const profiles = offered(runtime)
  const desktop = runtime?.profiles.sharedState?.desktop_ids ?? {}
  return profiles.find(profile => desktop[profile.id] === backendKey) ?? profiles.find(profile => profile.type === backendKey) ?? null
}

/** A session belongs to a bot when it is the bot's main conversation, runs
 *  in the bot's own folder (generated assets, side tasks) or is one of its
 *  watch runs. Each bot sees only its own. */
function inside(path, folder) { return Boolean(path && folder) && (path === folder || path.startsWith(`${folder.replace(/\/$/, '')}/`)) }
const sameWorkspace = (a, b) => normalize(a).replace(/\/$/, '') === normalize(b).replace(/\/$/, '')
const workspaceNames = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
const workspaceTitle = path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path
const directoryExists = path => Boolean(statSync(path, { throwIfNoEntry: false })?.isDirectory())
const isDirectory = path => {
  try { return directoryExists(path) } catch { return false }
}

export function botWorkspaceCandidates(roster, workspaces, worktreeRoot, worktreeParents = {}) {
  // The catalog canonicalizes existing directories. Compare bot and worktree
  // roots in the same namespace (e.g. /var and /private/var on macOS).
  const canonical = path => {
    try { return realpathSync(path) } catch { return resolve(path) }
  }
  const roots = [DEFAULT_WORKTREE_ROOT, expandWorktreeRoot(worktreeRoot),
    roster.root, roster.default_root, process.env.KODE_PA_HOME, join(homedir(), '.kode/pa'), join(homedir(), '.kode/plugins/bots')].filter(Boolean).map(canonical)
  const home = canonical(homedir())
  return workspaces.filter(row => {
    if (!row.path || Object.hasOwn(worktreeParents, row.id)) return false
    if (!isDirectory(row.path)) return false
    const path = canonical(row.path)
    if (/(?:^|[\\/])\.kode[\\/]pa(?:[\\/]|$)/.test(path) || path === home || path === dirname(path)) return false
    return !roots.some(root => {
      const child = relative(root, path)
      return child === '' || (!isAbsolute(child) && child !== '..' && !child.startsWith('..' + sep))
    })
  }).sort((a, b) => workspaceNames.compare(a.title ?? workspaceTitle(a.path), b.title ?? workspaceTitle(b.path))
    || workspaceNames.compare(a.path, b.path))
}

function sessionAliases(runtime, row) {
  return [
    row.sessionId,
    runtime?.profiles?.binding?.(row.sessionId)?.threadId,
    runtime?.bindings?.get?.(row.sessionId)?.threadId,
    row.nativeThreadId,
    row.sessionUuid,
  ].filter(Boolean)
}

function mainAliases(roster, runtime, bot) {
  const id = bot.main_session?.session_id
  return [
    ...(roster?.main_aliases?.[bot.id] ?? []),
    id,
    id && runtime?.profiles?.binding?.(id)?.threadId,
    id && runtime?.bindings?.get?.(id)?.threadId,
  ].filter(Boolean)
}

export function mainSessions(roster, runtime, sessions, archived, { sessionsReady = true } = {}) {
  const aliases = new Map(roster.bots.map(bot => [bot.id, new Set(mainAliases(roster, runtime, bot))]))
  const owner = new Map(), resolved = new Map()
  const listed = new Set(sessions.map(row => row.sessionId))
  const allowProvisionalMain = !sessionsReady
  for (const bot of roster.bots) {
    const id = bot.main_session?.runtime === 'dsh' && bot.main_session.session_id
    if (!id) continue
    owner.set(id, bot.id)
    if ((listed.has(id) || allowProvisionalMain) && !archived.has(id)) resolved.set(bot.id, id)
  }
  for (const row of sessions) {
    if (owner.has(row.sessionId)) continue
    const keys = sessionAliases(runtime, row)
    const bot = roster.bots.find(bot => keys.some(key => aliases.get(bot.id).has(key)))
    if (!bot) continue
    owner.set(row.sessionId, bot.id)
    if (!row.blank && !archived.has(row.sessionId) && !resolved.has(bot.id)) resolved.set(bot.id, row.sessionId)
  }
  const recoverable = new Map(resolved)
  for (const bot of roster.bots) {
    if (recoverable.has(bot.id)) continue
    const direct = bot.main_session?.runtime === 'dsh' ? bot.main_session.session_id : null
    if (listed.has(direct)) {
      recoverable.set(bot.id, direct)
      continue
    }
    const matches = sessions.filter(row => !row.blank && owner.get(row.sessionId) === bot.id)
    if (matches.length === 1) recoverable.set(bot.id, matches[0].sessionId)
  }
  return { owner, resolved, aliases, recoverable }
}

const activityTime = (...timestamps) => timestamps.find(value => Number.isFinite(value) && value > 0) ?? null

/** Optional explicit user order (e.g. a drag-sorted roster). Legacy rosters
 *  have no such field and keep their stored creation order. */
function sidebarOrderValue(bot) {
  const value = bot?.order ?? bot?.sidebar_order
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Sidebar partners never move because of activity: `last_active_at` is only
 *  the card's time label. Pin (`set_pinned`) and an explicit order still win. */
function sortSidebar(a, b) {
  if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned)
  if (a.pinned && a.pinned_at !== b.pinned_at) return (b.pinned_at ?? 0) - (a.pinned_at ?? 0)
  const orderA = sidebarOrderValue(a), orderB = sidebarOrderValue(b)
  if (orderA !== null && orderB !== null && orderA !== orderB) return orderA - orderB
  if (orderA !== null && orderB === null) return -1
  if (orderB !== null && orderA === null) return 1
  // Stable Array#sort keeps the roster's creation order for rows without an
  // explicit order, even as their activity stamps change on every refresh.
  return 0
}

function configuredModel(bot, runtime, agent) {
  const model = bot.model || (agent && (runtime.profiles.defaultModelFor?.(agent.id)?.model ?? agent.defaultModel))
  return model === 'default' ? null : model
}

function botVoice(bot, voices) {
  const voice = voices?.[bot.id]
  return normalizeTone(voice?.tone ?? bot.tone ?? DEFAULT_TONE, voice?.tone_note ?? bot.tone_note ?? '')
}

function workspaceSkillNote(bot, home, workspace) {
  return bot.default_cwd && home && workspace && !sameWorkspace(home, workspace)
    ? '伙伴技能安装在其专属目录（' + home + '），不会自动加载到当前工作区（' + workspace + '）。'
    : ''
}

function botPrompt(roster, bot, { voice, connectors = [], workspace }) {
  const effective = roster.effective_prompts?.[bot.id]
  const usesLocalDocs = (roster.prompt_documents?.voice === false && (voice?.tone !== DEFAULT_TONE || voice?.tone_note))
    || (roster.prompt_documents?.connectors === false && connectors.some(row => row.enabled !== false))
  const parts = typeof effective === 'string' && effective.trim() && !usesLocalDocs ? [effective] : [
    roster.persona_prompts?.[bot.id] || [bot.name, bot.persona].filter(Boolean).join('\n'),
    bot.tagline && ('伙伴定位：' + bot.tagline),
    tonePrompt(voice?.tone ?? bot.tone ?? DEFAULT_TONE, voice?.tone_note ?? bot.tone_note ?? ''),
    connectorsPrompt(connectors, bot.name),
    roster.orchestration_prompt,
  ]
  return [...parts, workspaceSkillNote(bot, roster.homes?.[bot.id], workspace)].filter(Boolean).join('\n\n')
}

async function botPromptSettings(roster, bot, voiceStore, connectorsStore) {
  const hasEffective = Boolean(roster.effective_prompts?.[bot.id])
  const [voices, rawConnectors] = await Promise.all([
    !hasEffective || roster.prompt_documents?.voice === false ? voiceStore.readAll() : {},
    connectorsStore.readAll(),
  ])
  const connectors = rawConnectors.filter(row => row.bot_id === bot.id).map(row => connectorsStore.publicView(row, bot.name))
  return { voice: botVoice(bot, voices), connectors }
}

function promptHash(prompt) {
  return createHash('sha256').update(prompt).digest('hex')
}

export function botsView(roster, { runtime, hub, sessions, archived, sessionsReady = true, workspaces, worktreeRoot, worktreeParents, runs = [], sessionLinks = [], templates = [], routines = [], connectors = [], connectorCatalog = CONNECTOR_CATALOG, mcpAppCatalog = MCP_APP_CATALOG, connectorEnv = null, voices = {}, tonePresets = TONE_PRESETS, globalSkills = [] }) {
  const rowAliases = row => sessionAliases(runtime, row)
  const rowsById = new Map(sessions.map(row => [row.sessionId, row]))
  const adoptedMap = { ...(roster.adopted ?? {}), ...(roster.adopted_aliases ?? {}) }
  const { owner, resolved, aliases, recoverable } = mainSessions(roster, runtime, sessions, archived, { sessionsReady })
  const known = new Set(roster.bots.map(bot => bot.id))
  for (const [session, bot] of Object.entries(adoptedMap)) if (known.has(bot) && !owner.has(session)) owner.set(session, bot)
  for (const row of sessions) {
    if (owner.has(row.sessionId)) continue
    const adoptedBot = rowAliases(row).map(k => adoptedMap[k]).find(botId => known.has(botId))
    if (adoptedBot) owner.set(row.sessionId, adoptedBot)
  }
  for (const row of sessions) for (const bot of roster.bots) if (!owner.has(row.sessionId) && inside(row.cwd, roster.homes?.[bot.id])) owner.set(row.sessionId, bot.id)
  for (const run of runs) if (run.session_uuid && known.has(run.bot) && !owner.has(run.session_uuid)) owner.set(run.session_uuid, run.bot)
  // Links may name GUI/native aliases and reach grandchildren even when
  // an intermediate session is missing from the local DSH directory.
  const ownerByAlias = new Map(owner)
  for (const [botId, keys] of aliases) {
    for (const key of keys) if (!ownerByAlias.has(key)) ownerByAlias.set(key, botId)
  }
  const registerAliases = (row, botId) => {
    const added = []
    for (const key of rowAliases(row)) {
      if (ownerByAlias.has(key)) continue
      ownerByAlias.set(key, botId)
      added.push([key, botId])
    }
    return added
  }
  for (const row of sessions) {
    const botId = owner.get(row.sessionId)
    if (botId) registerAliases(row, botId)
  }
  const children = new Map(), linksByChild = new Map()
  for (const link of sessionLinks) {
    if (link.child === link.parent) continue
    if (!children.has(link.parent)) children.set(link.parent, [])
    children.get(link.parent).push(link.child)
    const prior = linksByChild.get(link.child)
    if (!prior || (!link.archived && (prior.archived || link.created > prior.created))) linksByChild.set(link.child, link)
  }
  const queue = [...ownerByAlias]
  for (const [parent, botId] of queue) {
    for (const child of children.get(parent) ?? []) {
      if (ownerByAlias.has(child)) {
        if (ownerByAlias.get(child) === botId && !owner.has(child)) owner.set(child, botId)
        continue
      }
      ownerByAlias.set(child, botId)
      owner.set(child, botId)
      queue.push([child, botId])
      const childRow = rowsById.get(child)
      if (childRow) queue.push(...registerAliases(childRow, botId))
    }
  }
  return {
    bots: roster.bots.map(bot => {
      const mainSessionId = resolved.get(bot.id) ?? null
      const mainRow = rowsById.get(recoverable.get(bot.id))
      const agent = agentFor(runtime, bot.backend_key)
      const home = roster.homes?.[bot.id] ?? null
      // The main conversation lives in the bot home; older Kode services
      // without `homes` still report the legacy workspace.
      const workspace = home ?? roster.workspaces?.[bot.id] ?? bot.default_cwd ?? null
      const ran = new Set(runs.filter(run => run.bot === bot.id && run.session_uuid).map(run => run.session_uuid))
      const owned = []
      for (const [id, ownerId] of owner) {
        if (ownerId !== bot.id) continue
        const row = rowsById.get(id), link = linksByChild.get(id)
        if ((!link && (!row || row.blank)) || archived.has(id) || link?.archived) continue
        const keys = row ? rowAliases(row) : [id]
        const adopted = keys.some(key => adoptedMap[key] === bot.id)
        const execution = sessionExecution(row, runtime?.profiles)
        const kind = id === mainSessionId ? 'main' : keys.some(key => ran.has(key)) ? 'watch' : link?.kind ?? (adopted ? 'subtask' : 'side')
        owned.push({
          id, kind, adopted,
          title: row?.projections?.values?.title ?? row?.title ?? link?.title ?? '未命名会话',
          updated_at: activityTime(row?.updatedAt, row?.updated_at, link?.updated_at, link?.last_active_at, link?.created) ?? 0,
          agent: link?.agent ?? execution.agent,
          agent_type: link?.agent_type ?? execution.agentType,
          ...(link?.agent_id && { agent_id: link.agent_id }),
          ...(link?.avatar && { avatar: link.avatar }),
          model: link?.model ?? execution.model,
          ...(link?.status && { status: link.status }),
        })
      }
      owned.sort((a, b) => b.updated_at - a.updated_at)
      const botConnectors = connectors.filter(row => row.bot_id === bot.id)
      const workspaces = [...new Set(bot.workspaces ?? [])].filter(Boolean)
        .sort((a, b) => workspaceNames.compare(workspaceTitle(a), workspaceTitle(b)) || workspaceNames.compare(a, b))
      const missing_workspaces = workspaces.filter(path => !isDirectory(path))
      const voice = botVoice(bot, voices)
      const execution = sessionExecution(mainRow, runtime?.profiles)
      const expectedModel = configuredModel(bot, runtime, agent)
      const applied = mainRow?.projections?.values?.kodeBotMainPrompt
      const projectedPreview = mainRow?.projections?.values?.kodeMessagePreview
      const directMainId = bot.main_session?.runtime === 'dsh' ? bot.main_session.session_id : null
      return {
        ...bot, workspaces, missing_workspaces, workspace, home,
        ...botPluginView(hub, bot, agent),
        pinned: bot.pinned === true, pinned_at: bot.pinned_at ?? null,
        notification_unread: bot.notification_unread ?? 0,
        last_active_at: activityTime(mainRow?.updatedAt, mainRow?.updated_at, owned[0]?.updated_at, bot.updated_at),
        last_message_preview: projectedPreview === undefined ? mainRow?.preview ?? null : projectedPreview,
        agent: agent?.name ?? null, agent_type: agent?.type ?? null, agent_id: agent?.id ?? null,
        main_session_id: mainSessionId,
        main_session_recoverable: !mainSessionId && aliases.get(bot.id).size > 0,
        ...(directMainId && archived.has(directMainId) ? { main_session_archived: true } : {}),
        main_agent_mismatch: Boolean(agent && execution.profile && execution.profile.id !== agent.id),
        main_model_mismatch: Boolean(expectedModel && execution.model && execution.model !== expectedModel),
        main_workspace_mismatch: Boolean(workspace && mainRow?.cwd && !sameWorkspace(workspace, mainRow.cwd)),
        main_prompt_mismatch: Boolean(mainRow && !mainRow.blank && (
          applied?.botId !== bot.id || applied.hash !== promptHash(botPrompt(roster, bot, { voice, connectors: botConnectors, workspace: mainRow.cwd ?? workspace }))
        )),
        sessions: owned, connectors: botConnectors, ...voice,
      }
    }).sort(sortSidebar),
    ...(Number.isSafeInteger(roster?.revision) ? { revision: roster.revision } : {}),
    root: roster.root ?? null,
    default_root: roster.default_root ?? null,
    agents: offered(runtime).map(profile => ({ profile_id: profile.id, name: profile.name, type: profile.type, backend_key: runtime.profiles.sharedState?.desktop_ids?.[profile.id] ?? profile.type })),
    workspaces: botWorkspaceCandidates(roster, workspaces, worktreeRoot, worktreeParents).map(row => ({ id: row.id, title: row.title ?? workspaceTitle(row.path), name: row.title ?? workspaceTitle(row.path), path: row.path, updatedAt: row.updatedAt })),
    templates,
    routines,
    connector_catalog: connectorCatalog,
    mcp_app_catalog: mcpAppCatalog,
    connector_env: connectorEnv,
    tone_presets: tonePresets,
    quiet_hours: roster.quiet_hours ?? null,
    global_skills: globalSkills,
  }
}

/** The bot's own folder, created and registered in dsh under its name, with
 *  its skill links and the single-source AGENTS.md / CLAUDE.md refreshed. */
export async function ensureBotHome(ctx, roster, bot, { prompt } = {}) {
  const home = roster.homes?.[bot.id]
  if (!home) throw new Error('Kode 服务版本较旧，需要更新后才能给伙伴单独的文件夹')
  await mkdir(home, { recursive: true })
  await repairSkillLinks(home, bot.skills)
  let rules
  try {
    rules = await writeBotRuleFiles(home, prompt ?? botPrompt(roster, bot, { workspace: home }))
  } catch (error) {
    ctx.logger?.warn?.('Kode partners: writing AGENTS.md/CLAUDE.md for %s failed: %s', bot.id, error.message)
    rules = { agents_written: false, claude_written: false, ready: false, error: error.message }
  }
  const registry = ctx.get('workspaceRegistry')
  const workspace = await registry?.resolveByPath?.(home) ?? await registry?.create?.(home, bot.name)
  return { path: home, workspace_id: workspace?.id ?? null, rules }
}

/** Where a bot's main conversation runs: its home. Older Kode services that
 *  do not report homes keep their legacy workspace. */
export function mainWorkspace(roster, bot) {
  return roster.homes?.[bot.id] ?? roster.workspaces?.[bot.id] ?? bot.default_cwd ?? null
}

/** Start a dsh session as `bot` with `task`, in `workspace` (registered in
 *  dsh on first use). Shared by the 伙伴 page and watch runs. A main
 *  conversation always runs in the bot home. In the home the persona comes
 *  from AGENTS.md / CLAUDE.md, so the first message only points at it. */
export async function launchBot(ctx, roster, bot, { task, workspace, permission, title, key, voice, connectors, main = false, initialMessageSource }) {
  const runtime = ctx.get('kodeAgents'), creator = ctx.get('kodeSessionCreator'), registry = ctx.get('workspaceRegistry')
  if (!runtime || !creator) throw new Error('dsh 还在启动，请稍后再试')
  const agent = agentFor(runtime, bot.backend_key)
  if (!agent) throw new Error(`伙伴使用的 Agent（${bot.backend_key}）在这台电脑的 dsh 里不可用`)
  const home = roster.homes?.[bot.id] ?? null
  if (main && home) workspace = home
  if (!workspace) throw new Error('选择伙伴的工作区')
  const prompt = botPrompt(roster, bot, { voice, connectors, workspace })
  const inHome = Boolean(home && sameWorkspace(workspace, home))
  const rules = inHome ? (await ensureBotHome(ctx, roster, bot, { prompt })).rules : null
  if (registry && !registry.list().some(row => row.path === workspace)) {
    // The bot's own folder is created on first use and named after the bot.
    // Other folders (a watched repository) join dsh's catalog as they are.
    const ownFolder = home ?? (!bot.default_cwd ? roster.workspaces?.[bot.id] : null)
    const own = Boolean(ownFolder && sameWorkspace(workspace, ownFolder))
    if (own) await mkdir(workspace, { recursive: true })
    if (!(await registry.resolveByPath?.(workspace))) await registry.create?.(workspace, own ? bot.name : undefined)
  }
  const intro = rules?.ready && rulesSupported(agent) ? rulesPointer(bot) : prompt
  return creator.create({
    title: title ?? bot.name,
    // dsh sessions have no system prompt flag: outside the bot home (or for
    // Agents without rule files) the persona and tone ride on the first message.
    task: [intro, task.trim()].filter(Boolean).join('\n\n'),
    agent: agent.id,
    workspace,
    ...(bot.model || bot.reasoning_effort ? { model: bot.model || configuredModel(bot, runtime, agent) || undefined } : {}),
    ...(bot.reasoning_effort ? { reasoning_effort: bot.reasoning_effort } : {}),
    permission,
    idempotency_key: key,
    bot_runtime: { botId: bot.id, child: !main },
    // The fingerprint always covers the full prompt that AGENTS.md carries.
    ...(main ? { bot_main_prompt: { botId: bot.id, hash: promptHash(prompt) } } : {}),
    ...(initialMessageSource ? { initial_message_source: initialMessageSource } : {}),
  })
}

async function liveMainRow(ctx, bot, roster, { includeArchived = false } = {}) {
  const runtime = ctx.get('kodeAgents'), controller = ctx.get('sessionController')
  if (!mainAliases(roster, runtime, bot).length || !controller) return null
  const sessions = (await readSessionList(controller, undefined, { source: 'partners:live-main', maxAgeMs: DYNAMIC_TTL_MS }))?.items ?? []
  const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds ?? [])
  const rosterView = roster ?? { bots: [bot] }
  const mains = mainSessions(rosterView, runtime, sessions, archived)
  const id = (includeArchived ? mains.recoverable : mains.resolved).get(bot.id)
  return sessions.find(row => row.sessionId === id) ?? null
}

/** The bot's dsh main conversation while it is still listed and not archived. */
export async function liveMainSession(ctx, bot, roster = null) {
  return (await liveMainRow(ctx, bot, roster))?.sessionId ?? null
}

/** A notice is routed at click time: /new may have changed the main conversation. */
async function reopenMainSession(ctx, backend, roster, bot, { activate = false } = {}) {
  const runtime = ctx.get('kodeAgents')
  let row = await liveMainRow(ctx, bot, roster, { includeArchived: true })
  if (!row && bot.main_session?.runtime === 'dsh') {
    row = await readNativeSessionSummary(ctx, bot.main_session.session_id)
  }
  const openLocal = async sessionId => {
    const registry = ctx.get('workspaceRegistry')
    const resume = registry?.archivedSessionIds?.includes(sessionId)
    if (activate) {
      if (resume) await registry.unarchiveSession(sessionId)
      if (bot.main_session?.runtime !== 'dsh' || bot.main_session.session_id !== sessionId) {
        await backend.call(BOTS, { action: 'set_main_session', id: bot.id, session: { runtime: 'dsh', session_id: sessionId } })
      }
    }
    return { sessionId, ...(resume && !activate ? { resume: true } : {}) }
  }
  const aliases = new Set([...mainAliases(roster, runtime, bot), ...(row ? sessionAliases(runtime, row) : [])])
  const focusGui = async shared => {
    const result = await backend.call('/api/v1/messaging/runtime/command', {
      session_id: shared.id, kind: 'focus', payload: {}, request_id: `bot-notification-focus-${randomUUID()}`,
    })
    if (!result?.accepted) throw new Error('Kode 未能打开这个伙伴的主会话。')
    return { guiSessionId: shared.session_uuid ?? shared.runtime_session_id }
  }
  const published = await backend.call('/api/v1/messaging/runtime/sessions?live_only=1')
  const shared = published.sessions?.find(row => row.runtime === 'gui' && row.status !== 'exited'
    && !row.runtime_saved && (row.owner_alive ?? row.runtime_online)
    && [row.session_uuid, row.runtime_session_id].some(id => aliases.has(id)))
  if (shared) return focusGui(shared)
  if (row) return openLocal(row.sessionId)
  // Archived native tabs are filtered from the regular workbench catalog.
  const index = await new BackendDocument(backend, 'session-index').read()
  const saved = [...(index?.native_sessions ?? []), ...(index?.gui?.tabs ?? [])].find(tab =>
    (!tab.endpoint_id || tab.endpoint_id.kind === 'local')
    && tab.session_id && tab.cwd && tab.backend_key
    && [tab.session_id, tab.dsh_session_id].some(id => aliases.has(id)))
  if (saved) {
    const imported = await importSavedSession(ctx, backend, saved)
    if (imported.sharedSession?.runtime === 'gui') return focusGui(imported.sharedSession)
    if (imported.sharedSession?.runtime === 'dsh') return openLocal(imported.sharedSession.runtime_session_id)
    return openLocal(imported.sessionId)
  }
  throw new Error('找不到这个伙伴的主会话，未创建新的对话。')
}

/** Runtime command `bot_run`: Kode's watch dispatcher starts a bot's run. */
export async function runBotForWatch(ctx, backend, payload, requestId, signal) {
  const roster = await backend.call(BOTS)
  const bot = roster.bots.find(row => row.id === payload.bot_id)
  if (!bot) throw new Error('这个伙伴已不存在')
  if (typeof payload.task !== 'string' || !payload.task.trim()) throw new Error('Run task required')
  // One conversation per bot: the main conversation takes the run when it is
  // still there; a fresh session is only for a bot that has none.
  const main = !payload.isolated_watch && await liveMainSession(ctx, bot, roster)
  if (main) {
    const controller = ctx.get('sessionController')
    const { agent, error } = await controller.resolveAgent(main)
    if (error) throw new Error(error.message)
    appendPluginRecord(agent.session, 'plugin:kode/browser-external-input', { kind: 'watch' })
    await agent.ctx.sessions.flush(agent.session)
    await controller.prompt({ sessionId: main, requestId, mode: 'queue', content: [{ type: 'text', text: payload.task }] }, signal)
    return main
  }
  const stores = STORES.get(backend)
  const voiceStore = stores?.voiceStore ?? new BotVoiceStore(backend)
  const connectorsStore = stores?.connectorsStore ?? new BotConnectors(backend)
  const settings = await botPromptSettings(roster, bot, voiceStore, connectorsStore)
  const created = await launchBot(ctx, roster, bot, {
    task: payload.task,
    initialMessageSource: 'kode-watch',
    workspace: payload.workspace || bot.default_cwd || roster.homes?.[bot.id] || roster.workspaces?.[bot.id],
    // Watches run at most at workspace-write; Kode already capped it to the bot's ceiling.
    permission: payload.permission === 'plan' ? 'read-only' : 'workspace-write',
    title: payload.title,
    key: `watch-${createHash('sha256').update(requestId).digest('hex').slice(0, 40)}`,
    ...settings,
  })
  return created.address.session_id
}

const FRESH_MAIN_PROMPT = '用户刚用 /new 为你开了一个新的主对话，之后的消息和关注任务都会来到这里。用一句自然的话说明你已就绪（之前的事仍在看板和关注里），然后等用户开口。本轮不要改文件、不要对外发消息。'

/** First message of a newly created bot's main session: proactively greets
 *  the user like a real teammate (anti-robotic, following the bot's tone
 *  preset), introduces itself and its ready setup, and asks what to tackle
 *  first (without making writes or external sends). */
export function greetingPrompt(bot, { connectors = [], watches = [], voice = null, home = null, workspace = null, includeTone = true } = {}) {
  const skills = (bot.skills ?? []).map(row => row.name || row.slug).filter(Boolean)
  const enabledConnectors = connectors.filter(row => row.enabled !== false)
  const scheduled = watches.filter(row => row.bot === bot.id)
  const styleBlock = includeTone ? tonePrompt(voice?.tone ?? bot.tone ?? DEFAULT_TONE, voice?.tone_note ?? bot.tone_note ?? '') : ''
  const skillNote = workspaceSkillNote(bot, home, workspace)
  const lines = [
    '你刚被用户创建好，这是你们的第一次碰面。',
    ...(styleBlock ? [styleBlock] : []),
    '',
    '开场打招呼要求：',
    '- 像真人搭档第一天入职走到工位旁打招呼一样，用 **3–5 句自然的口语** 向用户自我介绍并打招呼。',
    '- **严禁人机味**：不要写成说明书或客服开场白，不要用「大家好！我是XXX，我的核心能力如下：1. 2. 3.」「请问有什么可以帮您？」「期待与您合作！」。',
    '- 自然带出你叫什么、主要帮他管什么事；已经装好的技能、连上的连接器或定好的节奏顺嘴提一句即可（没接连接器就随口说以后随时能在「连接器」里加，不用念清单）。',
    '- 结尾顺手抛 1–2 件现在就能开工的具体事，或者直接问一句手头最先想推哪块。',
    '- 重要限制：本轮只聊天打招呼，不要改文件、不要跑写操作命令、也不要主动对外发消息。',
    '',
    '你的当前配置（仅供你心里有数，自然融入话里，不要照抄念出来）：',
    `- 名字：${bot.name}`,
    ...(bot.tagline ? [`- 定位：${bot.tagline}`] : []),
    ...(skills.length ? [`- 已装技能：${skills.join('、')}`] : []),
    ...(skillNote ? [skillNote] : []),
    ...(enabledConnectors.length
      ? [`- 已接入连接器：${enabledConnectors.map(c => `${c.name}${c.how_to_ask ? `（${c.how_to_ask}）` : ''}`).join('；')}`]
      : ['- 已接入连接器：暂未接入（后续可随时在「连接器」里加企微、GitHub、Webhook 或官方 MCP 应用）']),
    ...(scheduled.length
      ? [`- 已配置日常/关注：${scheduled.map(w => `${w.spec?.name || '定时任务'}${w.enabled ? '' : '（当前暂停）'}`).join('、')}`]
      : []),
  ]
  return lines.join('\n')
}

/** First message of a 创建伙伴 conversation: the builder skill and the only
 *  values its proposal may use on this Host. */
export async function builderPrompt({ agents, avatars, workspaces, template, routines = [], connectors = CONNECTOR_CATALOG, connectorEnv = null }) {
  const skill = await readFile(BUILDER_SKILL, 'utf8')
  const context = {
    agents: agents.map(row => ({ backend_key: row.backend_key, name: row.name, type: row.type })),
    avatars: avatars.map(row => ({ id: row.id, name: row.name })),
    banners: ['preset:blurple', 'preset:aurora', 'preset:cyber', 'preset:sunset', 'preset:forest', 'preset:sakura', 'preset:ocean', 'preset:amber'],
    tones: TONE_PRESETS.map(row => ({ id: row.id, label: row.label, summary: row.summary })),
    routines: routines.map(row => ({ id: row.id, name: row.name, cron: row.cron, when: row.when, summary: row.summary })),
    connectors: connectors.map(row => ({ type: row.type, name: row.name, summary: row.summary })),
    mcp_apps: MCP_APP_CATALOG.map(row => ({ id: row.id, name: row.name, category: row.category, summary: row.summary })),
    ...(connectorEnv ? { connector_env: connectorEnv } : {}),
    permission_ceilings: ['plan', 'default', 'acceptEdits', 'bypassPermissions'],
    workspaces: workspaces.slice(0, 40).map(row => ({ title: row.title, path: row.path })),
    ...(template ? { template } : {}),
  }
  const opening = template
    ? `我想从模板「${template.name}」开始创建伙伴。先简单介绍这个模板，再按步骤确认需要调整的地方。`
    : '我想创建一个新伙伴，请一步步引导我。'
  return `${skill.replace(/^---[\s\S]*?---\s*/, '')}\n\n## 上下文\n\n\`\`\`json\n${JSON.stringify(context, null, 2)}\n\`\`\`\n\n${opening}`
}

const mainConfigSync = new WeakMap()

export async function syncBotConfig(backend, payload) {
  const sync = mainConfigSync.get(backend)
  return sync ? sync(payload) : { synced: false }
}

export function registerBotsApi(ctx, backend, { fetcher = globalThis.fetch, wecom = null, tapd = null, execFile, storageDir, activityHost, globalHome = homedir() } = {}) {
  const send = (res, status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
  let refreshBotHome = async () => {}
  const connectorsStore = new BotConnectors(backend, {
    wecom,
    tapd,
    onPromptChange: botId => refreshBotHome(botId),
    ...(execFile ? { execFile } : {}),
    ...(storageDir ? { storageFile: join(storageDir, 'dsh-bot-connectors.json') } : {}),
  })
  if (wecom) {
    wecom.acceptMention = event => connectorsStore.acceptsWeComMention(event)
    wecom.botIdForOwner = botId => connectorsStore.wecomBotFor(botId)
    void connectorsStore.startWeComBots()
  }
  if (tapd) {
    tapd.workspaceForOwner = botId => connectorsStore.tapdWorkspaceFor(botId)
  }
  const voiceStore = new BotVoiceStore(backend, {
    ...(storageDir ? { storageFile: join(storageDir, 'dsh-bot-voice.json') } : {}),
  })
  const globalSkillsStore = new GlobalSkillStore(backend, {
    ...(storageDir ? { storageFile: join(storageDir, 'dsh-global-skills.json') } : {}),
  })
  if (backend && typeof backend === 'object') STORES.set(backend, { connectorsStore, voiceStore, globalSkillsStore })
  const STATIC_STAGES = ['environment', 'voices', 'globalSkills', 'templates', 'routines', 'workspaceFilters']
  const DYNAMIC_STAGES = ['directory', 'sessionTree', 'connectors', 'pluginHub']
  const createDetailsState = revision => ({
    revision,
    ready: new Set(),
    pending: new Map(),
    dynamic: null,
    sessions: [],
    sessionLinks: [],
    runs: [],
    rawConnectors: [],
    connectorEnv: null,
    voices: {},
    globalSkills: [],
    templates: [],
    routines: [],
    filters: {},
  })
  const currentDirectory = (dynamic, controller) => dynamic && dynamic.owner === controllerOwner(controller)
    && dynamic.directoryRevision === sessionListRevision(controller)
  const detailsReady = state => state.ready.size === STATIC_STAGES.length
    && currentDirectory(state.dynamic, ctx.get('sessionController'))
    && state.dynamic.updatedAt.size === DYNAMIC_STAGES.length
  let firstView = true, detailsRevision = 0, detailsState = createDetailsState(0), tracedDetails = false
  const invalidateDetails = () => {
    detailsRevision++
    detailsState = { ...detailsState, revision: detailsRevision, ready: new Set(), pending: new Map(), dynamic: null }
  }
  const timed = (stage, operation, started, trace) => {
    const at = performance.now()
    return Promise.resolve(operation).finally(() => {
      if (!trace) return
      const total = Math.round(performance.now() - started)
      startupTrace(`partners ${stage}`, { ms: performance.now() - at, total_ms: total })
      ctx.logger?.info?.('[kode-startup] partners %s ms=%d', stage, total)
    })
  }
  const workspaceFilters = async () => {
    if (!(ctx.get('workspaceRegistry')?.list()?.length)) return {}
    const [settings, index] = await Promise.all([
      backend.call('/api/v1/messaging/integrations?delegation=false').catch(() => null),
      new BackendDocument(backend, 'session-index').read().catch(() => null),
    ])
    return { worktreeRoot: settings?.worktree_root_dir, worktreeParents: index?.worktreeParents }
  }
  /** The slow, independent reads behind a full roster view. Directory,
   *  session-tree, connector environment, watches and catalog data run as
   *  decoupled async pipelines so whichever branch settles first is delivered
   *  immediately instead of being stalled behind a single Promise.all barrier. */
  const readDetails = ({ freshSessionList = false } = {}) => {
    const controller = ctx.get('sessionController')
    if (freshSessionList && controller) invalidateSessionList(controller)
    const state = detailsState
    const gen = state.revision
    // Detach old flights on invalidation, keeping the last usable values for
    // partial responses. Cordis can return different proxies for the same owner.
    if (!currentDirectory(state.dynamic, controller)) {
      state.dynamic = {
        owner: controllerOwner(controller), directoryRevision: sessionListRevision(controller),
        updatedAt: new Map(), pending: new Map(), directoryPromise: null,
      }
    }
    const dynamic = state.dynamic
    const isCurrent = () => detailsRevision === gen && detailsState === state
    const isLive = () => isCurrent() && state.dynamic === dynamic && currentDirectory(dynamic, ctx.get('sessionController'))
    const now = Date.now()
    const started = performance.now(), trace = !tracedDetails
    if (trace && state.ready.size === 0 && state.pending.size === 0) {
      tracedDetails = true
      startupTrace('partners details-start')
    }
    const checkAllReady = () => {
      if (trace && detailsReady(state)) {
        startupTrace('partners details-ready', {
          total_ms: performance.now() - started,
          sessions: state.sessions.length,
          el_lag_ms: eventLoopLagMs(),
          ...memoryUsageMb(),
        })
      }
    }
    const runStage = (stage, traceStage, fn, onValue) => {
      const live = DYNAMIC_STAGES.includes(stage)
      const pending = live ? dynamic.pending : state.pending
      if (pending.has(stage)) return
      if (live) {
        const updatedAt = dynamic.updatedAt.get(stage)
        if (updatedAt !== undefined && now - updatedAt < DYNAMIC_TTL_MS) return
        dynamic.updatedAt.delete(stage)
      } else if (state.ready.has(stage)) return
      const current = live ? isLive : isCurrent
      const task = timed(traceStage, fn(), started, trace)
        .then(value => {
          if (!current() || onValue(value) === false) return
          if (live) dynamic.updatedAt.set(stage, stage === 'directory' && value.cached ? value.at : Date.now())
          else state.ready.add(stage)
          checkAllReady()
        })
        .catch(error => {
          if (!current()) return
          ctx.logger?.warn?.('Kode partners: reading %s failed: %s', traceStage, error.message)
          if (live) return // Keep the snapshot partial and retry on the next GET.
          state.ready.add(stage)
          checkAllReady()
        })
        .finally(() => {
          if (pending.get(stage) === task) pending.delete(stage)
        })
      pending.set(stage, task)
    }
    runStage('directory', 'session-list', () => {
      const snapshot = controller
        ? readSessionListSnapshot(controller, undefined, {
          maxAgeMs: freshSessionList ? 0 : DYNAMIC_TTL_MS,
          source: freshSessionList ? 'partners:fresh' : 'partners:directory',
        })
        : Promise.resolve({ directory: null, stale: false })
      dynamic.directoryPromise = snapshot.then(snap => snap.directory, () => null)
      dynamic.updatedAt.delete('sessionTree') // Links project status from this directory.
      return snapshot
    }, snap => {
      if (snap.stale) return false
      state.sessions = snap.directory?.items ?? []
    })
    const directoryRead = dynamic.directoryPromise
    const currentTree = () => isLive() && directoryRead === dynamic.directoryPromise
    runStage('sessionTree', 'session-tree', async () => {
      // Track the actual fallback, even if runtime/artwork finishes after the
      // directory. Publish provisional links but keep this flight open to enrich.
      let timedOut = false
      const firstDirectory = new Promise(resolve => {
        const timer = setTimeout(() => {
          timedOut = true
          resolve(getCachedSessionList(controller, { maxAgeMs: DYNAMIC_TTL_MS })?.directory ?? null)
        }, 50)
        directoryRead.then(directory => { clearTimeout(timer); resolve(directory) })
      })
      const links = await readSessionTree(ctx, backend, firstDirectory, { source: 'partners:session-tree' })
      if (!timedOut || !links.length || !currentTree()) return links
      state.sessionLinks = links
      const directory = await directoryRead
      if (!directory || !currentTree()) return links
      return readSessionTree(ctx, backend, directoryRead, { source: 'partners:session-tree-enrich' })
    }, links => {
      if (directoryRead !== dynamic.directoryPromise) return false
      state.sessionLinks = links
    })
    runStage('pluginHub', 'plugin-hub', async () => backend.call(HUB_PATH).catch(() => null), hub => { state.hub = hub })
    runStage('connectors', 'connectors', async () => {
      const watchData = await backend.call(WATCHES)
      if (watchData?.watches?.length) await connectorsStore.pruneOrphanWatches(watchData.watches).catch(() => {})
      return { runs: watchData?.runs ?? [], rawConnectors: await connectorsStore.readAll() }
    }, connectors => {
      state.runs = connectors.runs
      state.rawConnectors = connectors.rawConnectors
    })
    runStage('environment', 'connector-environment', () => connectorsStore.environment().catch(() => null), env => {
      state.connectorEnv = env ?? null
    })
    runStage('voices', 'voices', () => voiceStore.readAll().catch(() => ({})), voices => {
      state.voices = voices ?? {}
    })
    runStage('globalSkills', 'global-skills', () => globalSkillsStore.readAll().catch(() => []), skills => {
      state.globalSkills = Array.isArray(skills) ? skills : []
    })
    runStage('templates', 'templates', () => botTemplates().catch(() => []), templates => {
      state.templates = Array.isArray(templates) ? templates : []
    })
    runStage('routines', 'routines', () => botRoutines().catch(() => []), routines => {
      state.routines = Array.isArray(routines) ? routines : []
    })
    runStage('workspaceFilters', 'workspace-filters', () => workspaceFilters().catch(() => ({})), filters => {
      state.filters = filters ?? {}
    })
    return state
  }
  const view = async (roster, { waitForDetails = true, afterWrite = false, cachedOnly = false } = {}) => {
    const started = performance.now(), trace = firstView
    firstView = false
    if (trace) startupTrace('partners view-start')
    const resolvedRoster = await timed('roster', roster ?? backend.call(BOTS), started, trace)
    const state = cachedOnly ? detailsState : readDetails({ freshSessionList: afterWrite })
    // Keep the first roster paint immediate. Warm reads give live changes a
    // short window to land in this response, without waiting on static data.
    if (!cachedOnly && (waitForDetails || (!trace && state.dynamic.pending.size))) {
      const tasks = [...state.dynamic.pending.values()]
      if (waitForDetails) tasks.push(...state.pending.values())
      const timer = new AbortController()
      try { await Promise.race([Promise.all(tasks), delay(waitForDetails ? 1500 : 200, null, { signal: timer.signal })]) }
      finally { timer.abort() }
    }
    const snapshot = detailsState
    const controller = ctx.get('sessionController')
    const sessionsReady = !controller
      || Boolean(currentDirectory(snapshot.dynamic, controller) && snapshot.dynamic.updatedAt.has('directory'))
    const botNames = new Map(resolvedRoster.bots.map(row => [row.id, row.name]))
    const connectors = (snapshot.rawConnectors ?? []).map(row => connectorsStore.publicView(row, botNames.get(row.bot_id) ?? '伙伴'))
    const registry = ctx.get('workspaceRegistry')
    const result = botsView(resolvedRoster, {
      runtime: ctx.get('kodeAgents'),
      hub: snapshot.hub,
      sessionsReady,
      sessions: (snapshot.sessions ?? []).map(row => {
        if (row.projections?.values?.kodeMessagePreview !== undefined) return row
        const published = ctx.get('kodeRuntimeBridge')?.known?.get(row.sessionId)
        return published?.preview ? { ...row, preview: published.preview } : row
      }),
      sessionLinks: snapshot.sessionLinks ?? [],
      archived: new Set(registry?.archivedSessionIds ?? []),
      workspaces: registry?.list() ?? [],
      ...snapshot.filters,
      runs: snapshot.runs ?? [],
      templates: snapshot.templates ?? [],
      routines: snapshot.routines ?? [],
      connectors,
      connectorCatalog: CONNECTOR_CATALOG,
      connectorEnv: snapshot.connectorEnv ?? null,
      voices: snapshot.voices ?? {},
      globalSkills: snapshot.globalSkills ?? [],
    })
    if (!detailsReady(snapshot)) result.partial = true
    if (trace) startupTrace('partners view-ready', { bots: result.bots.length, total_ms: performance.now() - started })
    markViewInteractive()
    return result
  }
  const viewAfterWrite = () => {
    invalidateDetails()
    return view(undefined, { afterWrite: true, waitForDetails: !detailsState.sessions.length })
  }
  const botById = async id => {
    const roster = await backend.call(BOTS), bot = roster.bots.find(row => row.id === id)
    if (!bot) throw new Error('这个伙伴已不存在')
    const home = roster.homes?.[bot.id]
    if (!home) throw new Error('Kode 服务版本较旧，需要更新后才能给伙伴安装技能')
    await mkdir(home, { recursive: true })
    return { roster, bot, home }
  }
  // Installs touch one folder and rewrite the bot record: one at a time.
  let skillChain = Promise.resolve()
  const serial = task => { const run = skillChain.then(task); skillChain = run.catch(() => {}); return run }
  const installSkill = input => serial(async () => {
    if (!validSlug(input.slug)) throw new Error('无效的技能标识')
    if (!['skillhub', 'local'].includes(input.source)) throw new Error('未知的技能来源')
    const globalStorePath = join(globalHome, GLOBAL_SKILL_STORE, input.slug)
    if (input.scope === 'global') {
      const hasStored = await stat(join(globalStorePath, 'SKILL.md')).then(info => info.isFile(), () => false)
      let skipped = []
      if (hasStored) {
        skipped = await linkSkill(globalHome, input.slug, { dirs: GLOBAL_SKILL_DIRS, store: GLOBAL_SKILL_STORE })
      } else if (input.source === 'skillhub') {
        skipped = await installSkillHub(globalHome, input.slug, { fetcher, dirs: GLOBAL_SKILL_DIRS, store: GLOBAL_SKILL_STORE })
      } else {
        let fromStorePath = null
        if (!input.path) {
          const roster = await backend.call(BOTS)
          for (const bot of roster.bots ?? []) {
            const candidate = roster.homes?.[bot.id] && join(roster.homes[bot.id], '.kode/skills', input.slug)
            if (candidate && await stat(join(candidate, 'SKILL.md')).then(info => info.isFile(), () => false)) {
              fromStorePath = candidate
              break
            }
          }
        }
        skipped = await installLocal(globalHome, input.slug, input.path, { userHome: globalHome, dirs: GLOBAL_SKILL_DIRS, store: GLOBAL_SKILL_STORE, fromStorePath })
      }
      await globalSkillsStore.upsert({
        slug: input.slug,
        source: input.source,
        name: input.name,
        description: input.description,
        ...(typeof input.path === 'string' && input.path ? { path: input.path } : {}),
        inheritToChildren: Boolean(input.inheritToChildren === true),
      })
      await ctx.get('kodeAgents')?.refreshBotOverlays?.()
      return skipped
    }
    const { bot, home } = await botById(input.id)
    if (!bot.skills?.some(row => row.slug === input.slug) && (bot.skills?.length ?? 0) >= 32) throw new Error('一个伙伴最多安装 32 个技能')
    let skipped
    if (input.source === 'skillhub') {
      skipped = await installSkillHub(home, input.slug, { fetcher })
    } else {
      const fromStorePath = !input.path && await stat(join(globalStorePath, 'SKILL.md')).then(info => info.isFile(), () => false)
        ? globalStorePath
        : null
      skipped = await installLocal(home, input.slug, input.path, { userHome: globalHome, fromStorePath })
    }
    const record = skillRecord(input.source, { slug: input.slug, name: input.name, description: input.description, inheritToChildren: input.inheritToChildren === true })
    const skills = [...(bot.skills ?? []).filter(row => row.slug !== input.slug), record]
    await backend.call(BOTS, { action: 'upsert', bot: { ...storedBot(bot), skills } })
    await ctx.get('kodeAgents')?.refreshBotOverlays?.(bot.id)
    return skipped
  })
  const dropSkill = input => serial(async () => {
    if (input.scope === 'global') {
      await removeSkill(globalHome, input.slug, { dirs: GLOBAL_SKILL_DIRS, store: GLOBAL_SKILL_STORE })
      await globalSkillsStore.remove(input.slug)
      await ctx.get('kodeAgents')?.refreshBotOverlays?.()
      return
    }
    const { bot, home } = await botById(input.id)
    await removeSkill(home, input.slug)
    await backend.call(BOTS, { action: 'upsert', bot: { ...storedBot(bot), skills: (bot.skills ?? []).filter(row => row.slug !== input.slug) } })
    await ctx.get('kodeAgents')?.refreshBotOverlays?.(bot.id)
  })
  // A drafted outbound message, sent once the user approves it (optionally edited).
  const sendDraft = async input => {
    const { tasks } = await backend.call(TASKS)
    const draft = tasks.find(row => row.id === input.id)
    if (!draft || draft.kind !== 'outbound') throw new Error('这条草稿已不存在')
    if (input.expected_version != null && draft.updated !== input.expected_version) throw new Error('Draft changed')
    if (draft.status !== 'needs_user') throw new Error('这条草稿已经处理过了')
    const content = typeof input.content === 'string' && input.content.trim() ? input.content.slice(0, 8000) : draft.payload?.content
    const attachments = Array.isArray(draft.payload?.attachments) ? draft.payload.attachments.slice(0, 10) : []
    if (draft.payload?.channel !== 'wecom' || !draft.payload?.chat_id || (!content && !attachments.length)) throw new Error('草稿缺少发送目标或内容')
    if (!wecom) throw new Error('企业微信机器人桥接尚未就绪')
    const sent = await runWeComTool(wecom, 'wecom_message_send', {
      chat_id: draft.payload.chat_id,
      content: content ?? '',
      format: draft.payload.format ?? 'markdown',
      owner_bot_id: draft.bot,
      ...(attachments.length ? { attachments } : {}),
    })
    if (sent?.ok === false) throw new Error(sent.error ?? '企业微信发送失败')
    await backend.call(TASKS, { action: 'upsert', task: { id: draft.id, status: 'done', reason: '已发送', detail: content || `发送 ${attachments.length} 个附件`, payload: { ...draft.payload, content: content ?? '', ...(attachments.length ? { attachments } : {}) } } })
  }
  if (activityHost) activityHost.sendDraft = sendDraft
  const builder = async input => {
    const runtime = ctx.get('kodeAgents'), creator = ctx.get('kodeSessionCreator'), registry = ctx.get('workspaceRegistry')
    if (!runtime || !creator) throw new Error('dsh 还在启动，请稍后再试')
    const roster = await backend.call(BOTS)
    const agents = offered(runtime)
    const agent = agents.find(row => row.id === input.agent_id) ?? agents.find(row => row.id === runtime.profiles.defaultProfileId) ?? agents[0]
    if (!agent) throw new Error('这台电脑的 dsh 里还没有可用的 Agent')
    const template = typeof input.template === 'string' ? (await botTemplates()).find(row => row.id === input.template) : undefined
    if (input.template && !template) throw new Error('这个模板已不存在')
    const root = roster.root ?? roster.default_root
    if (!root) throw new Error('Kode 服务版本较旧，需要更新后才能创建伙伴')
    const workspace = join(root, '.builder')
    await mkdir(workspace, { recursive: true })
    if (registry && !(await registry.resolveByPath?.(workspace))) await registry.create?.(workspace, '创建伙伴')
    const viewData = botsView(roster, { runtime, sessions: [], archived: new Set(), workspaces: registry?.list() ?? [], ...await workspaceFilters() })
    const connectorEnv = await connectorsStore.environment().catch(() => null)
    const task = await builderPrompt({
      agents: viewData.agents,
      avatars: await runtime.appearance?.gallery().catch(() => []) ?? [],
      workspaces: viewData.workspaces,
      template,
      routines: await botRoutines().catch(() => []),
      connectors: CONNECTOR_CATALOG,
      connectorEnv,
    })
    const created = await creator.create({
      title: template ? `创建伙伴 · ${template.name}` : '创建伙伴', task, agent: agent.id, workspace,
      // Searching SkillHub needs the network; the skill forbids writes.
      permission: 'workspace-write',
      idempotency_key: String(input.idempotency_key ?? '').slice(0, 160) || `bot-builder-${Date.now()}`,
      initial_message_source: 'kode-bootstrap',
    })
    return { sessionId: created.address.session_id }
  }
  const delegationEditor = async input => {
    const runtime = ctx.get('kodeAgents'), creator = ctx.get('kodeSessionCreator'), registry = ctx.get('workspaceRegistry')
    if (!runtime || !creator) throw new Error('dsh 还在启动，请稍后再试')
    const [roster, currentRoles] = await Promise.all([
      backend.call(BOTS),
      readDelegationRoles(backend).catch(error => {
        if (error?.status === 404 || /unknown workbench document/.test(String(error?.message || ''))) {
          throw Object.assign(new Error(error?.message || '请更新 Kode 服务以使用委派职责。'), { status: 404 })
        }
        throw Object.assign(new Error(error?.message || '无法读取职责配置。'), {
          status: error?.status >= 400 && error?.status <= 599 ? error.status : 502,
        })
      }),
    ])
    const agents = offered(runtime)
    const agent = agents.find(row => row.id === input.agent_id) ?? agents.find(row => row.id === runtime.profiles.defaultProfileId) ?? agents[0]
    if (!agent) throw new Error('这台电脑的 dsh 里还没有可用的 Agent')
    const root = roster.root ?? roster.default_root
    if (!root) throw new Error('Kode 服务版本较旧，需要更新后才能使用对话配置职责')
    const workspace = join(root, '.builder')
    await mkdir(workspace, { recursive: true })
    if (registry && !(await registry.resolveByPath?.(workspace))) await registry.create?.(workspace, '创建伙伴')
    const profiles = runtime.profiles.list().filter(profile => runtime.hasRuntime(profile.type))
    const bots = Array.isArray(roster?.bots) ? roster.bots : []
    const task = await delegationEditorPrompt({
      profiles,
      bots,
      roles: currentRoles.roles,
      revision: currentRoles.revision,
    })
    const created = await creator.create({
      title: '配置委派职责', task, agent: agent.id, workspace,
      permission: 'read-only',
      idempotency_key: String(input.idempotency_key ?? '').slice(0, 160) || `delegation-editor-${Date.now()}`,
      initial_message_source: 'kode-bootstrap',
    })
    return { sessionId: created.address.session_id }
  }
  const mainConfig = async (bot, roster, { nameChanged = false, ceilingChanged = false, selectionChanged = false, injectPrompt = false, promptOnly = false, expectedSessionId } = {}) => {
    const row = await liveMainRow(ctx, bot, roster)
    if (expectedSessionId !== undefined && row?.sessionId !== expectedSessionId) throw new Error('伙伴的主对话已变更，请刷新后重试。')
    if (!row) {
      if (injectPrompt) throw new Error('没有可以同步的主对话，请开一个新对话。')
      return null
    }
    const sessionId = row.sessionId
    const controller = ctx.get('sessionController'), runtime = ctx.get('kodeAgents')
    const agent = agentFor(runtime, bot.backend_key)
    const liveAgent = ctx.get('agents')?.get?.(sessionId)
    const execution = sessionExecution(row, runtime?.profiles, liveAgent)
    const expectedModel = configuredModel(bot, runtime, agent)
    const wrongAgent = agent && execution.profile && execution.profile.id !== agent.id
    const wrongModel = expectedModel && execution.model && execution.model !== expectedModel
    const presets = ctx.get('permissionPresets'), mode = permissionMode(bot)
    const currentMode = (liveAgent && presets?.current?.(liveAgent.session)) ?? row.projections?.values?.permissions?.currentValue
    const resolveMain = async () => {
      const { agent: target, error } = await controller.resolveAgent(sessionId)
      if (error) throw new Error(error.message)
      return target
    }
    // The roster write can succeed before a runtime write fails. Also repair
    // observed drift, since a retry may no longer see a changed roster field.
    if (!promptOnly && presets && (ceilingChanged || injectPrompt || currentMode !== mode)) {
      const target = await resolveMain()
      if (presets.current?.(target.session) !== mode) presets.set(target.session, mode)
      await target.ctx.sessions.flush(target.session)
    }
    if (!promptOnly && (nameChanged || (row.projections?.values?.title ?? row.title) !== bot.name)) {
      await controller.rename({ sessionId, title: bot.name })
    }
    let switchedAgent = false
    if (!promptOnly && (selectionChanged || wrongAgent || wrongModel || (injectPrompt && !execution.profile))) {
      if (!agent || !runtime.selectConversation) throw new Error('此 Agent 暂不可用，请稍后重试。')
      await runtime.selectConversation({
        sessionId, profileId: agent.id, model: bot.model || undefined, ...(bot.reasoning_effort ? { reasoningEffort: bot.reasoning_effort } : {}),
      }, { allowAgentSwitch: true, resetModel: !bot.model })
      switchedAgent = true
    }
    if (!injectPrompt) return sessionId
    const settings = await botPromptSettings(roster, bot, voiceStore, connectorsStore)
    // Re-resolve in case selecting the profile promoted the session.
    const target = await resolveMain()
    const workspace = row.cwd ?? target.session.header.cwd
    const prompt = botPrompt(roster, bot, { ...settings, workspace })
    const hash = promptHash(prompt)
    const projection = target.ctx.sessionProjections?.stateOf?.(target.session, 'kodeBotMainPrompt')
    const applied = projection ? projection.applied : row.projections?.values?.kodeBotMainPrompt
    const home = roster.homes?.[bot.id]
    const inHome = Boolean(home && workspace && sameWorkspace(workspace, home))
    // After switching the conversation's Agent, evaluate rule-file capability
    // against the target `agent` rather than the pre-switch `execution.profile`.
    const sessionAgent = (!promptOnly && (switchedAgent || agent))
      ? agent
      : (sessionExecution(row, runtime?.profiles, target).profile ?? execution.profile ?? agent)
    const droppedRuleFileSupport = Boolean(
      switchedAgent && inHome && rulesSupported(execution.profile) && !rulesSupported(sessionAgent)
    )
    if (applied?.botId !== bot.id || applied.hash !== hash || droppedRuleFileSupport) {
      // In the bot home the rule files are rewritten first; Agents that load
      // project rule files are then only told to re-read AGENTS.md, while
       // Agents without rule-file support receive the full inline prompt.
      const rules = inHome ? (await ensureBotHome(ctx, roster, bot, { prompt })).rules : null
      const text = rules?.ready && rulesSupported(sessionAgent) ? CONFIG_RELOAD_NOTICE : [
        'Kode 已更新这个伙伴的配置。以下配置覆盖之前的角色、口吻和连接器说明；继续保留此前对话与任务。只需简短确认，本轮不要改文件、执行写操作或对外发消息。',
        prompt,
      ].join('\n\n')
      target.followup({
        id: randomUUID(),
        role: 'user', source: { kind: BOT_CONFIG_SYNC_SOURCE },
        content: [{ type: 'text', text }],
      })
      recordBotMainPrompt(target.session, { botId: bot.id, hash })
    }
    await target.ctx.sessions.flush(target.session)
    return sessionId
  }
  // Serialize profile edits and main-session replacements on this Host.
  const botChanges = new Map()
  const withBot = (id, operation) => {
    if (!id) return operation()
    const task = (botChanges.get(id)?.catch(() => {}) ?? Promise.resolve()).then(operation)
    botChanges.set(id, task)
    return task.finally(() => { if (botChanges.get(id) === task) botChanges.delete(id) })
  }
  const syncConfig = ({ bot_id: id, session_id: expectedSessionId }) => withBot(id, async () => {
    const roster = await backend.call(BOTS)
    const bot = roster.bots.find(row => row.id === id)
    if (bot?.main_session?.runtime !== 'dsh' || bot.main_session.session_id !== expectedSessionId) return { synced: false }
    const sessionId = await mainConfig(bot, roster, { injectPrompt: true, promptOnly: true, expectedSessionId })
    return { synced: Boolean(sessionId) }
  })
  mainConfigSync.set(backend, syncConfig)
  const saveBot = async input => {
    const rawExpected = input.expected_version ?? input.expectedVersion
    let expectedVersion
    if (rawExpected !== undefined && rawExpected !== null) {
      if (!Number.isSafeInteger(rawExpected) || rawExpected < 0) {
        throw Object.assign(new Error('缺少有效的伙伴配置版本。'), { status: 400 })
      }
      expectedVersion = rawExpected
    }
    const incoming = storedBot(input.bot)
    const currentRoster = incoming.id ? await backend.call(BOTS) : null
    const current = currentRoster?.bots?.find(row => row.id === incoming.id) ?? null
    if (expectedVersion !== undefined && Number.isSafeInteger(currentRoster?.revision) && currentRoster.revision !== expectedVersion) {
      throw Object.assign(new Error('伙伴配置已在别处更新，请重新加载后再保存。'), { status: 409, revision: currentRoster.revision })
    }
    if (current && current.evolution !== undefined && !Object.hasOwn(input.bot, 'evolution')) {
      incoming.evolution = current.evolution
    }
    // The Kode service can only check the shape of a partner's roles. What an
    // Agent currently advertises is known here, so an added or changed route
    // is refused before anything is saved.
    await assertChangedRoleRoutes(ctx.get('kodeAgents'), incoming.delegation?.roles ?? [], current?.delegation?.roles ?? [])
    const saved = await backend.call(BOTS, {
      action: 'upsert',
      bot: incoming,
      ...(expectedVersion !== undefined ? { expected_version: expectedVersion } : {}),
    })
    const id = saved.saved_id ?? incoming.id
    if (!id) throw new Error('伙伴已保存，但 Kode 服务未返回编号，请更新 Kode 后再修改它的配置。')
    if (current && saved.bots?.some(row => row.id === id)
      && !Object.hasOwn(input.bot, 'tone') && !Object.hasOwn(input.bot, 'tone_note')
      && isDeepStrictEqual(botBehavior(current), botBehavior(incoming))) {
      return { ...await view({ ...currentRoster, ...saved, revision: saved.revision ?? currentRoster.revision }, { cachedOnly: true }), saved_id: id }
    }
    // Tighten live permissions before any subsequent voice or workspace IO can fail.
    const roster = await backend.call(BOTS)
    const bot = roster.bots.find(row => row.id === id)
    if (!bot) throw new Error('这个伙伴已不存在')
    const nameChanged = Boolean(current && current.name !== bot.name)
    const ceilingChanged = Boolean(current && current.permission_ceiling !== bot.permission_ceiling)
    const selectionChanged = Boolean(current && (current.reasoning_effort !== bot.reasoning_effort || current.backend_key !== bot.backend_key || (current.model ?? null) !== (bot.model ?? null)))
    if (current) await mainConfig(bot, roster, { nameChanged, ceilingChanged, selectionChanged })
    if ('tone' in input.bot || 'tone_note' in input.bot) {
      await voiceStore.set(id, { tone: input.bot.tone, tone_note: input.bot.tone_note })
    }
    if (roster.homes?.[id]) await refreshHome(id)
    return { ...await viewAfterWrite(), saved_id: id }
  }
  /** Rewrite a bot's AGENTS.md / CLAUDE.md from the current roster, voice
   *  and connectors (re-read: a voice write changes the effective prompt). */
  const refreshHome = async id => {
    const roster = await backend.call(BOTS), bot = roster.bots.find(row => row.id === id)
    if (!bot) throw new Error('这个伙伴已不存在')
    const home = roster.homes?.[bot.id]
    if (!home) return ensureBotHome(ctx, roster, bot)
    const settings = await botPromptSettings(roster, bot, voiceStore, connectorsStore)
    return ensureBotHome(ctx, roster, bot, { prompt: botPrompt(roster, bot, { ...settings, workspace: home }) })
  }
  refreshBotHome = async botId => {
    if (!botId) return
    try {
      const roster = await backend.call(BOTS)
      if (!roster?.homes?.[botId] || !roster?.bots?.some(row => row.id === botId)) return
      await withBot(botId, () => refreshHome(botId))
    } catch (error) {
      ctx.logger?.warn?.('Kode partners: refreshing AGENTS.md for %s failed: %s', botId, error.message)
    }
  }
  const start = async input => {
    const roster = await backend.call(BOTS)
    const bot = roster.bots.find(row => row.id === input.id)
    if (!bot) throw new Error('这个伙伴已不存在')
    if (mainAliases(roster, ctx.get('kodeAgents'), bot).length) return reopenMainSession(ctx, backend, roster, bot, { activate: true })
    if (typeof input.message !== 'string' || !input.message.trim()) throw new Error('先写下要对伙伴说的第一句话')
    const settings = await botPromptSettings(roster, bot, voiceStore, connectorsStore)
    const created = await launchBot(ctx, roster, bot, {
      task: input.message,
      workspace: mainWorkspace(roster, bot),
      permission: permissionMode(bot),
      key: String(input.idempotency_key ?? '').slice(0, 160) || `bot-${bot.id}-${Date.now()}`,
      ...settings,
      main: true,
    })
    const sessionId = created.address.session_id
    await backend.call(BOTS, { action: 'set_main_session', id: bot.id, session: { runtime: 'dsh', session_id: sessionId } })
    invalidateDetails()
    return { sessionId }
  }
  const greet = async input => {
    const roster = await backend.call(BOTS)
    const bot = roster.bots.find(row => row.id === input.id)
    if (!bot) throw new Error('这个伙伴已不存在')
    if (!input.force && !input.fresh && mainAliases(roster, ctx.get('kodeAgents'), bot).length) {
      const recovered = await reopenMainSession(ctx, backend, roster, bot, { activate: true })
      invalidateDetails()
      return { ...recovered, alreadyStarted: true }
    }
    const [settings, watchData] = await Promise.all([
      botPromptSettings(roster, bot, voiceStore, connectorsStore),
      input.fresh ? null : backend.call(WATCHES).catch(() => null),
    ])
    // `/new` in the main conversation: the user already knows the bot.
    const task = input.fresh ? FRESH_MAIN_PROMPT : greetingPrompt(bot, { ...settings, watches: watchData?.watches ?? [], includeTone: false })
    const created = await launchBot(ctx, roster, bot, {
      task,
      workspace: mainWorkspace(roster, bot),
      permission: permissionMode(bot),
      key: String(input.idempotency_key ?? '').slice(0, 160) || `bot-greet-${bot.id}-${Date.now()}`,
      ...settings,
      main: true,
      initialMessageSource: 'kode-bootstrap',
    })
    const sessionId = created.address.session_id
    await backend.call(BOTS, { action: 'set_main_session', id: bot.id, session: { runtime: 'dsh', session_id: sessionId } })
    invalidateDetails()
    return { sessionId }
  }
  const greetings = new Map()
  const greetOnce = input => {
    if (input.force || input.fresh) return withBot(input.id, () => greet(input))
    const existing = greetings.get(input.id)
    if (existing) return existing
    const task = withBot(input.id, () => greet(input))
      .finally(() => greetings.delete(input.id))
    greetings.set(input.id, task)
    return task
  }
  const reloadSessions = async ({ botId, sessionIds, includeBotOwner = false }) => {
    const adapter = ctx.get('kodeAgents')?.adapter
    if (!adapter) return { closed: [], stale: [] }
    const ids = [...new Set([...(sessionIds ?? [])].filter(Boolean))]
    if (typeof adapter.invalidateExtensions === 'function') {
      const result = await adapter.invalidateExtensions({
        ...(includeBotOwner && botId ? { botIds: [botId] } : {}),
        ...(botId ? { catalogBotId: botId } : {}),
        sessionIds: ids,
      })
      return { closed: result?.closed ?? [], stale: result?.stale ?? [] }
    }
    const closed = [], stale = []
    for (const sid of ids) {
      const runtime = adapter.live?.get?.(sid)
      if (!runtime) continue
      if (adapter.busy?.has?.(sid)) {
        runtime.extensionsStale = true
        stale.push(sid)
      } else if (typeof adapter.closeSession === 'function') {
        await adapter.closeSession(sid)
        closed.push(sid)
      }
    }
    return { closed, stale }
  }
  const readOwnedBotState = async (roster, source) => {
    const controller = ctx.get('sessionController')
    const list = controller ? readSessionList(controller, undefined, { source }) : Promise.resolve(null)
    const [page, sessionLinks, watchData] = await Promise.all([
      list,
      readSessionTree(ctx, backend, list).catch(() => []),
      source === 'partners:sync-bot-sessions' ? backend.call(WATCHES).catch(() => null) : Promise.resolve(null),
    ])
    const sessions = page?.items ?? []
    const archived = new Set(ctx.get('workspaceRegistry')?.archivedSessionIds ?? [])
    const { bots } = botsView(roster, {
      runtime: ctx.get('kodeAgents'),
      sessions,
      sessionLinks,
      runs: watchData?.runs ?? [],
      archived,
      workspaces: [],
    })
    return { sessions, archived, bots }
  }
  const disposeWebhooks = ctx.webServer.register({ kind: 'prefix', path: '/api/kode/bot-webhooks', auth: 'anonymous', handler: async (req, res) => {
    await connectorsStore.handleWebhook(req, res)
  } })
  const disposeBots = ctx.webServer.register({ kind: 'exact', path: '/api/kode/bots', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') {
        const query = new URL(req.url, 'http://host').searchParams
        if (query.has('skillhub')) return send(res, 200, await skillhub(query, { fetcher }))
        if (query.get('skills') === 'local') return send(res, 200, { skills: await localSkills() })
        if (!query.has('watches')) return send(res, 200, await view(undefined, { waitForDetails: false }))
        // Long poll: Kode answers when watches or runs change (or after a while).
        const after = Number(query.get('after'))
        const hasAfter = Number.isSafeInteger(after) && after >= 0 && query.has('after')
        let watchResult = await backend.call(hasAfter ? `${WATCHES}?after=${after}` : WATCHES)
        if (!hasAfter && watchResult?.watches?.length) {
          const pruned = await connectorsStore.pruneOrphanWatches(watchResult.watches).catch(() => [])
          if (pruned.length) watchResult = await backend.call(WATCHES)
        }
        return send(res, 200, watchResult)
      }
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      let body = ''
      for await (const chunk of req) { body += chunk; if (body.length > 256 * 1024) return send(res, 413, { error: 'Request too large' }) }
      const input = JSON.parse(body)
      if (input?.action === 'resolve_workspace_path') {
        const raw = typeof input.path === 'string' ? input.path.trim() : ''
        const candidate = raw === '~' || raw.startsWith('~/') ? homedir() + raw.slice(1) : raw
        if (!isAbsolute(candidate) || /[\u0000-\u001f\u007f-\u009f]/.test(candidate)) {
          return send(res, 400, { error: 'Workspace must be an absolute path' })
        }
        const path = await realpath(candidate).catch(() => null)
        if (!path || !(await stat(path).catch(() => null))?.isDirectory()) {
          return send(res, 400, { error: 'Workspace directory unavailable' })
        }
        return send(res, 200, { path })
      }
      const rosterFields = ROSTER_FIELDS.get(input?.action)
      if (rosterFields) {
        if (input.action === 'upsert') {
          if (!input.bot || typeof input.bot !== 'object' || Array.isArray(input.bot)) throw new Error('bot must be an object')
          return send(res, 200, await withBot(input.bot.id, () => saveBot(input)))
        }
        const change = { action: input.action }
        for (const field of rosterFields) change[field] = input[field]
        if (change.quiet_hours && typeof change.quiet_hours === 'object') {
          const { start, end } = change.quiet_hours
          change.quiet_hours = { start, end }
        }
        return send(res, 200, await withBot(input.id, async () => {
          await backend.call(BOTS, change)
          if (input.action === 'mark_notifications_read' || input.action === 'set_pinned') {
            return view(undefined, { waitForDetails: false })
          }
          invalidateDetails()
          if (input.action === 'adopt') await ctx.get('kodeAgents')?.adapter?.invalidateExtensions?.()
          if (input.action === 'delete' && input.id) {
            await ctx.get('kodeAgents')?.adapter?.invalidateExtensions?.(input.id)
            await connectorsStore.removeForBot(input.id).catch(() => {})
            await voiceStore.remove(input.id)
          }
          return viewAfterWrite()
        }))
      }
      if (input?.action === 'home') {
        const roster = await backend.call(BOTS), bot = roster.bots.find(row => row.id === input.id)
        if (!bot) throw new Error('这个伙伴已不存在')
        return send(res, 200, await withBot(bot.id, () => refreshHome(bot.id)))
      }
      if (input?.action === 'start') return send(res, 200, await withBot(input.id, () => start(input)))
      if (input?.action === 'greet') return send(res, 200, await greetOnce(input))
      if (input?.action === 'open_for_notification') {
        return send(res, 200, await withBot(input.id, async () => {
          const roster = await backend.call(BOTS), bot = roster.bots.find(row => row.id === input.id)
          if (!bot) throw new Error('这个伙伴已不存在')
          if (bot.main_session) return reopenMainSession(ctx, backend, roster, bot)
          const key = typeof input.notification_id === 'string' && input.notification_id.length <= 160
            ? createHash('sha256').update(input.notification_id).digest('hex') : randomUUID()
          return greet({ id: bot.id, idempotency_key: `bot-notification-open-${key}` })
        }))
      }
      if (input?.action === 'sync_main') {
        return send(res, 200, await withBot(input.id, async () => {
          const roster = await backend.call(BOTS)
          const bot = roster.bots.find(row => row.id === input.id)
          if (!bot) throw new Error('这个伙伴已不存在')
          const sessionId = await mainConfig(bot, roster, { injectPrompt: true, expectedSessionId: input.session_id })
          let reload
          if (input.reload_process === true && sessionId) {
            reload = await reloadSessions({ botId: bot.id, sessionIds: [sessionId], includeBotOwner: false })
          }
          return {
            ...await viewAfterWrite(),
            sessionId,
            ...(reload ? { reloaded: reload.closed, stale: reload.stale } : {}),
          }
        }))
      }
      if (input?.action === 'sync_bot_sessions') {
        return send(res, 200, await withBot(input.id, async () => {
          const roster = await backend.call(BOTS)
          const bot = roster.bots.find(row => row.id === input.id)
          if (!bot) throw new Error('这个伙伴已不存在')
          const { archived, bots } = await readOwnedBotState(roster, 'partners:sync-bot-sessions')
          const botView = bots.find(row => row.id === bot.id)
          const activeSessionIds = new Set(
            (botView?.sessions ?? []).map(row => row.id).filter(id => id && !archived.has(id)),
          )
          const adapter = ctx.get('kodeAgents')?.adapter
          for (const [sid, runtime] of adapter?.live ?? []) {
            if (archived.has(sid)) continue
            const botCtx = runtime.profile?.botContext
              ?? ctx.get?.('agents')?.get?.(sid)?.session?.snapshotEvents?.().find(row => row.type === 'plugin:kode/bot-runtime')?.data
            if (botCtx?.botId === bot.id) activeSessionIds.add(sid)
          }
          // Only update config/prompt on the main session. Child, watch, and externally
          // triggered read-only sessions keep their existing permission ceiling fail-closed.
          const mainRow = await liveMainRow(ctx, bot, roster)
          if (input.session_id !== undefined && mainRow?.sessionId !== input.session_id) {
            throw new Error('伙伴的主对话已变更，请刷新后重试。')
          }
          let mainSessionId = mainRow?.sessionId ?? null
          if (mainRow) {
            mainSessionId = await mainConfig(bot, roster, {
              injectPrompt: input.inject_prompt !== false,
              expectedSessionId: input.session_id,
            })
            if (mainSessionId) activeSessionIds.add(mainSessionId)
          } else if (roster.homes?.[bot.id]) {
            await refreshHome(bot.id).catch(() => {})
          }
          const reload = input.reload_process !== false
            ? await reloadSessions({ botId: bot.id, sessionIds: activeSessionIds, includeBotOwner: true })
            : { closed: [], stale: [] }
          return {
            ...await viewAfterWrite(),
            sessionId: mainSessionId,
            syncedSessionIds: [...activeSessionIds],
            reloaded: reload.closed,
            stale: reload.stale,
          }
        }))
      }
      if (input?.action === 'restore_main') {
        return send(res, 200, await withBot(input.id, async () => {
          const roster = await backend.call(BOTS)
          const { sessions, bots } = await readOwnedBotState(roster, 'partners:restore-main')
          const bot = bots.find(row => row.id === input.id)
          if (!sessions.some(row => row.sessionId === input.session && !row.blank) || !bot?.sessions.some(row => row.id === input.session)) {
            throw new Error('只能选择此伙伴未归档的会话。')
          }
          await backend.call(BOTS, { action: 'set_main_session', id: bot.id, session: { runtime: 'dsh', session_id: input.session } })
          return { ...await viewAfterWrite(), sessionId: input.session }
        }))
      }
      if (input?.action === 'builder') return send(res, 200, await builder(input))
      if (input?.action === 'delegation_editor') {
        try {
          return send(res, 200, await delegationEditor(input))
        } catch (error) {
          if (error?.status && error.status !== 404 && error.status >= 400 && error.status <= 599) {
            return send(res, error.status, { error: error.message })
          }
          throw error
        }
      }
      if (input?.action === 'skill_install') {
        const skipped = await installSkill(input)
        return send(res, 200, { ...await viewAfterWrite(), ...(skipped.length ? { skipped } : {}) })
      }
      if (input?.action === 'skill_remove') { await dropSkill(input); return send(res, 200, await viewAfterWrite()) }
      if (input?.action === 'connector_upsert') {
        const roster = await backend.call(BOTS), bot = roster.bots.find(row => row.id === input.bot_id)
        if (!bot) throw new Error('这个伙伴已不存在')
        const botHome = bot.home ?? roster.homes?.[bot.id] ?? null
        const registry = ctx.get('workspaceRegistry')
        const candidateWorkspaces = registry?.list?.()?.length
          ? botWorkspaceCandidates(roster, registry.list(), ...(await workspaceFilters().then(f => [f.worktreeRoot, f.worktreeParents], () => [])))
          : []
        const connector = await connectorsStore.upsert(
          { ...bot, ...(botHome ? { home: botHome } : {}) },
          input.connector ?? input,
          { botHome, root: roster.root ?? roster.default_root ?? null, workspaces: candidateWorkspaces },
        )
        await refreshBotHome(bot.id)
        ctx.emit?.('kode/bot-connectors-changed', bot.id)
        if (connector?.type === 'mcp') await ctx.get('kodeAgents')?.refreshBotOverlays?.(bot.id)
        return send(res, 200, { ...await viewAfterWrite(), connector })
      }
      if (input?.action === 'connector_toggle') {
        const toggled = await connectorsStore.toggle(input.id, input.enabled)
        await refreshBotHome(toggled?.bot_id)
        ctx.emit?.('kode/bot-connectors-changed', toggled?.bot_id)
        if (toggled?.type === 'mcp' && toggled?.bot_id) await ctx.get('kodeAgents')?.refreshBotOverlays?.(toggled.bot_id)
        return send(res, 200, await viewAfterWrite())
      }
      if (input?.action === 'connector_delete') {
        const removed = await connectorsStore.remove(input.id)
        await refreshBotHome(removed?.bot_id)
        ctx.emit?.('kode/bot-connectors-changed', removed?.bot_id)
        if (removed?.type === 'mcp' && removed?.bot_id) await ctx.get('kodeAgents')?.refreshBotOverlays?.(removed.bot_id)
        return send(res, 200, await viewAfterWrite())
      }
      if (input?.action === 'connector_wecom_members') {
        const updated = await connectorsStore.updateWeComMembers(input.id, input)
        await refreshBotHome(updated?.bot_id)
        return send(res, 200, await viewAfterWrite())
      }
      if (input?.action === 'connector_rotate') {
        const rotated = await connectorsStore.rotateSecret(input.id)
        return send(res, 200, { ...await viewAfterWrite(), connector_id: rotated.id })
      }
      if (input?.action === 'connector_test') {
        const result = await connectorsStore.test(input.id)
        return send(res, 200, { ...result, ...await viewAfterWrite() })
      }
      if (TASK_ACTIONS.includes(input?.action)) {
        const { action, ...rest } = input
        const result = await backend.call(TASKS, { ...rest, action: action.slice('task_'.length) })
        if (action === 'task_approve' && result.task?.payload?.workspace_access) {
          await ctx.get('workspaceRegistry')?.refreshCatalog?.()
        }
        return send(res, 200, result)
      }
      if (input?.action === 'outbox_send') { await sendDraft(input); return send(res, 200, { sent: true }) }
      if (WATCH_ACTIONS.includes(input?.action)) return send(res, 200, await backend.call(WATCHES, { ...input, action: input.action.slice('watch_'.length) }))
      if (input?.action === 'forget') {
        return send(res, 200, await withBot(input.id, async () => {
          await backend.call(BOTS, { action: 'set_main_session', id: input.id, session: null })
          return viewAfterWrite()
        }))
      }
      return send(res, 400, { error: 'Unknown bot action' })
    } catch (error) {
      if (error.status === 404) return send(res, 503, { code: 'KODE_SERVICE_UPDATE_REQUIRED', error: 'Kode 服务版本较旧，需要更新并重启后才能使用伙伴。' })
      if (error.status === 409 || /configuration changed/.test(String(error.message ?? ''))) {
        return send(res, 409, {
          error: '伙伴配置已在别处更新，请重新加载后再保存。',
          ...(Number.isSafeInteger(error.revision) ? { revision: error.revision } : {}),
        })
      }
      return send(res, 400, { error: error.message })
    }
  } })
  return () => {
    if (activityHost?.sendDraft === sendDraft) delete activityHost.sendDraft
    if (mainConfigSync.get(backend) === syncConfig) mainConfigSync.delete(backend)
    disposeBots?.()
    disposeWebhooks?.()
  }
}
