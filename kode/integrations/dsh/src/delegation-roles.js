import { isDeepStrictEqual } from 'node:util'
import { profileRoute } from './agent-profiles.js'
import { resolveDefaultSelection } from './model-alias.js'
import { normalizeModelConfig } from './model-config.js'
import { admitHostRequest } from './host-admission.js'
import { BackendDocument } from './backend-state.js'

const documentPath = '/api/v1/messaging/workbench/documents/delegation-roles'
const botsPath = '/api/v1/messaging/workbench/bots'
const validId = /^[a-zA-Z0-9._:-]{1,160}$/
const roleFields = new Set([
  'id', 'name', 'description',
  'targetKind', 'profileId', 'model', 'reasoningEffort', 'fast', 'modelConfig',
  'botId', 'botSessionMode',
  'enabled', 'permissionCeiling', 'readOnly', 'maxDepth', 'maxChildren',
])
const failure = (status, message) => Object.assign(new Error(message), { status })

function fromDocument(doc) {
  if (doc?.revision === 0 && doc.value === null) return { revision: 0, roles: [] }
  if (!Number.isSafeInteger(doc?.revision) || doc.revision < 0 || doc.value?.version !== 1 || !Array.isArray(doc.value.roles)) throw failure(502, '无法读取职责配置。')
  return { revision: doc.revision, roles: doc.value.roles }
}

export async function readDelegationRoles(backend) {
  return fromDocument(await backend.call(documentPath))
}

export function roleGovernance({ permissionCeiling, readOnly, maxDepth, maxChildren }) {
  const governance = {}
  if (permissionCeiling !== undefined) {
    if (!['plan', 'default', 'acceptEdits', 'bypassPermissions'].includes(permissionCeiling)) throw failure(400, 'Invalid role permissionCeiling')
    governance.permissionCeiling = permissionCeiling
  }
  if (readOnly !== undefined) {
    if (typeof readOnly !== 'boolean') throw failure(400, 'Invalid role readOnly')
    governance.readOnly = readOnly
  }
  for (const [key, value, limit] of [['maxDepth', maxDepth, 8], ['maxChildren', maxChildren, 64]]) {
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 1 || value > limit) throw failure(400, `Invalid role ${key}`)
    governance[key] = value
  }
  return governance
}

/** Only published fields enter a model's context. Profiles can contain private configuration. */
export function catalogDelegationRoles(roles, profiles, { bots = null, ownerBotId = null } = {}) {
  const names = new Map(profiles.map(profile => [profile.id, profile.name]))
  const botMap = Array.isArray(bots) ? new Map(bots.map(bot => [bot.id, bot])) : null
  const result = []
  for (const role of roles) {
    if (!role?.enabled) continue
    const targetKind = role.targetKind ?? role.target_kind ?? 'agent'
    if (targetKind === 'bot') {
      const botId = role.botId ?? role.bot_id
      if (typeof botId !== 'string' || !validId.test(botId)) continue
      const botSessionMode = role.botSessionMode ?? role.bot_session_mode ?? 'child'
      let botName = role.bot_name
      let botStatus = role.bot_status
      if (botMap) {
        const target = botMap.get(botId)
        const isSelf = Boolean(ownerBotId && ownerBotId === botId)
        botStatus = !isSelf && target ? 'available' : 'unavailable'
        botName = target?.name ?? botName
      } else {
        botStatus = botStatus === 'available' ? 'available' : 'unavailable'
      }
      result.push({
        id: role.id,
        name: role.name,
        description: role.description,
        target_kind: 'bot',
        bot_id: botId,
        ...(botName ? { bot_name: botName } : {}),
        bot_session_mode: botSessionMode === 'main' ? 'main' : 'child',
        bot_status: botStatus,
        ...roleGovernance(role),
      })
      continue
    }
    if (!names.has(role.profileId)) continue
    const { id, name, description, profileId, ...selection } = role
    result.push({
      id, name, description,
      target_kind: 'agent',
      profileId,
      agent: names.get(profileId),
      ...roleSelection(selection),
    })
  }
  return result
}

