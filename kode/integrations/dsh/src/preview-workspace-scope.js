import { previewSessionLineage } from './attachment-preview-api.js'
import { ownerOf } from './bot-tools.js'
import { botWorkspaceCandidates } from './bots-api.js'
import { readNativeSessionSummary } from './native-session-summary.js'
import { expandWorktreeRoot } from './worktree-api.js'

const PREFIX = '/api/v1/messaging/'
const ROOTS_TTL = 15_000
const SUMMARY_TTL = 30_000

// Bound both caches, and let callers refresh recency on successful reads.
function remember(cache, key, value, limit) {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value)
  return value
}

export function createPreviewWorkspaceScope(ctx, admin, now = Date.now) {
  const summaries = new Map(), scopes = new Map(), pending = new Map()
  const liveSession = id => ctx.sessions?.get?.(id) ?? ctx.get?.('agents')?.get?.(id)?.session
  const readCold = async (id, signal) => {
    const access = ctx.get?.('remoteAccess')
    if (typeof access?.allows === 'function' && !access.allows({ kind: 'session', id })) return null
    const cached = summaries.get(id)
    if (cached?.expires > now()) return remember(summaries, id, cached, 2048).row
    const source = await readNativeSessionSummary(ctx, id, signal)
    signal?.throwIfAborted()
    const row = source && {
      cwd: source.cwd,
      parentSessionId: source.parentSessionId,
      nativeThreadId: source.nativeThreadId,
      nodeId: source.nodeId ?? source.node_id,
    }
    return remember(summaries, id, { row, expires: row ? Infinity : now() + SUMMARY_TTL }, 2048).row
  }

  const previewSession = async (id, signal, liveOnly = false) => {
    signal?.throwIfAborted()
    if (!id) return {}
    let session = liveSession(id)
    let row, runtime
    if (!session && !liveOnly) {
      row = await readCold(id, signal).catch(() => null)
      signal?.throwIfAborted()
      session = liveSession(id)
      if (session) row = null
      if (!session && !row && /^\d+$/.test(id)) {
        runtime = await admin.call('/api/v1/sessions/' + id, undefined, signal).catch(() => null)
      }
    }
    const node = session?.header?.nodeId ?? session?.header?.node_id ?? row?.nodeId ?? runtime?.node_id
    if (node && node !== 'local') {
      const localNode = await admin.call(PREFIX + 'node', undefined, signal).catch(() => null)
      signal?.throwIfAborted()
      if (node !== localNode?.node_id) return { remote: true }
    }
    signal?.throwIfAborted()
    return {
      cwd: session?.header?.cwd ?? row?.cwd ?? runtime?.cwd,
      parent: session?.header?.parentSession ?? row?.parentSessionId ?? runtime?.parent_session_id,
      aliases: [ctx.get?.('kodeAgents')?.bindings?.get?.(id)?.threadId, row?.nativeThreadId,
        runtime?.session_uuid, runtime?.runtime_session_id, runtime?.native_thread_id,
        /^\d+$/.test(id) ? 'kode:runtime:gui:' + id : null].filter(Boolean),
    }
  }

  async function resolveRoots(sessionId, cwd, relative, signal) {
    const local = ctx.get?.('workspaceRegistry')?.list?.() ?? []
    const [catalog, settings, tree] = await Promise.all([
      admin.call(PREFIX + 'workbench/workspaces', undefined, signal).catch(() => null),
      admin.call(PREFIX + 'integrations', undefined, signal).catch(() => null),
      admin.call(PREFIX + 'workbench/documents/session-tree', undefined, signal).catch(() => null),
    ])
    let bot, roster = {}
    const { related } = await previewSessionLineage(sessionId, tree?.value?.links ?? {}, previewSession,
      catalog?.node_id ?? ctx.get?.('kodeBackend')?.nodeId, {
        signal,
        descendantReader: async ancestry => {
          for (const row of ancestry) {
            signal.throwIfAborted()
            const owner = await ownerOf(admin, row.id, row.cwd ?? (row.id === sessionId ? cwd : null), signal, row.aliases)
            roster = owner.roster
            if (owner.bot) {
              bot = owner.bot
              break
            }
          }
          if (!bot) return previewSession
          return relative ? (id, signal) => previewSession(id, signal, true) : null
        },
      })
    const projects = [...local, ...(catalog?.workspaces ?? [])]
    const registered = bot ? projects : botWorkspaceCandidates(roster, projects, settings?.worktree_root_dir)
    return {
      localPartner: Boolean(bot),
      worktreeRoot: expandWorktreeRoot(settings?.worktree_root_dir, null),
      roots: [...new Set([bot?.default_cwd, ...(bot?.workspaces ?? []), ...related.map(row => row.cwd),
        ...registered.map(row => row.path)].filter(Boolean))],
    }
  }

  async function registeredRoots(sessionId, cwd, signal, { relative = true } = {}) {
    signal?.throwIfAborted()
    const key = JSON.stringify([sessionId, cwd, relative])
    const cached = scopes.get(key)
    if (cached?.expires > now()) return cached.value
    let entry = pending.get(key)
    if (!entry) {
      entry = { controller: new AbortController(), users: 0 }
      pending.set(key, entry)
      const sharedSignal = entry.controller.signal
      entry.promise = resolveRoots(sessionId, cwd, relative, sharedSignal).then(value => {
        sharedSignal.throwIfAborted()
        remember(scopes, key, { value, expires: now() + ROOTS_TTL }, 256)
        return value
      }).finally(() => { if (pending.get(key) === entry) pending.delete(key) })
    }
    entry.users++
    let onAbort
    try {
      if (!signal) return await entry.promise
      return await new Promise((resolve, reject) => {
        onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        entry.promise.then(resolve, reject)
      })
    } finally {
      if (onAbort) signal.removeEventListener('abort', onAbort)
      if (--entry.users === 0 && pending.get(key) === entry) {
        pending.delete(key)
        entry.controller.abort()
      }
    }
  }

  return { previewSession, registeredRoots }
}
