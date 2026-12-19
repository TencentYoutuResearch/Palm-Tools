import type { PersistedTab, SessionId, SessionMeta } from './ipc'
import type { TabInfo } from './sessions'

const usageFields = ['tokens', 'input_tokens', 'output_tokens', 'cached_tokens', 'cost_usd'] as const
export const MAX_PENDING_SESSION_METADATA = 256

export function applySessionMetadata(tab: TabInfo, meta: SessionMeta): TabInfo {
  const sessionChanged = Boolean(meta.session_id && meta.session_id !== tab.sessionId)
  const next: TabInfo = {
    ...tab,
    ...(meta.title && (!tab.titlePinned || meta.native_title || meta.title_pinned) ? { title: meta.title } : {}),
    ...(meta.title_pinned ? { titlePinned: true } : {}),
    ...(meta.model ? { model: meta.model } : {}),
    ...(meta.session_id ? { sessionId: meta.session_id } : {}),
  }
  // A new binding invalidates old totals even when the bridge omits tokens_reset.
  if (meta.tokens_reset || sessionChanged) {
    delete next.tokens
    delete next.inputTokens
    delete next.outputTokens
    delete next.cachedTokens
    delete next.costUsd
  }
  if (sessionChanged && !tab.titlePinned && !meta.title) {
    next.title = `tab · ${tab.backendKey}`
  }
  if (meta.tokens != null) next.tokens = meta.tokens
  if (meta.input_tokens != null) next.inputTokens = meta.input_tokens
  if (meta.output_tokens != null) next.outputTokens = meta.output_tokens
  if (meta.cached_tokens != null) next.cachedTokens = meta.cached_tokens
  if (meta.cost_usd != null) next.costUsd = meta.cost_usd
  return next
}

interface PendingMetadata {
  meta: SessionMeta
  clearTitle: boolean
}

export class SessionMetadataBuffer {
  private pending = new Map<SessionId, PendingMetadata>()

  get size(): number {
    return this.pending.size
  }

  receive(tabs: TabInfo[], meta: SessionMeta): TabInfo[] {
    if (tabs.some((tab) => tab.id === meta.id)) {
      return tabs.map((tab) => tab.id === meta.id ? applySessionMetadata(tab, meta) : tab)
    }
    const previous = this.pending.get(meta.id)
    const merged: SessionMeta = { ...previous?.meta, id: meta.id }
    const invalidate = Boolean(meta.tokens_reset
      || (meta.session_id && meta.session_id !== merged.session_id))
    if (invalidate) {
      for (const field of usageFields) delete merged[field]
      delete merged.title
      delete merged.native_title
      delete merged.title_pinned
      // Replay the invalidation even if a later DTO already carries this UUID.
      merged.tokens_reset = true
    }
    if (meta.session_id) merged.session_id = meta.session_id
    if (meta.model) merged.model = meta.model
    if (meta.title && (!merged.title_pinned || meta.title_pinned || meta.native_title)) {
      merged.title = meta.title
      merged.native_title = meta.native_title
      if (meta.title_pinned) merged.title_pinned = true
    }
    for (const field of usageFields) {
      if (meta[field] != null) merged[field] = meta[field]
    }
    if (!previous && this.pending.size >= MAX_PENDING_SESSION_METADATA) {
      const oldest = this.pending.keys().next().value
      if (oldest !== undefined) this.pending.delete(oldest)
    }
    this.pending.set(meta.id, {
      meta: merged,
      clearTitle: invalidate || previous?.clearTitle || false,
    })
    return tabs
  }

  consume(tab: TabInfo): TabInfo {
    const pending = this.pending.get(tab.id)
    if (!pending) return tab
    this.pending.delete(tab.id)
    const next = applySessionMetadata(tab, pending.meta)
    if (pending.clearTitle && !pending.meta.title && !tab.titlePinned) {
      next.title = `tab · ${tab.backendKey}`
    }
    return next
  }

  delete(id: SessionId): void {
    this.pending.delete(id)
  }

  clear(): void {
    this.pending.clear()
  }
}

/** Spawn configuration fills in an early created tab without replacing runtime metadata. */
export function upsertSessionTab(
  tabs: TabInfo[],
  incoming: TabInfo,
  pending: SessionMetadataBuffer,
  mergeSpawn = false,
): TabInfo[] {
  const existing = tabs.find((tab) => tab.id === incoming.id)
  const base = existing && mergeSpawn ? {
    ...incoming,
    ...existing,
    backendKey: incoming.backendKey,
    transportKind: incoming.transportKind ?? existing.transportKind,
    cwd: incoming.cwd ?? existing.cwd,
    permissionMode: incoming.permissionMode,
    endpointId: incoming.endpointId,
    model: existing.model && existing.model !== 'auto' ? existing.model : incoming.model,
    sessionId: existing.sessionId || incoming.sessionId,
  } : existing ?? incoming
  const next = pending.consume(base)
  return existing
    ? tabs.map((tab) => tab.id === incoming.id ? next : tab)
    : [...tabs, next]
}

/** A successful directory refresh owns shared rows, including removals. */
export function reconcileSharedSessionTabs(tabs: TabInfo[], incoming: TabInfo[], pending: SessionMetadataBuffer): TabInfo[] {
  const superseded = new Set(tabs.flatMap(tab => tab.supersedesSharedId && !tab.exited && tab.status !== 'exited' ? [tab.supersedesSharedId] : []))
  incoming = incoming.filter(tab => !tab.dshSessionId || !superseded.has(tab.dshSessionId))
  const visible = new Set(incoming.map(tab => tab.id))
  let next = tabs.filter(tab => {
    if (!tab.sharedRuntime || visible.has(tab.id)) return true
    pending.delete(tab.id)
    return false
  })
  for (const row of incoming) {
    const prior = next.find(tab => tab.id === row.id)
    // The bridge can reuse a public id for a different DSH conversation.
    // Keep pinned metadata across CLI thread changes only within the same one.
    const changed = prior?.dshSessionId && row.dshSessionId && prior.dshSessionId !== row.dshSessionId
    if (changed) pending.delete(row.id)
    const existing = changed ? undefined : prior
    const updated = pending.consume({ ...existing, ...row,
      ...(existing?.titlePinned ? { title: existing.title, titlePinned: true } : {}),
    })
    next = prior ? next.map(tab => tab.id === row.id ? updated : tab) : [...next, updated]
  }
  return next
}

/** Exited tabs stay visible for this run only; restoring them would resume a session the user ended. */
export function persistableTabs(tabs: TabInfo[]): PersistedTab[] {
  return tabs.filter(tab => tab.exited == null && tab.status !== 'exited').map(sessionTabToPersisted)
}

export function sessionTabToPersisted(tab: TabInfo): PersistedTab {
  return {
    backend_key: tab.backendKey,
    transport_kind: tab.sharedRuntime ? 'runtime' : tab.transportKind,
    title: tab.title,
    title_pinned: tab.titlePinned ?? false,
    cwd: tab.cwd ?? '',
    workspace_title: tab.workspaceTitle ?? null,
    session_id: tab.sessionId ?? null,
    ...(tab.dshSessionId ? { dsh_session_id: tab.dshSessionId } : {}),
    model: tab.model ?? null,
    permission_mode: tab.permissionMode ?? null,
    endpoint_id: tab.endpointId?.kind === 'remote' ? tab.endpointId : null,
    avatar_id: tab.avatarId ?? null,
  }
}
