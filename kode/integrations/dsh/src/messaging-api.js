import { matchesPublicSessionId } from './session-tree-link.js'
import { getCachedSessionList, readSessionList } from './session-list-read.js'
import { admitHostRequest } from './host-admission.js'
import { profileRoute } from './agent-profiles.js'
import { importedSessionId } from './saved-session-state.js'
import { desktopHostDeadline } from './desktop-runtime.js'
import { queueOrigin } from './queue-steering.js'

// Bound both the transport and the caller: older providers and supplied
// directory promises may ignore an AbortSignal.
function boundedRead(read, ms = 1000) {
  const signal = AbortSignal.timeout(ms)
  return desktopHostDeadline(Promise.resolve().then(() => read(signal)), ms, () => new Error('Messaging read timed out'))
}

/** Read-only, owner-authenticated name directory; backend credentials stay on the Host. */
export function registerMessagingApi(ctx, client, nodeId) {
  return ctx.webServer.register({ kind: 'exact', path: '/api/kode/sessions', handler: async (req, res, peer) => {
    const json = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) return json(admitted.rejection, { error: 'authentication required' })
    if (admitted.peer.principal.kind !== 'owner') return json(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return json(405, { error: 'GET required' })
    try {
      const directory = await boundedRead(signal => client.call('/api/v1/messaging/sessions?include_archived=true', undefined, signal))
      const sessions = directory.sessions.map(({ address, title, online }) => ({ address, title, online }))
      if (sessions.some(row => row.address?.node_id === nodeId)) {
        await enrichDirectory(ctx, client, nodeId, sessions).catch(() => {})
      }
      json(200, { nodeId, sessions })
    } catch { json(502, { error: '暂时无法读取会话名称' }) }
  } })
}

async function readAppearance(appearance, client, signal) {
  if (!appearance?.avatarForSession) return {}
  // Keep directory and tree reads side-effect free, even before the first
  // Agent settings request has initialized the shared document.
  const index = appearance.projectionIndex
    ? await appearance.projectionIndex((await client.call('/api/v1/messaging/workbench/documents/session-index', undefined, signal)).value)
    : await appearance.load?.() ?? appearance.index
  return { appearance, index }
}

// AgentProfiles clones on every list()/binding(). Reuse a request-local view
// for alias resolution and presentation, never a snapshot across requests.
function directoryProfiles(profiles) {
  if (!profiles) return
  const bindings = new Map(), configured = profiles.list?.() ?? []
  const desktopIds = profiles.sharedState?.desktop_ids
  const byBackend = new Map()
  for (const profile of configured) {
    const key = desktopIds?.[profile.id]
    if (key) byBackend.set(key, byBackend.has(key) ? null : profile)
  }
  return {
    binding(id) {
      if (!bindings.has(id)) bindings.set(id, profiles.binding?.(id))
      return bindings.get(id)
    },
    list: () => configured,
    forBackend: key => byBackend.get(key),
  }
}

async function readContext(ctx, client, directoryRead, options = {}) {
  const controller = ctx.get?.('sessionController'), service = ctx.get?.('kodeAgents')
  const { listMaxAgeMs = 5000, source = 'messaging:context', contextTimeoutMs = 750 } = options
  let partial = false
  const [directory, runtime, artwork] = await Promise.all([
    boundedRead(signal => directoryRead ?? (controller?.list && readSessionList(controller, signal, { maxAgeMs: listMaxAgeMs, source })),
      options.directoryTimeoutMs > 0 ? options.directoryTimeoutMs : contextTimeoutMs)
      .catch(() => { partial = true; return getCachedSessionList(controller)?.directory }),
    boundedRead(signal => client.call('/api/v1/messaging/runtime/sessions?live_only=1', undefined, signal), contextTimeoutMs)
      .catch(() => { partial = true; return null }),
    boundedRead(signal => readAppearance(service?.appearance, client, signal), contextTimeoutMs)
      .catch(() => { partial = true; return {} }),
  ])
  return {
    partial,
    controllerItems: directory?.items ?? [], agents: ctx.get?.('agents'), profiles: directoryProfiles(service?.profiles),
    runtimeSessions: runtime?.sessions, ...artwork,
  }
}

