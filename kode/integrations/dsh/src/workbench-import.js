import { invalidateSessionList, readSessionList } from './session-list-read.js'
import { isAbsolute } from 'node:path'
import { stat } from 'node:fs/promises'
import { startupTrace } from './startup-trace.js'
import { scheduler } from 'node:timers/promises'
import { readNativeSessionSummary } from './native-session-summary.js'
import { freshImportIdentity, savedImportIdentity, syncOpenSessionTitle } from './saved-session-state.js'
import { savedSessionProfile } from './saved-session-profile.js'
/** Kode saved CLI sessions: import display history once, retain the original native thread. */
import { BackendDocument } from './backend-state.js'
import { buildHistorySeed, nativeDelta } from './native-history.js'
import { normalizeProfile, profileRevision, profileRoute } from './agent-profiles.js'
// These Kode Codex entries do not require an MCP setup declaration. Custom
// executable names still require an explicit protocol declaration.
const pendingImports = new WeakMap()
const pendingWorkspaces = new WeakMap()
const documentChains = new WeakMap()
const TRANSCRIPT = '/api/v1/messaging/workbench/transcript'
const KODE_CODEX_BACKENDS = new Set(['codex', 'native-codex', 'gateway-codex', 'tcodex'])

function ensureWorkspace(registry, cwd) {
  const existing = registry.list().find(workspace => workspace.path === cwd)
  if (existing) return Promise.resolve(existing)
  let pending = pendingWorkspaces.get(registry)
  if (!pending) pendingWorkspaces.set(registry, pending = new Map())
  const inflight = pending.get(cwd)
  if (inflight) return inflight
  const task = Promise.resolve().then(() => registry.create(cwd))
  pending.set(cwd, task)
  return task.finally(() => { if (pending.get(cwd) === task) pending.delete(cwd) })
}

function serializeDocument(client, key, operation) {
  let chains = documentChains.get(client)
  if (!chains) documentChains.set(client, chains = new Map())
  const previous = chains.get(key) ?? Promise.resolve()
  const task = previous.catch(() => {}).then(operation)
  chains.set(key, task)
  return task.finally(() => { if (chains.get(key) === task) chains.delete(key) })
}
export function backendProfile(key, config) {
  const style = config.mcp_setup?.style
  const lower = key.trim().toLowerCase()
  const type = style === 'codebuddy'||config.protocol==='codebuddy'?'codebuddy':config.protocol==='cursor'||lower==='cursor'?'cursor':config.protocol==='antigravity'||lower==='antigravity'||lower==='agy'?'antigravity':style === 'codex' ? 'codex' : style === 'claude' ? 'claude' : !style && KODE_CODEX_BACKENDS.has(lower) ? 'codex' : undefined
  if (!type || config.enabled === false) return undefined
  return { id: `kode-${key}`, name: key, type, executable: config.command, args: config.args ?? [], ...(config.default_model ? { defaultModel: config.default_model } : {}) }
}
export async function importBackendProfiles(client, profiles) {
  const document = new BackendDocument(client, 'session-index')
  // A migrated shared registry needs no legacy catalog scan on every startup.
  if (profiles.usesSharedRegistry && (await document.read())?.gui) return
  const catalog = await client.call('/api/v1/messaging/workbench/catalog')
  const state = await document.read() ?? { version: 1 }
  if (!state.gui) { state.gui = { tabs: catalog.tabs ?? [], endpoints: catalog.endpoints ?? [], session_titles: catalog.session_titles ?? {} }; await document.write(state) }
  // The shared registry already contains both desktop and dsh definitions.
  // Reimporting its own projection would create duplicate configuration owners.
  if (profiles.usesSharedRegistry) return catalog
  for (const [key, config] of Object.entries(catalog.backends ?? {})) {
    const profile = backendProfile(key, config)
    if (!profile) {
      if (profiles.list().some(row => row.id === `kode-${key}`)) await profiles.remove(`kode-${key}`)
      continue
    }
    const existing = profiles.list().find(row => row.id !== profile.id && !row.id.startsWith('kode-') && row.type === profile.type && row.name.toLocaleLowerCase() === profile.name.toLocaleLowerCase())
    if (existing) { if (profiles.list().some(row => row.id === profile.id)) await profiles.remove(profile.id); continue }
    // Refresh launch defaults for new conversations; bound conversations keep
    // the immutable profile snapshot captured by AgentProfiles.bind().
    const imported = profiles.list().find(row => row.id === profile.id)
    if (!imported || profileRevision(imported) !== profileRevision(normalizeProfile(profile))) await profiles.save(profile)
  }
  return catalog
}
export async function saveNativeTab(client, profiles, agent, title, { renameNative, syncNativeTitle } = {}) {
  const binding = profiles.binding(agent.id)
  if (!binding?.threadId || binding.profile.type === 'dsh') return
  return saveNativeTabs(client, profiles, [{ agent, title, renameNative, syncNativeTitle, binding }])
}

