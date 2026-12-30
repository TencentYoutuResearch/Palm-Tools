import { scheduler, setTimeout as delay } from 'node:timers/promises'
import { readSessionList } from './session-list-read.js'
import { admitHostRequest } from './host-admission.js'
import { startupTrace } from './startup-trace.js'
/** Cold, owner-only workspace metadata. Reading the sidebar never resumes an Agent. */
import { BackendDocument } from './backend-state.js'
import { classifyEmptySessions, sessionTitle } from './empty-session.js'
import { savedSessionProfile } from './saved-session-profile.js'
import { groupWorktreeProjects } from './worktree-projects.js'
import { importedSessionId, savedSessionTime, openSavedTabs, localSavedTabs, savedDirectoryId, savedSessionOperation } from './saved-session-state.js'
const sessionController = ctx => { const value = ctx.get ? ctx.get('sessionController') : ctx.sessionController; if (!value) throw new Error('会话服务暂不可用；工作区配置仍保留，请先恢复会话服务。'); return value }
export const DIRECTORY_PATH = '/api/kode/host-directory'
// A saved tab whose CLI never wrote a transcript (opened, never prompted) has
// nothing to show or resume. Found transcripts stay found; misses are
// rechecked, since a live tab writes its transcript on the first prompt.
const transcriptStates = new WeakMap(), MISS_RECHECK_MS = 60_000
const DIRECTORY_TRANSCRIPT_CONCURRENCY = 4
const DIRECTORY_TRANSCRIPT_BATCH = 64
const DIRECTORY_TRANSCRIPT_BATCH_GAP_MS = 100
function transcriptState(client) {
  let state = transcriptStates.get(client)
  if (!state) { state = { seen: new Map(), jobs: new Map(), running: false, batchSupported: true }; transcriptStates.set(client, state) }
  return state
}
function transcriptKey(tab) { return JSON.stringify([tab.backend_key, tab.session_id, tab.cwd]) }
function transcriptCached(state, key) {
  const row = state.seen.get(key)
  return row && (row.expires === Infinity || row.expires > Date.now()) ? row.available : undefined
}
export async function hasTranscript(client, tab) {
  const state = transcriptState(client), key = transcriptKey(tab), cached = transcriptCached(state, key)
  if (cached !== undefined) return cached
  let available, expires
  try {
    const result = await client.call('/api/v1/messaging/workbench/transcript', { backend_key: tab.backend_key, session_id: tab.session_id, cwd: tab.cwd, limit: 1, tail_bytes: 4096 })
    available = result?.available !== false
    expires = available ? Infinity : Date.now() + MISS_RECHECK_MS
  } catch { available = true; expires = Date.now() + MISS_RECHECK_MS } // Unreadable formats stay listed.
  state.seen.set(key, { available, expires })
  return available
}
async function checkTranscriptsBatch(client, state, batch) {
  const tabs = batch.map(([, tab]) => ({
    backend_key: typeof tab.backend_key === 'string' ? tab.backend_key : '',
    session_id: typeof tab.session_id === 'string' ? tab.session_id : '',
    cwd: typeof tab.cwd === 'string' ? tab.cwd : '',
  }))
  const result = await client.call('/api/v1/messaging/workbench/transcripts/check', { tabs, tail_bytes: 4096 })
  if (!Array.isArray(result?.available) || result.available.length !== batch.length) {
    throw new Error('invalid batch transcript check response')
  }
  const missExpires = Date.now() + MISS_RECHECK_MS
  for (let i = 0; i < batch.length; i++) {
    const [key] = batch[i]
    const available = result.available[i] !== false
    state.seen.set(key, { available, expires: available ? Infinity : missExpires })
    state.jobs.delete(key)
  }
}
function deferTranscript(client, tab, onSettled) {
  const state = transcriptState(client), key = transcriptKey(tab), cached = transcriptCached(state, key)
  if (cached !== undefined) return cached
  if (!state.jobs.has(key)) state.jobs.set(key, tab)
  if (!state.running) {
    state.running = true
    const startedAt = performance.now()
    let totalChecked = 0
    let batchedCount = 0
    let fallbackCount = 0
    void (async () => {
      try {
        while (state.jobs.size) {
          if (totalChecked) await delay(DIRECTORY_TRANSCRIPT_BATCH_GAP_MS, undefined, { ref: false })
          else await scheduler.yield()
          if (state.batchSupported) {
            const batch = [...state.jobs.entries()].slice(0, DIRECTORY_TRANSCRIPT_BATCH)
            try {
              await checkTranscriptsBatch(client, state, batch)
              totalChecked += batch.length
              batchedCount += batch.length
              continue
            } catch (error) {
              if (error?.status === 404 || error?.status === 405) state.batchSupported = false
              else {
                for (const [key] of batch) {
                  state.seen.set(key, { available: true, expires: Date.now() + MISS_RECHECK_MS })
                  state.jobs.delete(key)
                }
                totalChecked += batch.length
                continue
              }
            }
          }
          const batch = [...state.jobs.entries()].slice(0, DIRECTORY_TRANSCRIPT_CONCURRENCY)
          await Promise.all(batch.map(async ([key, next]) => {
            try { await hasTranscript(client, next); totalChecked += 1; fallbackCount += 1 } finally { state.jobs.delete(key) }
          }))
        }
      } finally {
        state.running = false
        startupTrace('directory-transcripts', {
          count: totalChecked,
          batched_count: batchedCount,
          fallback_count: fallbackCount,
          duration_ms: Math.round(performance.now() - startedAt),
          batched: batchedCount > 0 && fallbackCount === 0,
        })
        onSettled()
      }
    })()
  }
  return undefined
}
async function fillMissingTitles(sessions, index, client, nodeId) {
  const missing = sessions.filter(row => !row.title)
  if (!missing.length) return
  const titles = new Map()
  const savedTitle = id => sessionTitle(index?.gui?.session_titles?.[id])
  // An open tab can have a newer name than its native history entry.
  for (const tab of [...openSavedTabs(index), ...localSavedTabs(index)]) {
    const title = savedTitle(tab.session_id) ?? sessionTitle(tab.title)
    if (!title) continue
    const id = tab.dsh_session_id ?? (tab.transport_kind === 'runtime' ? tab.session_id : importedSessionId(tab))
    if (!titles.has(id)) titles.set(id, title)
    if (!titles.has(tab.session_id)) titles.set(tab.session_id, title)
  }
  for (const row of missing) {
    row.title = savedTitle(row.id) ?? titles.get(row.id)
      ?? (row.nativeThreadId && (savedTitle(row.nativeThreadId) ?? titles.get(row.nativeThreadId)))
  }
  if (!nodeId || missing.every(row => row.title)) return
  // One bounded, read-only directory request; the workbench catalog can
  // update session-index and must not be called during directory projection.
  try {
    const directory = await client.call('/api/v1/messaging/sessions?include_archived=true', undefined, AbortSignal.timeout(500))
    const registered = new Map()
    for (const { address, title } of directory.sessions) {
      if (address?.node_id === nodeId && sessionTitle(title)) registered.set(address.session_id, sessionTitle(title))
    }
    for (const row of missing) row.title ||= registered.get(row.id) ?? registered.get(row.nativeThreadId)
  } catch { /* The directory remains usable while messaging is unavailable. */ }
}