// The same whitelist applies to saved roles and incoming SSH snapshots.
export function roleSelection({ model, reasoningEffort, fast, modelConfig, permissionCeiling, readOnly, maxDepth, maxChildren }) {
  if (!model && (reasoningEffort !== undefined || fast !== undefined || modelConfig !== undefined)) throw failure(400, '指定模型参数前请选择模型。')
  if (fast !== undefined && typeof fast !== 'boolean') throw failure(400, 'Fast 必须是布尔值。')
  const selection = { ...(model ? { model } : {}), ...(reasoningEffort ? { reasoningEffort } : {}), ...(fast !== undefined ? { fast } : {}) }
  if (modelConfig !== undefined) {
    try { selection.modelConfig = normalizeModelConfig(modelConfig) }
    catch (error) { throw failure(400, error.message) }
  }
  return { ...selection, ...roleGovernance({ permissionCeiling, readOnly, maxDepth, maxChildren }) }
}

export function normalizeRoles(rows, { ownerBotId = null } = {}) {
  if (!Array.isArray(rows) || rows.length > 64) throw failure(400, '最多可设置 64 项职责。')
  const ids = new Set()
  const requiredText = (raw, max, label, multiline = false) => {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (!value || [...value].length > max) throw failure(400, `${label}须为 1 至 ${max} 个字符。`)
    const plainText = multiline ? value.replace(/[\n\r\t]/g, '') : value
    if (/\p{Cc}/u.test(plainText)) throw failure(400, `${label}包含无效控制字符。`)
    return value
  }
  return rows.map(role => {
    if (!role || typeof role !== 'object') throw failure(400, '职责字段无效。')
    if ('fallback' in role) throw failure(400, '委派职责不支持 fallback 回退字段。')
    if (Object.keys(role).some(key => !roleFields.has(key))) throw failure(400, '职责字段无效。')
    const { id, enabled } = role
    if (typeof id !== 'string' || !validId.test(id) || ids.has(id)) throw failure(400, '职责标识无效或重复。')
    if (typeof enabled !== 'boolean') throw failure(400, '职责开关无效。')
    if (role.targetKind !== undefined && role.targetKind !== 'agent' && role.targetKind !== 'bot') {
      throw failure(400, 'targetKind 必须是 agent 或 bot。')
    }
    const targetKind = role.targetKind ?? 'agent'
    ids.add(id)
    const name = requiredText(role.name, 80, '职责名称'), description = requiredText(role.description, 1000, '职责描述', true)
    if (targetKind === 'bot') {
      if (typeof role.botId !== 'string' || !validId.test(role.botId)) {
        throw failure(400, '伙伴委派职责必须指定有效的 botId。')
      }
      if (ownerBotId && role.botId === ownerBotId) {
        throw failure(400, `不能将职责委派给当前伙伴自身（ERR_SELF_DELEGATION）。`)
      }
      if (role.botSessionMode !== undefined && role.botSessionMode !== 'child' && role.botSessionMode !== 'main') {
        throw failure(400, 'botSessionMode 必须是 child 或 main。')
      }
      return {
        id, name, description,
        targetKind: 'bot',
        botId: role.botId,
        botSessionMode: role.botSessionMode ?? 'child',
        enabled,
        ...roleGovernance(role),
      }
    }
    const { profileId } = role
    if (typeof profileId !== 'string' || !validId.test(profileId)) throw failure(400, 'Agent 或职责开关无效。')
    const model = role.model === undefined ? undefined : requiredText(role.model, 256, '模型')
    const reasoningEffort = role.reasoningEffort === undefined ? undefined : requiredText(role.reasoningEffort, 64, '推理强度')
    return {
      id, name, description,
      ...(role.targetKind === 'agent' ? { targetKind: 'agent' } : {}),
      profileId, enabled,
      ...roleSelection({ ...role, model, reasoningEffort }),
    }
  })
}

/** Whether a role still names the Agent, model and options it was saved with. */
const sameRoute = (role, old) => Boolean(old) && old.profileId === role.profileId && old.model === role.model
  && old.reasoningEffort === role.reasoningEffort && old.fast === role.fast && isDeepStrictEqual(old.modelConfig, role.modelConfig)

/** Check one saved Agent route against what its Agent advertises right now.
 *  Every path that saves a route for later use goes through here, so a role
 *  can never be pinned to a model or reasoning effort the Agent does not
 *  publish. Dispatch keeps rejecting such a route; it never falls back. */
