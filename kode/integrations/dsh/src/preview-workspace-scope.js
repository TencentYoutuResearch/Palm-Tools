import { previewSessionLineage } from './attachment-preview-api.js'
import { isDocumentUnsupportedError } from './backend-state.js'
import { ownerOf } from './bot-tools.js'
import { botWorkspaceCandidates } from './bots-api.js'
import { readNativeSessionSummary } from './native-session-summary.js'
import { expandWorktreeRoot } from './worktree-api.js'

const PREFIX = '/api/v1/messaging/'
const ROOTS_TTL = 15_000
const SUMMARY_MISS_TTL = 30_000
const SUMMARY_HIT_TTL = 5 * 60_000
const DENIED = Symbol('denied')
const emptyScope = () => ({ localPartner: false, worktreeRoot: null, roots: [] })

// Bound both caches, and let callers refresh recency on successful reads.
function remember(cache, key, value, limit) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value)
  return value
}

function validOptionalString(value) {
  return value === undefined || value === null || typeof value === 'string'
}

function normalizeColdSummary(source, id) {
  if (!source || typeof source !== 'object' || Array.isArray(source)) return null
  const rowId = source.sessionId ?? source.id
  if (typeof rowId !== 'string' || !rowId || rowId !== id) return null
  if (source.sessionId !== undefined && source.sessionId !== id) return null
  if (source.id !== undefined && source.id !== id) return null
  if (typeof source.cwd !== 'string' || !source.cwd.trim()) return null
  const nodeId = source.nodeId ?? source.node_id
  if (!validOptionalString(source.parentSessionId)
    || !validOptionalString(source.nativeThreadId)
    || !validOptionalString(nodeId)) return null
  return {
    cwd: source.cwd,
    parentSessionId: source.parentSessionId ?? undefined,
    nativeThreadId: source.nativeThreadId ?? undefined,
    nodeId: nodeId ?? undefined,
  }
}

function isMissingEndpointError(error) {
  return isDocumentUnsupportedError(error)
    || error?.endpointMissing === true
    || ['route_not_found', 'endpoint_not_found', 'endpoint_unsupported', 'KODE_SERVICE_UPDATE_REQUIRED'].includes(error?.code)
}

async function singleflight(pending, key, signal, work) {
  signal?.throwIfAborted()
  let entry = pending.get(key)
  if (!entry) {
    entry = { controller: new AbortController(), users: 0 }
    pending.set(key, entry)
    const sharedSignal = entry.controller.signal
    entry.promise = work(sharedSignal).finally(() => {
      if (pending.get(key) === entry) pending.delete(key)
    })
    entry.promise.catch(() => {})
  }
  entry.users++
  let onAbort
  try {
    if (!signal) return await entry.promise
    return await new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason)
      onAbort = () => reject(signal.reason)
      signal.addEventListener('abort', onAbort, { once: true })
      entry.promise.then(resolve, reject)
    })
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort)
    if (--entry.users === 0) {
      if (pending.get(key) === entry) pending.delete(key)
      entry.controller.abort()
    }
  }
}