async function enrichDirectory(ctx, client, nodeId, sessions) {
  if (!ctx.get?.('kodeAgents')?.appearance?.avatarForSession) return
  const context = await readContext(ctx, client)
  if (!context.appearance || !Array.isArray(context.runtimeSessions)) return
  const { itemsById, dshIdByAlias, runtimeByKey, runtimeById } = sessionLookup(context)
  for (const row of sessions) {
    // A remote Host can reuse the same session id; never attach local artwork to it.
    if (row.address?.node_id !== nodeId) continue
    const key = row.address.session_id
    const runtime = runtimeByKey.get(key) ?? runtimeById.get(String(key))
    const id = dshIdByAlias.get(key) ?? (runtime?.runtime === 'dsh' ? runtime.runtime_session_id : null) ?? key
    const item = itemsById.get(id), agent = context.agents?.get?.(id)
    const rt = runtimeByKey.get(id) ?? runtime
    if (!item && !agent && !rt && !context.profiles?.binding?.(id)) continue
    const fields = sessionPresentation(context, id, item, agent, rt)
    if (fields.avatar) Object.assign(row, fields)
  }
}

/** Parent/child links between conversations, for the child-session pill. */
export function registerSessionTreeApi(ctx, client, { freshMs = 500, ...options } = {}) {
  // Only share owner HTTP projections within this mount. Partner callers
  // supply their own directory generation and must see its fresh projection.
  let cached, pending, generation = 0
  const disposeDirectory = ctx.on?.('kode/directory-changed', () => {
    generation++
    cached = undefined
  })
  function refresh() {
    return pending ??= (async () => {
      for (;;) {
        const started = generation
        const snapshot = await sessionTreeSnapshot(ctx, client, undefined, options)
        if (started !== generation) continue
        if (!snapshot.partial) cached = { snapshot, at: Date.now() }
        return snapshot
      }
    })().finally(() => { pending = undefined })
  }
  const disposeRoute = ctx.webServer.register({ kind: 'exact', path: '/api/kode/session-tree', handler: async (req, res, peer) => {
    const json = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.setHeader('cache-control', 'no-store'); res.end(JSON.stringify(value)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) return json(admitted.rejection, { error: 'authentication required' })
    if (admitted.peer.principal.kind !== 'owner') return json(403, { error: 'Host owner required' })
    if (req.method !== 'GET') return json(405, { error: 'GET required' })
    try {
      if (!cached || new URL(req.url ?? '/', 'http://localhost').searchParams.has('refresh')) {
        return json(200, await refresh())
      }
      if (Date.now() - cached.at < freshMs) return json(200, cached.snapshot)
      if (!pending) {
        const updated = await desktopHostDeadline(refresh(), 50, () => new Error('Slow tree refresh')).catch(() => null)
        if (updated && !updated.partial) return json(200, updated)
      }
      json(200, { ...cached.snapshot, stale: true, partial: true })
    } catch { json(502, { error: '暂时无法读取子会话' }) }
  } })
  return () => { disposeDirectory?.(); disposeRoute() }
}

const isChildLink = row => typeof row?.parent === 'string' && ['helper', 'subtask', 'watch'].includes(row.kind)

export async function readSessionTree(ctx, client, directoryRead, options = {}) {
  return (await sessionTreeSnapshot(ctx, client, directoryRead, options)).links
}

/** Resolve a Host session through both native DSH and workbench delegation links. */
export async function resolveSessionRoute(ctx, sourceSessionId, readLinks) {
  const seen = new Set([sourceSessionId])
  let parents, parentSessionId = null, rootSessionId = sourceSessionId
  while (true) {
    const session = ctx.agents.get(rootSessionId)?.session ?? ctx.get?.('sessions')?.get?.(rootSessionId)
    let parent = session?.header?.parentSession
    if (!parent || parent === rootSessionId) {
      parents ??= new Map((await readLinks()).map(link => [link.child, link.parent]))
      parent = parents.get(rootSessionId)
    }
    if (!parent || parent === rootSessionId) break
    parentSessionId ??= parent
    if (seen.has(parent)) {
      // A cycle has no root. Keep the source reachable.
      rootSessionId = sourceSessionId
      break
    }
    seen.add(parent)
    rootSessionId = parent
  }
  return { sourceSessionId, parentSessionId, rootSessionId, targetSessionId: rootSessionId }
}