async function saveNativeTabs(client, profiles, entries, signal) {
  if (!entries.length) return
  const document = new BackendDocument(client, 'session-index')
  for (let attempt = 0; attempt < 4; attempt++) {
    signal?.throwIfAborted()
    const state = await document.read() ?? { version: 1 }
    state.native_sessions ??= []
    const catalog = await client.call('/api/v1/messaging/workbench/catalog')
    let changed = false, failed
    for (const entry of entries) {
      signal?.throwIfAborted()
      const binding = profiles.binding(entry.agent.id)
      if (binding?.threadId !== entry.binding.threadId || binding.profile.id !== entry.binding.profile.id) continue
      try {
        if (await updateNativeTab(client, catalog, state, binding, entry)) changed = true
      } catch (error) {
        // Publish preceding rows even if e.g. one native title sync fails.
        failed = error
        break
      }
    }
    signal?.throwIfAborted()
    if (changed) {
      try { await document.write(state) }
      catch (error) {
        if (attempt === 3 || !/configuration changed/.test(error.message)) throw error
        continue
      }
    }
    if (failed) throw failed
    return entries.every(entry => !entry.titlePending)
  }
}

async function updateNativeTab(client, catalog, state, binding, entry) {
  const { agent, title, renameNative, syncNativeTitle } = entry
  const profile = binding.profile
  const named = profile.id.startsWith('kode-') ? profile.id.slice(5) : profile.name
  const matches = Object.keys(catalog.backends ?? {}).filter(key => catalog.backends[key].command === profile.executable)
  const backend = binding.backendKey ?? catalog.agent_ids?.[profile.id]
    ?? Object.keys(catalog.backends ?? {}).find(key => key.toLocaleLowerCase() === named.toLocaleLowerCase())
    ?? (matches.length === 1 ? matches[0] : undefined)
  if (!backend) return
  const replaced = binding.supersededThreads ?? []
  const isReplaced = row => row.backend_key === backend && row.dsh_session_id === agent.id && replaced.includes(row.session_id)
  let index = state.native_sessions.findIndex(tab => tab.session_id === binding.threadId && tab.backend_key === backend)
  if (index < 0) index = state.native_sessions.findIndex(isReplaced)
  const saved=(catalog.tabs??[]).find(tab=>tab.session_id===binding.threadId && tab.backend_key===backend)
  const model=agent.session.requestHeader()?.config?.model
  const updatedAt = agent.updatedAt ?? agent.session.snapshotEvents?.().at(-1)?.time ?? saved?.updated_at ?? state.native_sessions[index]?.updated_at
  const row = { ...(Number.isFinite(updatedAt) && updatedAt > 0 ? { updated_at: updatedAt } : {}), backend_key: backend, agent_id: profile.id, title: title?.trim() || saved?.title || state.native_sessions[index]?.title || '未命名会话', title_pinned: true, cwd: agent.session.header.cwd, session_id: binding.threadId, dsh_session_id: agent.id, ...(model?{model}:{}), transport_kind: 'pty', endpoint_id: null }
  const protocol = profile.protocol ?? profile.type
  if ((syncNativeTitle ?? protocol === 'claude') && title?.trim() && row.title !== '未命名会话' && (state.native_sessions[index]?.session_id !== binding.threadId || state.native_sessions[index]?.native_title !== row.title)) {
    // A bound app-server knows its exact profile and native thread, including custom Codex homes.
    const renamed = await renameNative?.(row.title)
    if (protocol === 'codex' && renamed) row.native_title = row.title
    else {
      const result = await client.call('/api/v1/messaging/workbench/native-title', { backend_key: backend, session_id: binding.threadId, cwd: row.cwd, title: row.title })
      if (result.updated) row.native_title = row.title
      entry.titlePending = result.supported === true && !result.updated
    }
  }
  const pendingAvatars = state.presentation?.sessionAvatars
  let consumedAvatar = false
  if (pendingAvatars && Object.hasOwn(pendingAvatars, agent.id)) {
    row.avatar_id = pendingAvatars[agent.id]
    // Explicit default-icon intent (null) must survive registration.
    if (row.avatar_id !== null) {
      delete pendingAvatars[agent.id]
      consumedAvatar = true
    }
  }
  const openTitleChanged = syncNativeTitle && syncOpenSessionTitle(state, row)
  const previous = state.native_sessions[index]
  const staleCopies = replaced.length > 0 && state.native_sessions.some(isReplaced)
  if (previous && !openTitleChanged && !consumedAvatar && !staleCopies && Object.keys(row).every(key => previous[key] === row[key])) return false
  if (previous) state.native_sessions[index] = { ...previous, ...row }
  else state.native_sessions.push(row)
  if (staleCopies) state.native_sessions = state.native_sessions.filter(tab => !isReplaced(tab))
  return true
}
/** Reconcile persisted native identities without starting or resuming any Agent. */
export async function syncNativeTabs(controller, client, profiles, signal) {
  const { items } = await readSessionList(controller, signal)
  const workspaces = await new BackendDocument(client, 'workspaces').read()
  const archived = new Set(workspaces?.global?.archivedSessionIds ?? [])
  const canonical = new Map()
  for (const session of items) {
    const binding = profiles.binding(session.sessionId)
    if (!binding?.threadId) continue
    const key = `${binding.profile.id}:${binding.threadId}`, prior = canonical.get(key)
    const rank = row => [Number(!archived.has(row.sessionId)), Number(Boolean(row.running)), row.updatedAt ?? 0]
    const a = rank(session), b = prior && rank(prior)
    if (!prior || a[0] > b[0] || a[0] === b[0] && (a[1] > b[1] || a[1] === b[1] && a[2] > b[2])) canonical.set(key, session)
  }
  const entries = []
  for (const session of canonical.values()) {
    signal?.throwIfAborted()
    const binding = profiles.binding(session.sessionId)
    if (!session.cwd || !binding?.threadId || binding.profile.type === 'dsh') continue
    const projections = session.projections?.values
    const selection = projections?.modelSelection?.lastUsed ?? projections?.modelSelection?.pending
    const agent = {
      id: session.sessionId, updatedAt: session.updatedAt,
      session: { header: { cwd: session.cwd }, requestHeader: () => ({ config: selection ?? {} }) },
    }
    entries.push({ agent, binding, title: typeof projections?.title === 'string' ? projections.title : undefined })
  }
  await saveNativeTabs(client, profiles, entries, signal)
}
/** `fresh` takes over a native session another runtime (a Kode terminal)
 * has just been driving. The stored dsh copy is reused and brought up to date
 * with the turns it missed; only when that cannot be done safely does the
 * import get a new id and re-read the whole CLI transcript. */