export function createPreviewWorkspaceScope(ctx, admin, now = Date.now) {
  const summaries = new Map(), scopes = new Map(), pendingScopes = new Map(), pendingSummaries = new Map()
  const liveSession = id => ctx.sessions?.get?.(id) ?? ctx.get?.('agents')?.get?.(id)?.session
  const allowsSession = id => {
    const access = ctx.get?.('remoteAccess')
    return typeof access?.allows !== 'function' || Boolean(access.allows({ kind: 'session', id }))
  }

  const readCold = async (id, signal) => {
    signal?.throwIfAborted()
    if (!allowsSession(id)) return DENIED
    const cached = summaries.get(id)
    if (cached) {
      if (cached.expires > now()) return remember(summaries, id, cached, 2048).row
      summaries.delete(id)
    }
    const row = await singleflight(pendingSummaries, id, signal, async sharedSignal => {
      const source = await readNativeSessionSummary(ctx, id, sharedSignal)
      sharedSignal.throwIfAborted()
      if (source == null) {
        if (!allowsSession(id)) return null
        return remember(summaries, id, { row: null, expires: now() + SUMMARY_MISS_TTL }, 2048).row
      }
      const normalized = normalizeColdSummary(source, id)
      if (!normalized) return null
      return remember(summaries, id, { row: normalized, expires: now() + SUMMARY_HIT_TTL }, 2048).row
    })
    if (!allowsSession(id)) return DENIED
    return row
  }

  const readPreviewSession = async (id, signal, liveOnly = false, onAdminError) => {
    signal?.throwIfAborted()
    if (!id) return liveOnly ? null : {}
    if (!allowsSession(id)) return null
    let session = liveSession(id)
    if (!session && liveOnly) return null
    let row, runtime
    if (!session) {
      row = await readCold(id, signal).catch(error => {
        signal?.throwIfAborted()
        onAdminError?.(error)
        return null
      })
      signal?.throwIfAborted()
      if (row === DENIED || !allowsSession(id)) return null
      session = liveSession(id)
      if (session) row = null
      if (!session && !row && /^\d+$/.test(id)) {
        runtime = await admin.call('/api/v1/sessions/' + id, undefined, signal).catch(error => {
          signal?.throwIfAborted()
          onAdminError?.(error)
          return null
        })
        signal?.throwIfAborted()
        if (!allowsSession(id)) return null
      }
    }
    const node = session?.header?.nodeId ?? session?.header?.node_id ?? row?.nodeId ?? runtime?.node_id
    if (node && node !== 'local') {
      const localNode = await admin.call(PREFIX + 'node', undefined, signal).catch(error => {
        signal?.throwIfAborted()
        onAdminError?.(error)
        return null
      })
      signal?.throwIfAborted()
      if (!allowsSession(id)) return null
      if (node !== localNode?.node_id) return { remote: true }
    }
    signal?.throwIfAborted()
    if (!allowsSession(id)) return null
    return {
      cwd: session?.header?.cwd ?? row?.cwd ?? runtime?.cwd,
      parent: session?.header?.parentSession ?? row?.parentSessionId ?? runtime?.parent_session_id,
      aliases: [ctx.get?.('kodeAgents')?.bindings?.get?.(id)?.threadId, row?.nativeThreadId,
        runtime?.session_uuid, runtime?.runtime_session_id, runtime?.native_thread_id,
        /^\d+$/.test(id) ? 'kode:runtime:gui:' + id : null].filter(Boolean),
    }
  }

  const previewSession = (id, signal, liveOnly = false) => readPreviewSession(id, signal, liveOnly)

  async function resolveRoots(sessionId, cwd, relative, signal) {
    const local = ctx.get?.('workspaceRegistry')?.list?.() ?? []
    let degraded = false
    const recordAdminError = error => {
      if (!signal?.aborted && !isMissingEndpointError(error)) degraded = true
    }
    const callOptional = path => admin.call(path, undefined, signal).catch(error => {
      signal?.throwIfAborted()
      recordAdminError(error)
      return null
    })
    const scopedAdmin = {
      call: (path, body, callSignal) => admin.call(path, body, callSignal).catch(error => {
        if (!callSignal?.aborted) recordAdminError(error)
        throw error
      }),
    }
    const scopedPreviewSession = (id, callSignal, liveOnly = false) => {
      if (id === sessionId && !allowsSession(sessionId)) degraded = true
      return readPreviewSession(id, callSignal, liveOnly, recordAdminError)
    }
    const [catalog, settings, tree] = await Promise.all([
      callOptional(PREFIX + 'workbench/workspaces'),
      callOptional(PREFIX + 'integrations'),
      callOptional(PREFIX + 'workbench/documents/session-tree'),
    ])
    let bot, roster = {}
    const { related } = await previewSessionLineage(sessionId, tree?.value?.links ?? {}, scopedPreviewSession,
      catalog?.node_id ?? ctx.get?.('kodeBackend')?.nodeId, {
        signal,
        descendantReader: async ancestry => {
          for (const row of ancestry) {
            signal.throwIfAborted()
            try {
              const owner = await ownerOf(scopedAdmin, row.id, row.cwd ?? (row.id === sessionId ? cwd : null), signal, row.aliases)
              roster = owner.roster
              if (owner.bot) {
                bot = owner.bot
                break
              }
            } catch (error) {
              signal.throwIfAborted()
              recordAdminError(error)
              break
            }
          }
          if (!bot) return scopedPreviewSession
          return relative ? (id, callSignal) => scopedPreviewSession(id, callSignal, true) : null
        },
      })
    const projects = [...local, ...(catalog?.workspaces ?? [])]
    const registered = bot ? projects : botWorkspaceCandidates(roster, projects, settings?.worktree_root_dir)
    return {
      cacheable: !degraded && allowsSession(sessionId),
      value: {
        localPartner: Boolean(bot),
        worktreeRoot: expandWorktreeRoot(settings?.worktree_root_dir, null),
        roots: [...new Set([bot?.default_cwd, ...(bot?.workspaces ?? []), ...related.map(row => row.cwd),
          ...registered.map(row => row.path)].filter(Boolean))],
      },
    }
  }

  async function registeredRoots(sessionId, cwd, signal, { relative = true } = {}) {
    signal?.throwIfAborted()
    if (!allowsSession(sessionId)) return emptyScope()
    const key = JSON.stringify([sessionId, cwd, relative])
    const cached = scopes.get(key)
    if (cached) {
      if (cached.expires > now()) return remember(scopes, key, cached, 256).value
      scopes.delete(key)
    }
    const value = await singleflight(pendingScopes, key, signal, async sharedSignal => {
      const { value, cacheable } = await resolveRoots(sessionId, cwd, relative, sharedSignal)
      sharedSignal.throwIfAborted()
      if (cacheable && allowsSession(sessionId)) {
        remember(scopes, key, { value, expires: now() + ROOTS_TTL }, 256)
      }
      return value
    })
    return allowsSession(sessionId) ? value : emptyScope()
  }

  return { previewSession, registeredRoots }
}