async function sessionTreeSnapshot(ctx, client, directoryRead, options) {
  const document = await boundedRead(signal => client.call('/api/v1/messaging/workbench/documents/session-tree', undefined, signal), options.documentTimeoutMs)
  if (!Object.values(document?.value?.links ?? {}).some(isChildLink)) return { links: [] }
  const [context, archives] = await Promise.all([
    readContext(ctx, client, directoryRead, { ...options, source: options.source ?? 'messaging:session-tree' }),
    boundedRead(signal => client.call('/api/v1/messaging/workbench/workspaces', { action: 'archive-projection' }, signal),
      options.contextTimeoutMs ?? 750).catch(() => null),
  ])
  const links = sessionTreeLinks(document.value, {
    ...context, runtimeSessions: context.runtimeSessions ?? [],
    archivedIds: archives?.archived_session_ids ?? [],
  })
  return context.partial || !archives ? { links, partial: true } : { links }
}

function nonempty(...values) {
  return values.find(value => typeof value === 'string' && value.trim()) ?? null
}

export function sessionExecution(item, profiles, liveAgent, runtimeSession, fallbackId) {
  const state = item?.projections?.values?.modelSelection
  const selection = liveAgent?.model?.current?.() ?? state?.pending ?? state?.next ?? state?.lastUsed
  const sessionId = item?.sessionId ?? liveAgent?.id ?? (runtimeSession?.runtime === 'dsh' ? runtimeSession.runtime_session_id : fallbackId)
  const binding = sessionId && profiles?.binding?.(sessionId)
  const recorded = item?.projections?.values?.kodeAgent
  const agentId = nonempty(recorded?.profileId, item?.agent?.id, runtimeSession?.agent_id,
    nonempty(runtimeSession?.runtime_backend_key)?.match(/^dsh:(.+)$/)?.[1])
  const profile = binding?.profile
    ?? (agentId && profiles?.list?.().find(row => row.id === agentId))
    ?? (selection?.provider && profiles?.list?.().find(row => profileRoute(row.id) === selection.provider))
    ?? (!agentId ? profiles?.forBackend?.(nonempty(runtimeSession?.backend_key)?.replace(/^gui:/, '')) : undefined)
  return {
    profile,
    agentId: nonempty(profile?.id, agentId),
    agent: nonempty(profile?.name, profile?.type, recorded?.name, item?.agent?.name, item?.agent?.type, item?.agent,
      runtimeSession?.agent, runtimeSession?.backend_key),
    agentType: nonempty(profile?.type, recorded?.type, item?.agent?.type, runtimeSession?.agent_type),
    model: nonempty(selection?.model, item?.model, runtimeSession?.model, binding?.model),
  }
}

function sessionPresentation({ profiles, appearance, index }, id, item, liveAgent, rt, link) {
  const execution = sessionExecution(item, profiles, liveAgent, rt, rt ? undefined : id)
  const agent = execution.agent ?? nonempty(link?.agent)
  const model = execution.model ?? nonempty(link?.model, execution.profile?.defaultModel)
  const agentId = execution.agentId ?? nonempty(link?.agent_id)
  const agentType = execution.agentType ?? nonempty(link?.agent_type)
  const fields = { agent, model, ...(agentType && { agent_type: agentType }), ...(agentId && { agent_id: agentId }) }
  if (!appearance?.avatarForSession) return fields
  const backend = nonempty(rt?.backend_key)?.replace(/^gui:/, '')
  const type = agentType ?? backend ?? 'custom'
  const profileId = agentId ?? backend ?? agentType
  // A GUI principal is not the key DSH uses for a saved tab's manual override.
  const sessionId = !item && rt?.runtime === 'gui' && backend && rt.session_uuid
    ? importedSessionId({ backend_key: backend, session_id: rt.session_uuid }) : id
  try {
    const avatar = appearance.avatarForSession(sessionId, type, index, profileId, model, {
      partnerAvatarId: rt?.bot_id && rt?.bot_kind === 'main' ? rt.avatar_id : undefined,
    })
    return { ...fields, agent_type: type, agent_id: profileId, avatar }
  } catch { return fields } // Optional artwork must not hide a child or break the directory.
}