export async function importSavedSession(ctx, client, tab, options = {}) {
  const controller = ctx.get('sessionController')
  if (!controller) throw new Error('Session controller is unavailable')
  let pending = pendingImports.get(controller)
  if (!pending) pendingImports.set(controller, pending = new Map())
  const key = JSON.stringify([tab.backend_key, tab.session_id])
  const previous = pending.get(key)
  // Only identical explicit refreshes share work. A takeover/import or a
  // different local copy remains an ordering barrier for later refreshes.
  const refresh = options.refreshOnly && options.localSessionId
    ? JSON.stringify([options.localSessionId, tab.agent_id, tab.cwd]) : undefined
  if (refresh && previous?.refresh === refresh) return previous.task
  const task = (previous?.task.catch(() => {}) ?? Promise.resolve()).then(() => importSession(ctx, client, tab, options))
  const operation = { refresh, task }
  pending.set(key, operation)
  try { return await task }
  finally { if (pending.get(key) === operation) pending.delete(key) }
}

const SESSION_LIST_CACHE_MS = 2000

async function validateImportWorkspace(registry, cwd, { checkFs = false } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim() || !isAbsolute(cwd)) {
    throw Object.assign(new Error('Saved session working directory must be an existing absolute directory on this Host'), { code: 'EINVAL' })
  }
  const listed = registry?.list?.().find(workspace => workspace.path === cwd)
  if (listed) return listed
  let resolved
  if (typeof registry?.resolveByPath === 'function') {
    try {
      resolved = await registry.resolveByPath(cwd)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || /\bENOENT\b|no such file|not exist/i.test(error?.message ?? '')) {
        throw Object.assign(new Error(`Saved session working directory does not exist on this Host: ${cwd}`), { code: error.code ?? 'ENOENT' })
      }
      throw error
    }
  }
  if (resolved) return resolved
  if (checkFs) {
    let info
    try { info = await stat(cwd) } catch (error) {
      throw Object.assign(new Error(`Saved session working directory does not exist on this Host: ${cwd}`), { code: error.code ?? 'ENOENT' })
    }
    if (!info.isDirectory()) {
      throw Object.assign(new Error(`Saved session working directory is not a directory on this Host: ${cwd}`), { code: 'ENOTDIR' })
    }
  }
  return undefined
}

