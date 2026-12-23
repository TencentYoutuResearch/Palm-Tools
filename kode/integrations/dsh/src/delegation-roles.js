import { isDeepStrictEqual } from 'node:util'
import { profileRoute } from './agent-profiles.js'
import { resolveDefaultSelection } from './model-alias.js'
import { normalizeModelConfig } from './model-config.js'
import { admitHostRequest } from './host-admission.js'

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

async function validateSelections(ctx, backend, roles, previous) {
  const before = new Map(previous.map(role => [role.id, role]))
  const scans = new Map()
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
      continue
    }
    if (old && (!role.enabled || old.enabled) && old.profileId === role.profileId && old.model === role.model
      && old.reasoningEffort === role.reasoningEffort && old.fast === role.fast && isDeepStrictEqual(old.modelConfig, role.modelConfig)) continue
    const runtime = ctx.get('kodeAgents')
    if (!runtime) throw failure(503, 'Agent 服务暂不可用，请稍后重试。')
    const profile = runtime.profiles.list().find(item => item.id === role.profileId)
    if (!profile || !runtime.hasRuntime(profile.type)) throw failure(400, '该 Agent 配置已不可用，请重新选择。')
    if (!role.model) continue
    const key = JSON.stringify([profile.id, role.model])
    if (!scans.has(key)) scans.set(key, await runtime.adapter.listModels(profileRoute(profile.id), profile, role.model))
    const models = scans.get(key)
    try { resolveDefaultSelection(models, role, profile.defaultModel, { cursor: profile.type === 'cursor', exact: true }) }
    catch (error) { throw failure(400, error.message) }
  }
}

export function registerDelegationRolesApi(ctx, backend) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/delegation-roles', handler: async (req, res, peer) => {
    const send = (status, value) => {
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.setHeader('cache-control', 'no-store')
      res.end(JSON.stringify(value))
    }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted || admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    try {
      if (req.method === 'GET') return send(200, await readDelegationRoles(backend))
      if (req.method !== 'POST') return send(405, { error: 'GET or POST required' })
      if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { error: 'JSON body required' })
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += Buffer.byteLength(chunk)
        if (size > 512 * 1024) return send(413, { error: '职责配置过大。' })
        chunks.push(Buffer.from(chunk))
      }
      let input
      try { input = JSON.parse(Buffer.concat(chunks)) } catch { return send(400, { error: '请求内容不是有效的 JSON。' }) }
      if (!Number.isSafeInteger(input?.expectedRevision) || input.expectedRevision < 0) return send(400, { error: '缺少有效的配置版本。' })
      const roles = normalizeRoles(input.roles)
      const current = await readDelegationRoles(backend)
      if (current.revision !== input.expectedRevision) throw failure(409, '职责配置已更新，请重新加载后保存。')
      await validateSelections(ctx, backend, roles, current.roles)
      const saved = await backend.call(documentPath, { expected_revision: current.revision, value: { version: 1, roles } })
      return send(200, fromDocument(saved))
    } catch (error) {
      if (error.status === 409 || /configuration changed/.test(error.message)) return send(409, { error: '职责配置已更新，请重新加载后保存。' })
      if (error.status === 404 || /unknown workbench document/.test(error.message)) return send(503, { error: '请更新 Kode 服务以使用委派职责。' })
      return send(error.status >= 400 && error.status <= 599 ? error.status : 502, { error: error.message })
    }
  } })
}