function hasQueuedMessages(agent, item) {
  if (agent?.inbox?.nextTurn?.length || agent?.inbox?.nextStep?.length) return true
  const values = item?.projections?.values
  return ['inbox', 'kodeInbox'].some(key => Object.values(values?.[key] ?? {}).some(queue => Array.isArray(queue) && queue.length > 0))
}

function queuedInputsOf(agent, rt) {
  if (Array.isArray(rt?.queued_inputs) && rt.queued_inputs.length > 0) return rt.queued_inputs
  const queued = []
  if (Array.isArray(agent?.inbox?.nextTurn)) queued.push(...agent.inbox.nextTurn)
  if (Array.isArray(agent?.inbox?.nextStep)) queued.push(...agent.inbox.nextStep)
  const userQueued = queued.filter(row => queueOrigin(row) === 'user')
  if (userQueued.length > 0) return userQueued.map((row, idx) => ({ id: row?.id ?? `queued-${idx}` }))
  return []
}

function queueStalledOf(agent, rt) {
  if (rt?.queue_stalled) return rt.queue_stalled
  if (agent?.parked && agent?.stalled) {
    const { since, attempts, error, retryAt } = agent.stalled
    return { since, attempts, retry_at: retryAt ?? null, error: String(error ?? '').slice(0, 300) }
  }
  return undefined
}

function hasActiveQuestion(item) {
  const active = item?.projections?.values?.userQuestions?.questions?.active
  return Array.isArray(active) && active.some(question => question?.state && question.state !== 'answered' && question.state !== 'cancelled')
}

function sessionLookup({ controllerItems = [], profiles, runtimeSessions = [], archivedIds = [] }) {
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
  return { archived, itemsById, dshIdByAlias, runtimeByKey, runtimeById }
}