export async function hostDirectory(ctx, config = {}, indexRead) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry) throw new Error('工作区服务尚未就绪。')
  const controller = sessionController(ctx)
  const client = config.backendClient
  const onSettled = () => ctx.emit?.('kode/directory-invalidated')
  const [items, metadata] = await Promise.all([
    readSessionList(controller, undefined, { maxAgeMs: config.deferCold === true ? 5000 : 1500 }).then(page => classifyEmptySessions(controller, page.items, ctx.get?.('sessionQuery'), {
      deferCold: config.deferCold === true, onSettled, persistence: ctx.get?.('sessionPersistence'), projectionCache: ctx.get?.('sessionProjectionCache'),
    })),
    client ? Promise.all([indexRead ?? new BackendDocument(client, 'session-index').read(), new BackendDocument(client, 'workspaces').read(), client.call('/api/v1/messaging/node')]) : null,
  ])
  const runtime = ctx.get('kodeAgents'), profiles = runtime?.profiles, appearance = runtime?.appearance
  const appearanceIndex = metadata ? await appearance?.projectionIndex?.(metadata[0]) ?? metadata[0] : undefined
  const configured = appearance ? profiles?.list?.() ?? [] : []
  const presentation = (profile, sessionId, model) => {
    const view = appearance?.profileView(profile, sessionId, appearanceIndex, model) ?? profile
    return { id: view.id, name: view.name, type: view.type, ...(view.avatar ? { avatar: view.avatar } : {}) }
  }
  const hiddenSessionIds = []
  const sessions = items.flatMap(item => {
    const values = item.projections?.values ?? {}, model = values.modelSelection
    const binding = profiles?.binding(item.sessionId)
    const recorded = values.kodeAgent
    const provider = model?.pending?.provider ?? model?.next?.provider ?? model?.lastUsed?.provider
    const profile = binding?.profile ?? (recorded ? { id: recorded.profileId, name: recorded.name, type: recorded.type }
      : configured.find(row => provider === `kode-agent-${row.id}` || !provider?.startsWith('kode-agent-') && row.type === 'dsh'))
    const type = profile?.type ?? (provider?.startsWith('kode-agent-') ? undefined : 'dsh')
    if (type && runtime?.hasRuntime && !runtime.hasRuntime(type) && !item.blank) { hiddenSessionIds.push(item.sessionId); return [] }
    if (item.blank) { hiddenSessionIds.push(item.sessionId); return [] }
    const selected = model?.pending?.model ?? model?.next?.model ?? model?.lastUsed?.model ?? binding?.model ?? item.model
    return [{ id: item.sessionId, title: sessionTitle(values.title) ?? sessionTitle(item.title), cwd: item.cwd, updatedAt: item.updatedAt, running: item.running,
      ...(item.origin ? { origin: item.origin, parentSessionId: item.parentSessionId } : {}),
      ...(profile ? { agent: presentation(profile, item.sessionId, selected) } : {}), ...(binding?.threadId ? { nativeThreadId: binding.threadId } : {}) }]
  })
  if (metadata) await fillMissingTitles(sessions, metadata[0], client, metadata[2]?.node_id)
  for (const row of sessions) row.title ||= '未命名会话'
  const pendingCount = items.filter(row => row.pendingClassification).length
  const result = { ...(pendingCount ? { pendingSessionChecks: true, pendingSessionCheckCount: pendingCount } : {}), archivedSessionIds: [...registry.archivedSessionIds], pinnedSessionIds: [...(registry.pinnedSessionIds ?? [])], hiddenSessionIds, sessions,
    workspaces: registry.list().map(w => ({ id: w.id, title: w.title, path: w.path, sessionIds: [...w.sessionIds], createdAt: w.createdAt, updatedAt: w.updatedAt })) }
  if (config.backendClient) {
    const [index, workspaces, node] = metadata
    if (workspaces?.global) { result.archivedSessionIds = [...workspaces.global.archivedSessionIds]; result.pinnedSessionIds = [...(workspaces.global.pinnedSessionIds ?? [])] }
    const blankIds = new Set()
    for (const item of items) if (item.blank) {
      blankIds.add(item.sessionId)
      const nativeId = profiles?.binding(item.sessionId)?.threadId
      if (nativeId) blankIds.add(nativeId)
    }
    const represented = (tab, adopted) => sessions.some(row => row.id === adopted
      || tab.transport_kind === 'runtime' && row.id === tab.session_id
      || row.nativeThreadId === tab.session_id && (!tab.agent_id || row.agent?.id === tab.agent_id))
    // No transcript read is needed for a hidden placeholder or a native row
    // already present. Only saved aliases need to establish that history exists.
    const archivedIds = new Set(result.archivedSessionIds)
    // A terminal can close its tab as part of archiving. Retain its native
    // history in the archive view even when it is no longer in the open list.
    const saved = new Map(openSavedTabs(index).map(tab => [`${tab.backend_key}:${tab.session_id}`, tab]))
    for (const tab of localSavedTabs(index)) {
      if (archivedIds.has(tab.dsh_session_id ?? importedSessionId(tab))) saved.set(`${tab.backend_key}:${tab.session_id}`, tab)
    }
    const candidates = [...saved.values()].filter(tab => !blankIds.has(tab.session_id) && !blankIds.has(tab.dsh_session_id)
      && !represented(tab, tab.dsh_session_id ?? importedSessionId(tab)))
    const present = []
    if (config.deferCold) {
      for (const tab of candidates) present.push(deferTranscript(client, tab, onSettled))
    } else {
      for (let i = 0; i < candidates.length; i += DIRECTORY_TRANSCRIPT_CONCURRENCY) {
        const batch = candidates.slice(i, i + DIRECTORY_TRANSCRIPT_CONCURRENCY)
        present.push(...await Promise.all(batch.map(tab => hasTranscript(client, tab))))
      }
    }
    const pendingTranscripts = present.filter(value => value === undefined).length
    if (pendingTranscripts) { result.pendingSessionChecks = true; result.pendingSessionCheckCount = (result.pendingSessionCheckCount ?? 0) + pendingTranscripts }
    for (const [i, tab] of candidates.entries()) {
      const adopted = tab.dsh_session_id ?? importedSessionId(tab)
      if (!present[i] || represented(tab, adopted)) continue
      const id = savedDirectoryId(node.node_id, tab)
      const profile = savedSessionProfile(profiles, tab)
      const agent = presentation(profile ?? { id: tab.agent_id ?? tab.backend_key, name: tab.backend_key, type: 'custom' }, adopted, tab.model)
      if (!appearance && tab.avatar_id) agent.avatar = { id: tab.avatar_id, url: `/api/kode/avatars/media?avatar=${encodeURIComponent(tab.avatar_id)}&state=idle` }
      sessions.push({ id, title: tab.title || '已保存的会话', cwd: tab.cwd, updatedAt: savedSessionTime(tab), running: false, nativeThreadId: tab.session_id, savedTab: tab, agent })
      let workspace = result.workspaces.find(workspace => workspace.path === tab.cwd)
      if (!workspace && tab.cwd) {
        const title = tab.workspace_title || tab.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || tab.cwd
        workspace = { id: `saved-workspace:${tab.cwd}`, title, path: tab.cwd, sessionIds: [], createdAt: 0, updatedAt: 0 }
        result.workspaces.push(workspace)
      }
      if (workspace) workspace.sessionIds.push(id)
      if (result.archivedSessionIds.includes(adopted)) result.archivedSessionIds.push(id)
      if (result.pinnedSessionIds.includes(adopted)) result.pinnedSessionIds.push(id)
    }
    result.worktreeParents = index?.worktreeParents ?? {}
    result.workspaces = groupWorktreeProjects(result.workspaces, result.worktreeParents)
  }
  return result
}
export async function hostOperation(ctx, input, config = {}) {
  if (input.nativeSession) {
    if (!config.backendClient) throw new Error('Kode 会话存储尚未就绪。')
    return savedSessionOperation(config.backendClient, input)
  }
  const args = input.args ?? {}
  if (input.operation === 'session-avatar') {
    const appearance = ctx.get('kodeAgents')?.appearance
    if (!appearance) throw new Error('会话头像服务尚未就绪。')
    const known = ctx.get('agents')?.get(args.sessionId) || (await sessionController(ctx).list({})).items.some(row => row.sessionId === args.sessionId)
    if (!known) throw new Error('会话不存在，请刷新列表。')
    return appearance.setSession(args.sessionId, args.avatarId ?? null)
  }
  const allowed = { 'rename-workspace': 'rename', 'delete-workspace': 'delete', 'reorder-workspace': 'insertBefore', 'archive-session': 'archiveSession', 'unarchive-session': 'unarchiveSession', 'pin-session': 'pinSession', 'unpin-session': 'unpinSession' }
  if (input.operation === 'rename-session') return sessionController(ctx).rename({ sessionId: args.sessionId, title: args.title })
  if (input.operation === 'fork-session') return sessionController(ctx).fork({
    sessionId: args.sessionId,
    ...(args.atSeq !== undefined ? { atSeq: args.atSeq } : {}),
    increaseTitle: args.increaseTitle ?? true,
  })
  if (!Object.hasOwn(allowed, input.operation)) throw new Error('未知目录操作。')
  const controller = ctx.get('workspaceController')
  if (!controller) throw new Error('工作区服务尚未就绪。')
  const request = input.operation.endsWith('workspace') ? { workspaceId: args.workspaceId, ...(input.operation === 'rename-workspace' ? { title: args.title } : {}), ...(input.operation === 'reorder-workspace' && args.beforeWorkspaceId ? { beforeWorkspaceId: args.beforeWorkspaceId } : {}) } : { sessionId: args.sessionId }
  return controller[allowed[input.operation]](request)
}
export function registerHostDirectory(ctx, config) {
  return ctx.webServer.register({ kind: 'exact', path: DIRECTORY_PATH, handler: async (req, res, peer) => {
    const send = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)) }
    const admitted = admitHostRequest(ctx, req, peer)
    if ('rejection' in admitted) return send(admitted.rejection, { error: 'authentication required' })
    if (admitted.peer.principal.kind !== 'owner') return send(403, { error: 'Host owner required' })
    if (!['GET', 'POST'].includes(req.method)) return send(405, { error: 'GET or POST required' })
    try {
      if (req.method === 'POST') {
        if (!(req.headers['content-type'] ?? '').startsWith('application/json')) return send(415, { error: 'JSON required' })
        let body = ''; for await (const part of req) { body += part; if (Buffer.byteLength(body) > 16384) throw new Error('请求过长。') }
        await hostOperation(ctx, JSON.parse(body), config)
      }
      send(200, await hostDirectory(ctx, config))
    } catch (error) { send(503, { error: error.message }) }
  } })
}