async function importSession(ctx, client, tab, { fresh = false, discovered = false, localSessionId, refreshOnly = false, cold = false, validateCwd = false } = {}) {
  if (!tab.session_id || !tab.cwd || !tab.backend_key) throw new Error('Saved session is missing its native identity')
  if (!isAbsolute(tab.cwd)) throw Object.assign(new Error('Saved session working directory must be an existing absolute directory on this Host'), { code: 'EINVAL' })
  const probeTranscript = async () => {
    // Kode's startup restore probes the transcript with a tail window, which
    // reports a missing file as available but truncated. Ask the same
    // unbounded question this importer uses before walking the native session
    // directory: a saved tab without a transcript then fails in one cheap
    // round trip instead of blocking the whole boot behind cold-start IO.
    const probe = await fetchTranscript(client, tab, { limit: 1 }).catch(error => {
      // Non-JSONL ACP backends (antigravity, cursor) report unsupported
      // transcript format; let the import fall back to readSessionHistory below.
      if (/unsupported transcript format/.test(error.message)) return { available: true, unsupportedFormat: true }
      throw error
    })
    startupTrace('restore transcript-probe', { available: Boolean(probe?.available), backend: tab.backend_key })
    if (!probe?.available) throw new Error('Native CLI transcript is unavailable on this Host')
  }
  if (fresh && !cold) await probeTranscript()
  const published = await client.call('/api/v1/messaging/runtime/sessions?live_only=1')
  const live = (published.sessions ?? []).find(row =>
    (row.backend_key === tab.backend_key || row.runtime === 'dsh' && row.backend_key === `builtin-${tab.backend_key}`)
    && (row.runtime === 'gui' && row.session_uuid === tab.session_id || row.runtime === 'dsh' && row.native_thread_id === tab.session_id)
    && !row.runtime_saved && row.status !== 'exited' && (row.owner_alive ?? row.runtime_online))
  // A sidebar reopen can use the same live local writer even when idle. Re-read
  // the native transcript only for cold copies or explicit imports/takeovers.
  if (live?.runtime === 'dsh') {
    const ownerId = live.runtime_session_id ?? live.session_uuid
    const reopensOwner = refreshOnly && localSessionId === ownerId
    const owner = (live.status !== 'idle' || reopensOwner) && ctx.get('agents')?.get(ownerId)
    if (owner && ctx.get('kodeAgents').profiles.binding?.(ownerId)?.threadId === tab.session_id) {
      return { sessionId: ownerId, imported: false }
    }
  }
  if (live?.runtime === 'gui' || live && live.status !== 'idle') return { sharedSession: live, imported: false }
  const runtime = ctx.get('kodeAgents'), controller = ctx.get('sessionController')
  const registry = ctx.get('workspaceRegistry')
  const profile = savedSessionProfile(runtime.profiles, tab)
  if (!profile) throw new Error(`This saved ${tab.backend_key} session has no installed inline protocol adapter`)
  const redirected = Object.entries(runtime.profiles.bindings ?? {}).find(([, binding]) =>
    binding.profile?.id === profile.id && binding.supersededThreads?.includes(tab.session_id))
  if (redirected) {
    const sessionId = redirected[0]
    if (await readNativeSessionSummary(ctx, sessionId)) return { sessionId, imported: false }
  }
  // With several stored copies of the thread, continue the one it last ran in:
  // binding order carries no recency, and an older copy that cannot be brought
  // up to date forces yet another full import each time the thread comes back.
  // An explicit refresh always targets that local copy and returns before import.
  const preferred = fresh && tab.dsh_session_id && runtime.profiles.binding?.(tab.dsh_session_id)
  const preferredId = preferred && preferred.threadId === tab.session_id && preferred.profile.id === profile.id
    ? tab.dsh_session_id : undefined
  const reuse = (refreshOnly ? localSessionId : undefined) ?? preferredId ?? await latestCopy(controller, runtime.profiles.bindings, tab.session_id, profile.id, registry.archivedSessionIds)
    ?? savedImportIdentity(tab, profile.id, runtime.profiles.bindings, registry.archivedSessionIds)
  const idToRefresh = localSessionId ?? reuse
  if (live && (live.runtime_session_id ?? live.session_uuid) !== idToRefresh) return { sharedSession: live, imported: false }
  // Pre-validate missing unregistered working directories before reading local
  // summaries, reloading large native transcripts, or creating a workspace.
  let workspace = refreshOnly ? undefined : await validateImportWorkspace(registry, tab.cwd, { checkFs: validateCwd })
  const existing = await readNativeSessionSummary(ctx, idToRefresh)
  const binding = runtime.profiles.binding?.(idToRefresh)
  const stored = existing && binding?.threadId === tab.session_id && binding.profile.id === profile.id
  const unchanged = cold && preferredId === reuse && stored && !existing.running && !existing.blank
  if (fresh && cold && !unchanged) await probeTranscript()
  const update = !unchanged && stored && !existing.running && await reloadNativeTurns(ctx, client, tab, idToRefresh)
  if (refreshOnly) return { sessionId: idToRefresh, historyPending: stored && !existing.running && !update?.aligned }
  if (fresh && live && !update?.aligned && !unchanged) return { sharedSession: live, imported: false }
  if (fresh && (update?.aligned || unchanged)) {
    // Kode archived it when the conversation moved to a terminal.
    await registry.unarchiveSession(reuse)
    workspace ??= await ensureWorkspace(registry, tab.cwd)
    await workspace.attachSession(reuse)
    await retireStaleCopies(ctx, client, tab.session_id, profile.id, reuse)
    return { sessionId: reuse, imported: true, reloaded: Boolean(update?.aligned) }
  }
  // A blank copy is replaced only when there is history to put in the new one;
  // otherwise every open would leave another empty copy behind.
  const blankCopy = Boolean(existing?.blank) && !(stored && !fresh && await emptyTranscript(client, tab))
  const id = fresh || blankCopy ? freshImportIdentity(tab) : reuse
  const priorBinding = runtime.profiles.binding?.(id)
  if (priorBinding?.threadId && (priorBinding.threadId !== tab.session_id || priorBinding.profile.id !== profile.id)) throw new Error('Saved session identity conflicts with an existing native conversation')
  const doc = new BackendDocument(client, 'session-index'), state = await doc.read() ?? { version: 1 }
  const locallyStored = (id === idToRefresh && Boolean(existing))
    || (await readSessionList(controller, undefined, { maxAgeMs: SESSION_LIST_CACHE_MS })).items.some(row => row.sessionId === id)
  // Archiving closed it; opening it again (resume, a saved tab) reopens it.
  if (locallyStored && registry.archivedSessionIds?.includes(id)) await registry.unarchiveSession(id)
  if (locallyStored && priorBinding?.threadId === tab.session_id && !blankCopy) {
    workspace ??= await ensureWorkspace(registry, tab.cwd)
    await workspace.attachSession(id)
    if (discovered && tab.title && existing?.projections?.values?.title !== tab.title && !existing?.running) {
      await controller.rename({ sessionId: id, title: tab.title }).catch(error => ctx.logger?.warn?.('Unable to refresh native title for %s: %s', id, error.message))
    }
    if (fresh) await retireStaleCopies(ctx, client, tab.session_id, profile.id, id)
    return { sessionId: id, imported: false, reloaded: Boolean(update?.appended), historyPending: !existing?.running && !update?.aligned, historyWindow: state.imports?.[id]?.historyWindow }
  }
  // Shared import markers may outlive the local artifact or come from another Host.
  if (locallyStored && state.imports?.[id]?.formatVersion >= 2) {
    workspace ??= await ensureWorkspace(registry, tab.cwd)
    await workspace.attachSession(id)
    return { sessionId: id, imported: true, historyWindow: state.imports[id].historyWindow }
  }
  let unsupportedFormat = false
  let transcript = await fetchTranscript(client, tab).catch(error => {
    if (/unsupported transcript format/.test(error.message)) { unsupportedFormat = true; return }
    if (!discovered || !/invalid saved session/.test(error.message)) throw error
  })
  if (!transcript?.available && (discovered || unsupportedFormat)) {
    try { transcript = await runtime.adapter?.readSessionHistory(profile, tab.session_id, tab.cwd) }
    catch (error) { ctx.logger?.warn?.('Unable to replay native history for %s: %s', tab.session_id, error.message) }
  }
  if (!transcript?.available && !discovered && !unsupportedFormat) throw new Error('Native CLI transcript is unavailable on this Host')
  const selection = { provider: profileRoute(profile.id), model: tab.model ?? profile.defaultModel ?? 'default' }
  const factory=ctx.get('kodeNativeFactory')
  if(!factory)throw new Error('Native Agent history importer is unavailable')
  // Opening a saved, owner-selected conversation also restores its workspace
  // registration. create() canonicalizes and validates an existing directory;
  // it never creates a directory or starts an Agent, and retries reuse its ID.
  workspace ??= await ensureWorkspace(registry, tab.cwd)
  await factory.importHistory(id, buildHistorySeed(transcript ?? {}, selection), tab.cwd, selection)
  const previous = await readSessionList(controller)
  let sessionId = previous.items.find(row => row.sessionId === id)?.sessionId
  if (!sessionId) {
    sessionId = (await controller.create({ sessionId: id, workspaceId: workspace.id, agentPreset: 'kode-native' })).sessionId
    invalidateSessionList(controller)
  }
  if (sessionId !== id) throw new Error('Saved session identity changed unexpectedly')
  const { agent, error } = await controller.resolveAgent(id)
  if (error) throw new Error(error.message)
  if (runtime.profiles.bindNative) await runtime.profiles.bindNative(id, profile.id, tab.session_id)
  else { await runtime.profiles.bind(id, profile.id); await runtime.profiles.patchBinding(id, { threadId: tab.session_id }) }
  runtime.recordBinding(agent, profile)
  agent.selectModel(selection)
  await controller.rename({ sessionId: id, title: tab.title || '已保存的会话' })
  await agent.ctx.sessions.flush(agent.session)
  await workspace.attachSession(id)
  await serializeDocument(client, 'session-index', async () => {
    for (let attempt = 0; attempt < 8; attempt++) {
      const latest = await doc.read() ?? { version: 1 }
      latest.imports ??= {}; latest.imports[id] = { formatVersion: 3, historyWindow: transcript?.history_window, nativeSessionId: tab.session_id, backendKey: tab.backend_key, cwd: tab.cwd }
      try { await doc.write(latest); break } catch (error) { if (attempt === 7 || !/configuration changed/.test(error.message)) throw error }
    }
  })
  if (fresh || blankCopy) await retireStaleCopies(ctx, client, tab.session_id, profile.id, id)
  return { sessionId: id, imported: true, historyPending: !transcript?.available, historyWindow: transcript?.history_window }
}
/** The stored dsh copy of a native thread updated last, preferring one not
 * archived. Binding order carries no recency (the shared document sorts its
 * keys), so the session list decides. */
