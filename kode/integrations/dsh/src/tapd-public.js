/** Resolve TAPD metadata through the Host's provider access. */
import { canonicalTapdId, tapdEntries, tapdReference, tapdRowMetadata } from './tapd-activity.js'
import { createTapdQueryClient, matchTapdId, tapdQuery } from './tapd-metadata.js'

const TYPES = new Set(['bug', 'story', 'task'])
const MAX_TITLE = 160
const MAX_BATCH = 30

const clean = (value, limit = 160) => {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  const text = String(value).trim()
  return text.length > limit ? text.slice(0, limit) : text
}

function normalizeRef(raw) {
  if (!raw || typeof raw !== 'object') return null
  const workspace = clean(raw.workspace ?? raw.workspace_id, 32)
  const type = clean(raw.type, 16).toLowerCase()
  const id = clean(raw.id, 32)
  if (!/^\d{4,20}$/.test(workspace) || !TYPES.has(type) || !/^\d{1,20}$/.test(id)) return null
  return { workspace, type, id, key: `${workspace}/${type}/${id}` }
}

function rowsOf(result) {
  if (Array.isArray(result)) return result
  if (!result || typeof result !== 'object') return []
  for (const key of ['data', 'bugs', 'stories', 'tasks', 'items']) {
    if (Array.isArray(result[key])) return result[key]
  }
  return []
}

function itemOf(entry) {
  if (!entry || typeof entry !== 'object') return null
  return entry.Bug ?? entry.Story ?? entry.Task ?? entry.bug ?? entry.story ?? entry.task ?? entry
}

export function extractTapdTitles(result) {
  const titles = new Map()
  for (const entry of rowsOf(result)) {
    const row = itemOf(entry)
    if (!row) continue
    const id = clean(row.id, 32)
    const title = clean(row.title ?? row.name, MAX_TITLE)
    if (/^\d{1,20}$/.test(id) && title) titles.set(id, title)
  }
  return titles
}

export function createKodeTapdBridge(tapd, {
  now = () => Date.now(),
  ttlMs = 10 * 60_000,
  missTtlMs = 2 * 60_000,
  errorTtlMs = 30_000,
  maxBatch = MAX_BATCH,
  logger,
  hub,
  codex = null,
} = {}) {
  const query = createTapdQueryClient({
    tapd,
    hub,
    ...(codex !== true && { codex }),
  })
  const cache = new Map()
  const inflight = new Map()
  async function fetchGroup(workspace, type, ids, signal) {
    const result = await query(tapdQuery(workspace, type, ids), signal)
    const rows = new Map()
    const seenCanonical = new Map()
    const ambiguous = new Set()
    for (const { row, type: entryType } of tapdEntries(result)) {
      const detailRef = typeof row.detail_link === 'string' ? tapdReference(row.detail_link) : undefined
      const rowType = entryType ?? detailRef?.type
      if (rowType && rowType !== type) continue
      const rowWs = row.workspace_id != null && String(row.workspace_id).trim() !== ''
        ? String(row.workspace_id).trim()
        : detailRef?.workspace
      if (rowWs && rowWs !== workspace) continue
      const id = String(row.id ?? detailRef?.id ?? '').trim()
      if (!/^\d{1,20}$/.test(id)) continue
      const canon = canonicalTapdId(workspace, id)
      if (!canon || ambiguous.has(canon)) continue
      const metadata = tapdRowMetadata(row)
      if (!metadata.title && !metadata.status) continue
      if (seenCanonical.has(canon)) {
        ambiguous.add(canon)
        rows.delete(seenCanonical.get(canon))
        continue
      }
      seenCanonical.set(canon, id)
      rows.set(id, metadata)
    }
    return rows
  }

  async function lookupMetadata(rawRefs = [], signal, { refresh = false } = {}) {
    const refs = []
    const seen = new Set()
    for (const raw of Array.isArray(rawRefs) ? rawRefs : []) {
      const ref = normalizeRef(raw)
      if (!ref || seen.has(ref.key)) continue
      seen.add(ref.key)
      refs.push(ref)
    }
    const metadata = {}
    const errors = []
    const at = now()
    const stale = []
    for (const ref of refs) {
      const entry = cache.get(ref.key)
      if (!refresh && entry && entry.until > at) {
        if (entry.value) metadata[ref.key] = entry.value
        continue
      }
      stale.push(ref)
    }
    const groups = new Map()
    for (const ref of stale) {
      const groupKey = `${ref.workspace}/${ref.type}`
      const group = groups.get(groupKey) ?? { workspace: ref.workspace, type: ref.type, refs: [] }
      group.refs.push(ref)
      groups.set(groupKey, group)
    }
    await Promise.all([...groups.values()].map(async group => {
      const chunks = []
      for (let start = 0; start < group.refs.length; start += maxBatch) {
        chunks.push(group.refs.slice(start, start + maxBatch))
      }
      await Promise.all(chunks.map(async chunk => {
        const ids = chunk.map(ref => ref.id).sort()
        const key = `${group.workspace}/${group.type}:${ids.join('|')}`
        let job = inflight.get(key)
        if (!job) {
          job = fetchGroup(group.workspace, group.type, ids, signal)
            .then(found => {
              return { found }
            })
            .catch(() => {
              logger?.warn?.('TAPD metadata lookup failed')
              return { error: true }
            })
            .finally(() => inflight.delete(key))
          inflight.set(key, job)
        }
        const outcome = await job
        const finishedAt = now()
        for (const ref of chunk) {
          if (outcome.error) {
            cache.set(ref.key, { until: finishedAt + errorTtlMs })
            continue
          }
          const value = matchTapdId(outcome.found, ref.id, ref.workspace)
          cache.set(ref.key, { value, until: finishedAt + (value ? ttlMs : missTtlMs) })
          if (value) metadata[ref.key] = value
        }
        if (outcome.error) errors.push('TAPD unavailable')
      }))
    }))
    if (cache.size > 512) {
      for (const key of cache.keys()) {
        if (cache.size <= 512) break
        cache.delete(key)
      }
    }
    return { metadata, ...(errors.length ? { error: errors[0] } : {}) }
  }

  async function lookupTitles(refs, signal) {
    const { metadata, error } = await lookupMetadata(refs, signal)
    const titles = Object.fromEntries(Object.entries(metadata).flatMap(([key, row]) => row.title ? [[key, row.title]] : []))
    return { titles, ...(error && { error }) }
  }

  return {
    capabilities() {
      return { available: true, resolveTitles: true }
    },
    lookupTitles,
    lookupMetadata,
  }
}
