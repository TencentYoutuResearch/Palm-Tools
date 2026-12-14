import { readSessionList } from './session-list-read.js'
import { admitHostRequest } from './host-admission.js'
import { profileRoute } from './agent-profiles.js'
/** Read-only, owner-authenticated name directory; backend credentials stay on the Host. */
export function registerMessagingApi(ctx, client, nodeId) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/sessions', handler: async (req, res, peer) => {
    const json = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) return json(admitted.rejection, { error: 'authentication required' })
    if (admitted.peer.principal.kind !== 'owner') return json(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return json(405, { error: 'GET required' })
    try {
      const directory = await client.call('/api/v1/messaging/sessions')
      json(200, { nodeId, sessions: directory.sessions.map(({ address, title, online }) => ({ address, title, online })) })
    } catch { json(502, { error: '暂时无法读取会话名称' }) }
  } })
}

/** Parent/child links between conversations, for the child-session pill. */
export function registerSessionTreeApi(ctx, client) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/session-tree', handler: async (req, res, peer) => {
    const json = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) return json(admitted.rejection, { error: 'authentication required' })
    if (admitted.peer.principal.kind !== 'owner') return json(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return json(405, { error: 'GET required' })
    try {
      json(200, { links: await readSessionTree(ctx, client) })
    } catch { json(502, { error: '暂时无法读取子会话' }) }
  } })
}

const isChildLink = row => typeof row?.parent === 'string' && ['helper', 'subtask', 'watch'].includes(row.kind)

export async function readSessionTree(ctx, client, directoryRead) {
  const document = await client.call('/api/v1/messaging/workbench/documents/session-tree')
  if (!Object.values(document?.value?.links ?? {}).some(isChildLink)) return []
  const controller = ctx.get?.('sessionController')
  const [directory, runtimeSnapshot, workspaces] = await Promise.all([
    directoryRead ?? (controller?.list ? readSessionList(controller).catch(() => null) : null),
    client.call('/api/v1/messaging/runtime/sessions').catch(() => null),
    // The runtime snapshot omits archived children; the archive index still has their aliases.
    client.call('/api/v1/messaging/workbench/documents/workspaces').catch(() => null),
  ])
  return sessionTreeLinks(document.value, {
    controllerItems: directory?.items ?? [],
    agents: ctx.get?.('agents'),
    profiles: ctx.get?.('kodeAgents')?.profiles,
    runtimeSessions: runtimeSnapshot?.sessions ?? [],
    archivedIds: workspaces?.value?.global?.archivedSessionIds ?? [],
  })
}

function nonempty(...values) {
  return values.find(value => typeof value === 'string' && value.trim()) ?? null
}

export function sessionExecution(item, profiles, liveAgent, runtimeSession) {
  const state = item?.projections?.values?.modelSelection
  const selection = liveAgent?.model?.current?.() ?? state?.pending ?? state?.next ?? state?.lastUsed
  const sessionId = item?.sessionId ?? liveAgent?.id ?? (runtimeSession?.runtime === 'dsh' ? runtimeSession.runtime_session_id : undefined)
  const profile = (sessionId && profiles?.binding?.(sessionId)?.profile)
    ?? (selection?.provider && profiles?.list?.().find(row => profileRoute(row.id) === selection.provider))
  return {
    profile,
    agent: nonempty(profile?.name, profile?.type, item?.agent?.name, item?.agent?.type, item?.agent,
      runtimeSession?.agent, runtimeSession?.backend_key),
    agentType: nonempty(profile?.type, item?.agent?.type, runtimeSession?.agent_type),
    model: nonempty(selection?.model, item?.model, runtimeSession?.model),
  }
}

function hasQueuedMessages(agent, item) {
  if (agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length) return true
  const values = item?.projections?.values
  return ['inbox', 'kodeInbox'].some(key => Object.values(values?.[key] ?? {}).some(queue => Array.isArray(queue) && queue.length > 0))
}

function hasActiveQuestion(item) {
  const active = item?.projections?.values?.userQuestions?.questions?.active
  return Array.isArray(active) && active.some(question => question?.state && question.state !== 'answered' && question.state !== 'cancelled')
}

