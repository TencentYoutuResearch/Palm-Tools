/** Cold list cache misses are unknown, not proof of an existing conversation. */
const setupEvents = new Set(['permission/preset', 'sandbox/mode', 'approval/policy', 'model/selection'])
export function needsEmptySessionCheck(row) {
  return row.blank === false && !row.running && !row.projections?.values?.sessionListMetadata
    && !row.title && !row.projections?.values?.title
}
export function setupOnlySession(inspection) {
  return inspection.inheritedEventCount === 0 && Array.isArray(inspection.events)
    && inspection.events.every(event => setupEvents.has(event.type)
      // A restored empty composer can be sealed without gaining any work.
      // Inherited seed markers still represent a branch and remain visible.
      || event.type === 'session/end-seed' && event.data?.inherited !== true)
}
/** New Hosts expose retained query observations instead of controller.inspect. */
export function sessionInspector(controller, query) {
  if (typeof controller?.inspect === 'function') return (id, signal) => controller.inspect(id, signal)
  if (typeof query?.observeSession !== 'function') return undefined
  return async (id, signal) => {
    const observation = await query.observeSession(id, { signal, projectionMode: 'none' })
    try {
      signal?.throwIfAborted()
      return { header: observation.header, inheritedEventCount: observation.inheritedEventCount, events: [...observation.events] }
    } finally { observation[Symbol.dispose]() }
  }
}
const emptySessionCache = new WeakMap()

function emptyCheckStamp(row) {
  if (row.updatedAt === undefined && row.projections?.asOfSeq === undefined) return null
  return `${row.updatedAt ?? ''}:${row.projections?.asOfSeq ?? ''}:${row.formatStatus ?? ''}:${row.cwd ?? ''}`
}

export async function classifyEmptySessions(controller, items, query) {
  const inspect = sessionInspector(controller, query)
  if (!inspect) return items
  const cacheOwner = query ?? controller
  let cache = cacheOwner && typeof cacheOwner === 'object' ? emptySessionCache.get(cacheOwner) : undefined
  if (!cache && cacheOwner && typeof cacheOwner === 'object') {
    cache = new Map()
    emptySessionCache.set(cacheOwner, cache)
  }
  const result = []
  // Bound cold reads; never activate an Agent and never hide a failed read.
  for (let offset = 0; offset < items.length; offset += 4) result.push(...await Promise.all(items.slice(offset, offset + 4).map(async row => {
    if (!needsEmptySessionCheck(row)) return row
    const stamp = cache ? emptyCheckStamp(row) : null
    if (stamp !== null) {
      const cached = cache.get(row.sessionId)
      if (cached && cached.stamp === stamp) return cached.blank ? { ...row, blank: true } : row
    }
    try {
      const blank = setupOnlySession(await inspect(row.sessionId))
      if (stamp !== null) cache.set(row.sessionId, { stamp, blank })
      return blank ? { ...row, blank: true } : row
    } catch { return row }
  })))
  if (cache && cache.size > items.length * 2 + 64) {
    const active = new Set(items.map(row => row.sessionId))
    for (const id of cache.keys()) if (!active.has(id)) cache.delete(id)
  }
  return result
}