async function latestCopy(controller, bindings, threadId, profileId, archivedIds = []) {
  const ids = Object.entries(bindings ?? {}).filter(([, binding]) => binding.threadId === threadId && binding.profile?.id === profileId).map(([id]) => id)
  if (ids.length < 2) return ids[0]
  const rows = new Map((await readSessionList(controller, undefined, { maxAgeMs: SESSION_LIST_CACHE_MS })).items.map(row => [row.sessionId, row]))
  const archived = new Set(archivedIds)
  return ids.filter(id => rows.has(id)).sort((a, b) =>
    Number(!rows.get(b).blank) - Number(!rows.get(a).blank) ||
    Number(!archived.has(b)) - Number(!archived.has(a)) ||
    (rows.get(b).updatedAt ?? 0) - (rows.get(a).updatedAt ?? 0))[0]
}
/** An unreadable transcript is unknown, not empty. */
async function emptyTranscript(client, tab) {
  const transcript = await fetchTranscript(client, tab).catch(() => null)
  return Boolean(transcript?.available) && !(transcript.timeline ?? transcript.messages ?? []).length
}
function fetchTranscript(client, tab, window = {}) {
  return client.call(TRANSCRIPT, { backend_key: tab.backend_key, session_id: tab.session_id, cwd: tab.cwd, ...window })
}

