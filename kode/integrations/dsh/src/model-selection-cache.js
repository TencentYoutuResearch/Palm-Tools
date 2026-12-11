/** Restore one conversation's durable model choice without a session-directory
 *  read, an Agent resume or a native CLI probe. The Agent API is owner-only;
 *  the session's own projection cache is the same source the directory uses,
 *  scoped to a single id. A cold start can serve a partial roster and an
 *  unattached (or hidden/adopted) conversation for tens of seconds, so the
 *  ordinary cold summary may be absent even though the choice is on disk. */
const MODEL_SELECTION_KEYS = ['modelSelection']

export async function readCachedModelSelection(ctx, sessionId, signal) {
  if (!sessionId) return undefined
  const get = name => ctx.get?.(name) ?? ctx[name]
  const persistence = get('sessionPersistence'), cache = get('sessionProjectionCache')
  if (typeof persistence?.stat !== 'function' || typeof cache?.cachedSnapshot !== 'function') return undefined
  try {
    const record = await persistence.stat(sessionId, { signal })
    if (record?.header?.id !== sessionId) return undefined
    return cache.cachedSnapshot(record.header, MODEL_SELECTION_KEYS)?.values?.modelSelection
  } catch {
    // A missing, incompatible or unreadable checkpoint is not a selection.
    return undefined
  }
}