export async function assertRoleRoute(runtime, role, { fresh = true } = {}) {
  const profile = runtime.profiles.list().find(item => item.id === role.profileId)
  if (!profile || !runtime.hasRuntime(profile.type)) throw failure(400, '该 Agent 配置已不可用，请重新选择。')
  if (!role.model) return
  let models
  if (fresh) {
    try { models = await runtime.adapter.freshModels(profileRoute(profile.id), profile, role.model) }
    catch (error) {
      throw failure(503, `暂时无法读取「${profile.name}」当前公布的模型目录，未保存所选模型，请稍后重试。${error.message ? `（${error.message}）` : ''}`)
    }
  } else models = await runtime.adapter.listModels(profileRoute(profile.id), profile, role.model, true)
  try { resolveDefaultSelection(models, role, profile.defaultModel, { cursor: profile.type === 'cursor', exact: true }) }
  catch (error) { throw failure(400, error.message) }
}

/** Only an added or changed route is checked on save, so one stale role never
 *  blocks editing another. Roles that went stale afterwards are reported by
 *  the Host audit instead (see delegation-route-audit.js). */
export async function assertChangedRoleRoutes(runtime, roles, previous = []) {
  const before = new Map(previous.map(role => [role.id, role]))
  let runtimeChecked = false
  for (const role of roles) {
    // Keeping a role disabled, or one that was already enabled, is not a new
    // commitment to its route; enabling or editing it is.
    const old = before.get(role.id)
    if ((role.targetKind ?? 'agent') === 'bot' || (old && (!role.enabled || old.enabled) && sameRoute(role, old))) continue
    if (!runtimeChecked) {
      if (!runtime) throw failure(503, 'Agent 服务暂不可用，请稍后重试。')
      runtimeChecked = true
    }
    await assertRoleRoute(runtime, role)
  }
}

async function validateSelections(ctx, backend, roles, previous) {
  const before = new Map(previous.map(role => [role.id, role]))
  let botsPromise
  const loadBots = () => {
    botsPromise ??= backend.call(botsPath).then(roster => Array.isArray(roster?.bots) ? roster.bots : [])
    return botsPromise
  }
  for (const role of roles) {
    const old = before.get(role.id)
    if ((role.targetKind ?? 'agent') === 'bot') {
      const disablingExisting = Boolean(old && !role.enabled && old.targetKind === 'bot' && old.botId === role.botId)
      if (disablingExisting) continue
      const bots = await loadBots()
      if (!bots.some(bot => bot.id === role.botId)) {
        throw failure(400, `目标伙伴「${role.botId}」已删除或不可用（ERR_BOT_UNAVAILABLE）。`)
      }
    }
  }
  await assertChangedRoleRoutes(ctx.get('kodeAgents'), roles, previous)
}

/** Everything on this Host that names an Agent route a later dispatch will
 *  reuse: the owner's roles, each partner's own roles, and the routes pinned
 *  for forwarded or unsubmitted creations. */
async function pinnedRoutes(backend) {
  const routes = [], unreadable = []
  const take = (source, role, extra = {}) => {
    if (role?.profileId && (source === 'pinned' || role.enabled !== false)) routes.push({ source, role, ...extra })
  }
  try { for (const role of (await readDelegationRoles(backend)).roles) take('global', role) }
  catch (error) { unreadable.push({ source: 'global', reason: error.message }) }
  try {
    const roster = await backend.call(botsPath)
    for (const bot of Array.isArray(roster?.bots) ? roster.bots : []) {
      if (bot?.delegation?.enabled === false) continue
      for (const role of bot.delegation.roles ?? []) take('bot', role, { botId: bot.id, botName: bot.name })
    }
  } catch (error) { unreadable.push({ source: 'bot', reason: error.message }) }
  try {
    const index = await new BackendDocument(backend, 'session-index').read()
    for (const [key, entry] of Object.entries(index?.forwardedRoleRoutes ?? {})) take('pinned', entry?.role, { key })
    for (const [key, entry] of Object.entries(index?.creations ?? {})) if (entry?.stage === 'prepared') take('pinned', entry.role, { key })
  } catch (error) { unreadable.push({ source: 'pinned', reason: error.message }) }
  return { routes, unreadable }
}

/** Re-check every saved or pinned route against its Agent's current catalog.
 *  Nothing is modified: each route that can no longer start is reported with
 *  the reason, so the settings page can mark it and its partner can be told.
 *  Identical routes are checked once. */