/** Recheck the boundary under the factory's write handle on every attempt. */
async function reloadNativeTurns(ctx, client, tab, id) {
  const factory = ctx.get('kodeNativeFactory')
  if (!factory?.appendHistory) return null
  // A full CLI transcript can be tens of megabytes. Parsing and projecting it
  // synchronously blocks every other request on this Host (avatars, roster,
  // session directory), so bound the window and yield between stages.
  const started = performance.now()
  try {
    for (const tail of [undefined, 1024 * 1024]) {
      const transcript = await fetchTranscript(client, tab, { limit: 200, ...(tail ? { tail_bytes: tail } : {}) })
      if (!transcript.available) return null
      await scheduler.yield()
      let aligned = false
      const appended = await factory.appendHistory(id, events => {
        const delta = nativeDelta(transcript.timeline ?? [], events)
        const selection = events.findLast(event => event.type === 'request/header')?.data?.header?.config
        if (!delta || !selection) return null
        aligned = true
        return delta.rows.length ? buildHistorySeed({ timeline: delta.rows }, selection, { firstTurn: delta.lastTurn + 1 }) : null
      })
      await scheduler.yield()
      startupTrace('restore native-history', { ms: performance.now() - started, rows: (transcript.timeline ?? []).length, appended: appended ?? 0 })
      if (aligned) return { aligned, appended }
      if (!transcript.history_window?.truncated) break
    }
  } catch (error) {
    ctx.logger?.warn?.('Unable to refresh native history for %s: %s', id, error.message)
  }
  return null
}
/** A native session id is shown as one dsh conversation. Session logs are
 * append-only, so a takeover imports a fresh copy; earlier copies of the same
 * native thread are stale and are archived (kept, not deleted). Only idle
 * copies are touched: the caller already checked nothing drives the thread. */
