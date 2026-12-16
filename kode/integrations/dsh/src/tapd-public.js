/** Narrow public bridge for external DSH plugins to resolve TAPD item titles. Never exposes credentials. */

const TYPES = new Set(['bug', 'story', 'task'])
const TOOL_BY_TYPE = { bug: 'bugs_get', story: 'stories_get', task: 'tasks_get' }
const TITLE_FIELD_BY_TYPE = { bug: 'title', story: 'name', task: 'name' }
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
} = {}) {
  if (!tapd || typeof tapd !== 'object' || typeof tapd.executeTool !== 'function') {
    throw new TypeError('TAPD bridge is unavailable')
  }
  const cache = new Map()
  const inflight = new Map()
  let lastError = null

  async function fetchGroup(workspace, type, ids, signal) {
    const result = await tapd.executeTool({
      tool_name: TOOL_BY_TYPE[type],
      tool_args: {
        workspace_id: workspace,
        id: ids.join('|'),
        fields: `id,${TITLE_FIELD_BY_TYPE[type]},status`,
        limit: Math.max(1, Math.min(maxBatch, ids.length)),
      },
    }, signal)
    return extractTapdTitles(result)
  }

  async function lookupTitles(rawRefs = [], signal) {
    const refs = []
    const seen = new Set()
    for (const raw of Array.isArray(rawRefs) ? rawRefs : []) {
      const ref = normalizeRef(raw)
      if (!ref || seen.has(ref.key)) continue
      seen.add(ref.key)
      refs.push(ref)
    }
    const titles = {}
    const errors = []
    const at = now()
    const stale = []
    for (const ref of refs) {
      const entry = cache.get(ref.key)
      if (entry && entry.until > at) {
        if (entry.title) titles[ref.key] = entry.title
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
            .catch(error => {
              const message = String(error?.message ?? error)
              lastError = message
              logger?.warn?.('TAPD title lookup failed: %s', message)
              return { error: true }
            })
            .finally(() => inflight.delete(key))
          inflight.set(key, job)
        }
        const outcome = await job
        const finishedAt = now()
        for (const ref of chunk) {
          if (outcome.error) {
            cache.set(ref.key, { title: '', until: finishedAt + errorTtlMs })
            continue
          }
          const title = outcome.found.get(ref.id) ?? ''
          cache.set(ref.key, { title, until: finishedAt + (title ? ttlMs : missTtlMs) })
          if (title) titles[ref.key] = title
        }
        if (outcome.error) errors.push(lastError)
      }))
    }))
    if (cache.size > 512) {
      for (const [key, entry] of cache) {
        if (entry.until <= now()) cache.delete(key)
        if (cache.size <= 512) break
      }
    }
    return { titles, ...(errors.length ? { error: errors[0] } : {}) }
  }

  return {
    capabilities() {
      return { available: true, resolveTitles: true }
    },
    lookupTitles,
  }
}