export function sessionTreeLinks(value, { controllerItems = [], agents, profiles, runtimeSessions = [], archivedIds = [] } = {}) {
  const archived = new Set(archivedIds)
  const itemsById = new Map()
  const dshIdByAlias = new Map()
  const addDshAlias = (key, id) => {
    if (!key || key === id) return
    const existing = dshIdByAlias.get(key)
    if (!existing || (archived.has(existing) && !archived.has(id))) dshIdByAlias.set(key, id)
  }
  for (const item of controllerItems) {
    if (!item?.sessionId) continue
    itemsById.set(item.sessionId, item)
    dshIdByAlias.set(item.sessionId, item.sessionId)
    for (const key of [profiles?.binding?.(item.sessionId)?.threadId, item.nativeThreadId, item.sessionUuid]) addDshAlias(key, item.sessionId)
  }
  const runtimeByKey = new Map()
  const runtimeById = new Map()
  const keysByRuntime = new Map()
  for (const session of runtimeSessions) {
    if (!session) continue
    if (session.id != null) runtimeById.set(String(session.id), session)
    const principal = session.runtime === 'gui' && session.id != null ? 'kode:runtime:gui:' + session.id : null
    const backend = nonempty(session.backend_key)?.replace(/^gui:/, '')
    const nativePrincipal = backend && session.session_uuid ? `kode:${backend}:${session.session_uuid}` : null
    const keys = [session.runtime_session_id, session.session_uuid, session.native_thread_id, principal, nativePrincipal]
      .filter(key => typeof key === 'string' && key)
    keysByRuntime.set(session, keys)
    for (const key of keys) runtimeByKey.set(key, session)
    if (session.runtime === 'dsh' && session.runtime_session_id) {
      for (const key of [session.session_uuid, session.native_thread_id, session.id == null ? undefined : String(session.id)]) addDshAlias(key, session.runtime_session_id)
    }
  }
  // GUI principals can still refer to a thread that has been handed to DSH.
  for (const [session, keys] of keysByRuntime) {
    if (session.runtime !== 'gui') continue
    const dsh = [session.native_thread_id, session.session_uuid].map(key => dshIdByAlias.get(key)).find(id => id && !archived.has(id))
    if (dsh) for (const key of keys) addDshAlias(key, dsh)
  }
  const links = Object.entries(value?.links ?? {}).filter(([, row]) => isChildLink(row))
  // Follow references to the same GUI child even when a grandchild uses a
  // different alias. Keep the child key already recorded in the tree.
  const guiChildKeys = new Map()
  for (const [key, row] of links) {
    const rt = runtimeByKey.get(key) ?? runtimeById.get(String(row.child_id ?? key))
    if (rt?.runtime === 'gui' && (!guiChildKeys.has(rt) || key === `kode:runtime:gui:${rt.id}`)) guiChildKeys.set(rt, key)
  }
  const resolveKey = (key, rt) => dshIdByAlias.get(key)
    ?? (rt?.runtime === 'dsh' ? rt.runtime_session_id : guiChildKeys.get(rt)) ?? key
  return links
    .map(([rawChild, row]) => {
      const childRuntime = runtimeByKey.get(rawChild) ?? runtimeById.get(String(row.child_id ?? rawChild))
      const child = resolveKey(rawChild, childRuntime)
      const rt = runtimeByKey.get(child) ?? childRuntime
      const projectedParent = dshIdByAlias.get(String(rt?.parent_session_id))
      const parentRuntime = runtimeByKey.get(row.parent) ?? runtimeById.get(String(row.parent_id ?? row.parent))
      const parent = projectedParent && projectedParent !== child ? projectedParent : resolveKey(row.parent, parentRuntime)
      const recentFloor = rt?.child_recent_floor ?? (runtimeByKey.get(parent) ?? parentRuntime)?.recent_turn_floor
      const item = itemsById.get(child)
      const agent = agents?.get?.(child)
      const execution = sessionExecution(item, profiles, agent, rt)
      const hasContext = Boolean(item || agent || rt)
      let status
      if (hasContext) {
        const waiting = Boolean(rt?.attention || rt?.status === 'waiting' || hasActiveQuestion(item))
        const running = Boolean(
          agent?.status === 'running'
          || item?.running === true
          || hasQueuedMessages(agent, item)
          || rt?.status === 'busy'
          || rt?.status === 'starting'
        )
        status = waiting ? 'waiting' : running ? 'busy' : (rt?.status === 'failed' || rt?.status === 'error') ? 'failed' : 'idle'
      }
      const liveTitle = item?.projections?.values?.title || rt?.title
      const agentType = execution.agentType ?? nonempty(row.agent_type)
      return {
        child,
        parent,
        kind: row.kind,
        title: (typeof liveTitle === 'string' && liveTitle.trim()) ? liveTitle : row.title,
        agent: execution.agent ?? nonempty(row.agent),
        ...(agentType && { agent_type: agentType }),
        model: execution.model ?? nonempty(row.model),
        created: row.created,
        ...(status ? { status } : {}),
        ...(Number.isFinite(item?.updatedAt) ? { updated_at: item.updatedAt } : {}),
        // Shared child-session view, projected by the bridge from the durable
        // runtime log. `created` is only the link time, never a start time.
        ...(Number.isFinite(rt?.child_started_at) ? { started_at: rt.child_started_at } : {}),
        ...(Number.isFinite(rt?.child_last_active_at) ? { last_active_at: rt.child_last_active_at } : {}),
        ...(Number.isFinite(recentFloor) ? { recent_floor: recentFloor } : {}),
        ...(rt?.child_archived === true || archived.has(child) || archived.has(rawChild) ? { archived: true } : {}),
      }
    })
}

/** Backfill display names for previously registered, inactive sessions without resuming them. */
export async function syncSessionTitles(controller, client, ownedIds, signal) {
  if (!controller.list) return
  const { items } = await readSessionList(controller, signal)
  for (const session of items) {
    signal?.throwIfAborted()
    const title = session.projections?.values?.title
    if (!ownedIds.has(session.sessionId) || typeof title !== 'string' || !title.trim()) continue
    await client.call(`/api/v1/messaging/sessions/${encodeURIComponent(session.sessionId)}/title`, { title }, signal)
  }
}