async function retireStaleCopies(ctx, client, threadId, profileId, keep) {
  const registry = ctx.get('workspaceRegistry'), runtime = ctx.get('kodeAgents'), factory = ctx.get('kodeNativeFactory')
  const archived = new Set(registry.archivedSessionIds)
  const retired = new Set()
  const sameThread = new Set()
  for (const [id, binding] of Object.entries(runtime.profiles.bindings ?? {})) {
    if (binding.threadId !== threadId || binding.profile?.id !== profileId) continue
    sameThread.add(id)
    if (id === keep || archived.has(id)) continue
    try {
      await registry.archiveSession(id, { stopActivity: true })
      await factory?.release?.(id)
      retired.add(id)
    } catch (error) { ctx.logger?.warn?.('stale copy %s of %s not archived: %s', id, threadId, error.message) }
  }
  if (sameThread.size && client?.call) {
    try {
      const roster = await client.call('/api/v1/messaging/workbench/bots')
      for (const bot of roster?.bots ?? []) {
        const main = bot.main_session
        if (!main) continue
        const matchesDsh = main.runtime === 'dsh' && main.session_id !== keep
          && (retired.has(main.session_id) || sameThread.has(main.session_id))
        const matchesGui = main.runtime === 'gui'
          && (main.session_id === threadId || roster.main_aliases?.[bot.id]?.includes(threadId))
        if (matchesDsh || matchesGui) {
          await client.call('/api/v1/messaging/workbench/bots', {
            action: 'set_main_session',
            id: bot.id,
            session: { runtime: 'dsh', session_id: keep },
          })
        }
      }
    } catch { /* bots route optional in standalone fixtures */ }
  }
}
