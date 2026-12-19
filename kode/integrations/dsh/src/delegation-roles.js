import { isDeepStrictEqual } from 'node:util'
import { profileRoute } from './agent-profiles.js'
import { resolveDefaultSelection } from './model-alias.js'
import { normalizeModelConfig } from './model-config.js'
import { admitHostRequest } from './host-admission.js'

const documentPath = '/api/v1/messaging/workbench/documents/delegation-roles'
const validId = /^[a-zA-Z0-9._:-]{1,160}$/
const roleFields = new Set(['id', 'name', 'description', 'profileId', 'model', 'reasoningEffort', 'fast', 'modelConfig', 'enabled', 'permissionCeiling', 'readOnly', 'maxDepth', 'maxChildren'])
const failure = (status, message) => Object.assign(new Error(message), { status })

function fromDocument(doc) {
  if (doc?.revision === 0 && doc.value === null) return { revision: 0, roles: [] }
  if (!Number.isSafeInteger(doc?.revision) || doc.revision < 0 || doc.value?.version !== 1 || !Array.isArray(doc.value.roles)) throw failure(502, '无法读取职责配置。')
  return { revision: doc.revision, roles: doc.value.roles }
}

export async function readDelegationRoles(backend) {
  return fromDocument(await backend.call(documentPath))
}

/** Only published fields enter a model's context. Profiles can contain private configuration. */
export function catalogDelegationRoles(roles, profiles) {
  const names = new Map(profiles.map(profile => [profile.id, profile.name]))
  return roles.filter(role => role.enabled && names.has(role.profileId)).map(({ id, name, description, profileId, ...selection }) => ({
    id, name, description, profileId, agent: names.get(profileId), ...roleSelection(selection),
  }))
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
  if (permissionCeiling !== undefined) {
    if (!['plan', 'default', 'acceptEdits', 'bypassPermissions'].includes(permissionCeiling)) throw failure(400, 'Invalid role permissionCeiling')
    selection.permissionCeiling = permissionCeiling
  }
  if (readOnly !== undefined) {
    if (typeof readOnly !== 'boolean') throw failure(400, 'Invalid role readOnly')
    selection.readOnly = readOnly
  }
  for (const [key, value, limit] of [['maxDepth', maxDepth, 8], ['maxChildren', maxChildren, 64]]) {
    if (value === undefined) continue
    if (!Number.isInteger(value) || value < 1 || value > limit) throw failure(400, `Invalid role ${key}`)
    selection[key] = value
  }
  return selection
}

function normalizeRoles(rows) {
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
    if (!role || typeof role !== 'object' || Object.keys(role).some(key => !roleFields.has(key))) throw failure(400, '职责字段无效。')
    const { id, profileId, enabled } = role
    if (typeof id !== 'string' || !validId.test(id) || ids.has(id)) throw failure(400, '职责标识无效或重复。')
    if (typeof profileId !== 'string' || !validId.test(profileId) || typeof enabled !== 'boolean') throw failure(400, 'Agent 或职责开关无效。')
    ids.add(id)
    const name = requiredText(role.name, 80, '职责名称'), description = requiredText(role.description, 1000, '职责描述', true)
    const model = role.model === undefined ? undefined : requiredText(role.model, 256, '模型')
    const reasoningEffort = role.reasoningEffort === undefined ? undefined : requiredText(role.reasoningEffort, 64, '推理强度')
    return { id, name, description, profileId, enabled, ...roleSelection({ ...role, model, reasoningEffort }) }
  })
}

async function validateSelections(ctx, roles, previous) {
  const before = new Map(previous.map(role => [role.id, role]))
  const scans = new Map()
  for (const role of roles) {
    const old = before.get(role.id)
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
      await validateSelections(ctx, roles, current.roles)
      const saved = await backend.call(documentPath, { expected_revision: current.revision, value: { version: 1, roles } })
      return send(200, fromDocument(saved))
    } catch (error) {
      if (error.status === 409 || /configuration changed/.test(error.message)) return send(409, { error: '职责配置已更新，请重新加载后保存。' })
      if (error.status === 404 || /unknown workbench document/.test(error.message)) return send(503, { error: '请更新 Kode 服务以使用委派职责。' })
      return send(error.status >= 400 && error.status <= 599 ? error.status : 502, { error: error.message })
    }
  } })
}