export async function auditDelegationRoutes(ctx, backend) {
  const { routes, unreadable } = await pinnedRoutes(backend)
  const runtime = ctx.get('kodeAgents'), checks = new Map(), issues = []
  // Without the Agent runtime nothing can be confirmed; the audit runs again
  // once a catalog arrives rather than reporting every route as broken.
  if (!runtime) return { checkedAt: Date.now(), routes: 0, issues: unreadable.map(({ source, reason }) => ({ source, problem: 'source_unreadable', message: reason })) }
  for (const { source, role, botId, botName, key } of routes) {
    const route = JSON.stringify([role.profileId, role.model ?? '', role.reasoningEffort ?? '', role.fast ?? '', role.modelConfig ?? null])
    if (!checks.has(route)) checks.set(route, assertRoleRoute(runtime, role, { fresh: false }).then(() => null, error => error))
    const error = await checks.get(route)
    if (!error) continue
    const message = error.message, profile = runtime.profiles.list().find(item => item.id === role.profileId)
    const problem = !profile || !runtime.hasRuntime(profile.type) ? 'agent_unavailable'
      : /未公布该推理强度/.test(message) ? 'effort_unpublished'
      : /未公布该模型|no longer advertised/.test(message) ? 'model_unknown'
      : error.status === 400 ? 'option_unavailable' : 'catalog_unavailable'
    issues.push({
      source, role_id: role.id, role_name: role.name ?? null, profile_id: role.profileId,
      agent: profile?.name ?? role.profileId, model: role.model ?? '', reasoning_effort: role.reasoningEffort ?? null,
      problem, message,
      ...(botId ? { bot_id: botId } : {}), ...(botName ? { bot_name: botName } : {}), ...(key ? { key } : {}),
    })
  }
  for (const { source, reason } of unreadable) issues.push({ source, problem: 'source_unreadable', message: reason })
  return { checkedAt: Date.now(), routes: checks.size, issues }
}

export function registerDelegationRolesApi(ctx, backend) {
  const send = (res, status, value) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(value))
  }
  const roles = ctx.webServer.register({ kind: 'exact', path: '/api/kode/delegation-roles', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') return send(res, 200, await readDelegationRoles(backend))
      if (req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(res, 415, { error: 'JSON body required' })
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk)
        if (size > 512 * 1024) return send(res, 413, { error: '职责配置过大。' })
        chunks.push(Buffer.from(chunk))
      }
      let input
      try { input = JSON.parse(Buffer.concat(chunks)) } catch { return send(res, 400, { error: '请求内容不是有效的 JSON。' }) }
      if (!Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0) return send(res, 400, { error: '缺少有效的配置版本。' })
      const roles = normalizeRoles(input.roles)
      const current = await readDelegationRoles(backend)
      if (current.revision !== input.expectedRevision) throw failure(409, '职责配置已更新，请重新加载后保存。')
      await validateSelections(ctx, backend, roles, current.roles)
      const saved = await backend.call(documentPath, { expected_revision: current.revision, value: { version: 1, roles } })
      return send(res, 200, fromDocument(saved))
    } catch (error) {
      if (error.status === 409 || /configuration changed/.test(error.message)) return send(res, 409, { error: '职责配置已更新，请重新加载后保存。' })
      if (error.status === 404 || /unknown workbench document/.test(error.message)) return send(res, 503, { error: '请更新 Kode 服务以使用委派职责。' })
      return send(res, error.status >= 400 && error.status <= 599 ? error.status : 502, { error: error.message })
    }
  } })
  // The latest route audit, read by the settings page to mark roles that can
  // no longer start. GET returns the last pass; POST runs one now, which the
  // page does after saving a role so a repaired route loses its mark.
  const audit = ctx.webServer.register({ kind: 'exact', path: '/api/kode/delegation-roles/audit', handler: async (req, res, peer) => {
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(res, 403, { error: 'Host owner required' })
    if (req.method !== 'GET' && req.method !== 'POST') return send(res, 405, { error: 'GET or POST required' })
    const service = ctx.get('kodeDelegationRouteAudit')
    try {
      const result = req.method === 'POST' ? await service?.run() : service?.last
      return send(res, 200, result ?? { checkedAt: null, routes: 0, issues: [] })
    } catch (error) { return send(res, 502, { error: error.message }) }
  } })
  return () => { roles(); audit() }
}
