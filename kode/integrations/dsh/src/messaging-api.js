import { readSessionList } from './session-list-read.js'
import { admitHostRequest } from './host-admission.js'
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
      const document = await client.call('/api/v1/messaging/workbench/documents/session-tree')
      const hasLinks = Object.values(document?.value?.links ?? {}).some(
        row => typeof row?.parent === 'string' && ['helper', 'subtask', 'watch'].includes(row?.kind),
      )
      if (!hasLinks) return json(200, { links: [] })
      const controller = ctx.get?.('sessionController')
      const [directory, runtimeSnapshot, workspaces] = await Promise.all([
        controller?.list ? controller.list({}).catch(() => null) : Promise.resolve(null),
        client.call('/api/v1/messaging/runtime/sessions').catch(() => null),
        // Archived runtime rows are filtered out of the snapshot, so the pill
        // needs the archive index to hide their links as well.
        client.call('/api/v1/messaging/workbench/documents/workspaces').catch(() => null),
      ])
      json(200, {
        links: sessionTreeLinks(document?.value, {
          controllerItems: directory?.items ?? [],
          agents: ctx.get?.('agents'),
          profiles: ctx.get?.('kodeAgents')?.profiles,
          runtimeSessions: runtimeSnapshot?.sessions ?? [],
          archivedIds: workspaces?.value?.global?.archivedSessionIds ?? [],
        }),
      })
    } catch { json(502, { error: '暂时无法读取子会话' }) }
  } })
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
  for (const item of controllerItems) {
    if (!item?.sessionId) continue
    itemsById.set(item.sessionId, item)
    dshIdByAlias.set(item.sessionId, item.sessionId)
    const threadId = profiles?.binding?.(item.sessionId)?.threadId
    if (threadId) dshIdByAlias.set(threadId, item.sessionId)
  }
  const runtimeByKey = new Map()
  const runtimeById = new Map()
  for (const session of runtimeSessions) {
    if (!session) continue
    if (session.id != null) runtimeById.set(String(session.id), session)
    for (const key of [session.runtime_session_id, session.session_uuid, session.native_thread_id]) {
      if (typeof key === 'string' && key) runtimeByKey.set(key, session)
    }
    if (session.runtime === 'dsh' && session.runtime_session_id) {
      for (const key of [session.session_uuid, session.native_thread_id, session.id == null ? undefined : String(session.id)]) {
        if (typeof key === 'string' && key && !dshIdByAlias.has(key)) dshIdByAlias.set(key, session.runtime_session_id)
      }
    }
  }
  return Object.entries(value?.links ?? {})
    .filter(([, row]) => typeof row?.parent === 'string' && ['helper', 'subtask', 'watch'].includes(row?.kind))
    .map(([rawChild, row]) => {
      const rt = runtimeByKey.get(dshIdByAlias.get(rawChild)) ?? runtimeByKey.get(rawChild)
        ?? runtimeById.get(String(row.child_id ?? rawChild))
      const child = dshIdByAlias.get(rawChild) ?? dshIdByAlias.get(String(rt?.id)) ?? rawChild
      const projectedParent = runtimeById.get(String(rt?.parent_session_id))
      const parent = dshIdByAlias.get(String(projectedParent?.id))
        ?? dshIdByAlias.get(row.parent) ?? dshIdByAlias.get(String(row.parent_id)) ?? row.parent
      const recentFloor = rt?.child_recent_floor ?? (projectedParent ?? runtimeByKey.get(parent))?.recent_turn_floor
      const item = itemsById.get(child)
      const agent = agents?.get?.(child)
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
      return {
        child,
        parent,
        kind: row.kind,
        title: (typeof liveTitle === 'string' && liveTitle.trim()) ? liveTitle : row.title,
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