export function sessionTreeLinks(value, context = {}) {
  const { archived, itemsById, dshIdByAlias, runtimeByKey, runtimeById } = sessionLookup(context)
  const links = Object.entries(value?.links ?? {}).filter(([, row]) => isChildLink(row))
  // Follow references to the same GUI child even when a grandchild uses a
  // different alias. Keep the child key already recorded in the tree.
  const resolveChildRuntime = (key, row) => {
    const exact = runtimeByKey.get(key)
    if (exact) return exact
    const id = row.child_id ?? key
    const rt = runtimeById.get(String(id))
    if (rt && matchesPublicSessionId(key, id, [rt.runtime_session_id, rt.session_uuid, rt.native_thread_id])) return rt
  }
  const guiChildKeys = new Map()
  for (const [key, row] of links) {
    const rt = resolveChildRuntime(key, row)
    if (rt?.runtime === 'gui' && (!guiChildKeys.has(rt) || key === `kode:runtime:gui:${rt.id}`)) guiChildKeys.set(rt, key)
  }
  const resolveKey = (key, rt) => dshIdByAlias.get(key)
    ?? (rt?.runtime === 'dsh' ? rt.runtime_session_id : guiChildKeys.get(rt)) ?? key
  const identityOf = session => session
    ? [session.runtime_session_id, session.session_uuid, session.native_thread_id].filter(key => typeof key === 'string' && key)
    : []
  // A cold main pointer and its live successor are one conversation line.
  // An older bridge could record that successor as a child of the cold
  // pointer: never expose that self-reference as a parent breadcrumb.
  const isSelfLine = (row, child, childRuntime, rt, projectedParent, parentRuntime, parent) => {
    if (parent === child || (projectedParent && projectedParent === child)) return true
    if (dshIdByAlias.get(row.parent) === child || dshIdByAlias.get(parent) === child) return true
    const childKeys = identityOf(runtimeByKey.get(child) ?? childRuntime ?? rt)
    const parentKeys = identityOf(parentRuntime ?? runtimeByKey.get(parent))
    return Boolean(childKeys.length && parentKeys.some(key => childKeys.includes(key)))
  }
  return links
    .map(([rawChild, row]) => {
      const childRuntime = resolveChildRuntime(rawChild, row)
      const child = resolveKey(rawChild, childRuntime)
      const rt = runtimeByKey.get(child) ?? childRuntime
      const projectedParent = dshIdByAlias.get(String(rt?.parent_session_id))
      const parentRuntime = runtimeByKey.get(row.parent) ?? runtimeById.get(String(row.parent_id ?? row.parent))
      const parent = projectedParent && projectedParent !== child ? projectedParent : resolveKey(row.parent, parentRuntime)
      if (isSelfLine(row, child, childRuntime, rt, projectedParent, parentRuntime, parent)) return null
      const recentFloor = rt?.child_recent_floor ?? (runtimeByKey.get(parent) ?? parentRuntime)?.recent_turn_floor
      const item = itemsById.get(child)
      const agent = context.agents?.get?.(child)
      const hasContext = Boolean(item || agent || rt)
      let status
      let queuedInputs = []
      let queueStalled
      if (hasContext) {
        queuedInputs = queuedInputsOf(agent, rt)
        queueStalled = queueStalledOf(agent, rt)
        const hasQueued = queuedInputs.length > 0 || hasQueuedMessages(agent, item)
        const activelyRunning = Boolean(
          agent?.status === 'running'
          || item?.running === true
          || rt?.status === 'busy'
          || rt?.status === 'starting'
        )
        const waiting = Boolean(rt?.attention || rt?.status === 'waiting' || hasActiveQuestion(item))
        const failed = Boolean(rt?.status === 'failed' || rt?.status === 'error' || (queueStalled && !activelyRunning))
        const running = Boolean(activelyRunning || (hasQueued && !queueStalled))
        status = waiting ? 'waiting' : failed ? 'failed' : running ? 'busy' : 'idle'
      }
      const liveTitle = item?.projections?.values?.title || rt?.title
      return {
        child,
        parent,
        kind: row.kind,
        title: (typeof liveTitle === 'string' && liveTitle.trim()) ? liveTitle : row.title,
        ...sessionPresentation(context, child, item, agent, rt, row),
        created: row.created,
        ...(status ? { status } : {}),
        ...(queuedInputs.length > 0 ? { queued_inputs: queuedInputs } : {}),
        ...(queueStalled ? { queue_stalled: queueStalled } : {}),
        ...(Number.isFinite(item?.updatedAt) ? { updated_at: item.updatedAt } : {}),
        // Shared child-session view, projected by the bridge from the durable
        // runtime log. `created` is only the link time, never a start time.
        ...(Number.isFinite(rt?.child_started_at) ? { started_at: rt.child_started_at } : {}),
        ...(Number.isFinite(rt?.child_last_active_at) ? { last_active_at: rt.child_last_active_at } : {}),
        ...(Number.isFinite(recentFloor) ? { recent_floor: recentFloor } : {}),
        ...(rt?.child_archived === true || archived.has(child) || archived.has(rawChild) ? { archived: true } : {}),
      }
    })
    .filter(Boolean)
}

/** Backfill display names for previously registered, inactive sessions without resuming them. */
export async function syncSessionTitles(controller, client, ownedIds, signal) {
  if (!controller.list) return
  const { items } = await readSessionList(controller, signal, { maxAgeMs: 5000, source: 'messaging:sync-titles' })
  for (const session of items) {
    signal?.throwIfAborted()
    const title = session.projections?.values?.title
    if (!ownedIds.has(session.sessionId) || typeof title !== 'string' || !title.trim()) continue
    await client.call(`/api/v1/messaging/sessions/${encodeURIComponent(session.sessionId)}/title`, { title }, signal)
  }
}
