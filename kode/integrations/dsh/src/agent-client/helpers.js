// Unwraps Cordis service proxies (including multi-layer proxies) to the underlying
// Service instance so React dependency arrays stay stable across per-render proxy
// allocations while still re-subscribing when a Service is replaced (A -> B).
function cordisKey(value) {
  let cur = value
  const CORDIS_ORIGINAL = typeof Symbol === 'function' ? Symbol.for('cordis.original') : undefined
  if (!CORDIS_ORIGINAL) return cur
  for (let depth = 0; depth < 8 && cur && (typeof cur === 'object' || typeof cur === 'function'); depth++) {
    let next
    try {
      next = cur[CORDIS_ORIGINAL]
    } catch {
      break
    }
    if (!next || next === cur) break
    cur = next
  }
  return cur
}
function groupProjectWorkspaces(items, parents = {}) {
  const grouped = new Map(items.map(row => [row.workspaceId, { ...row, sessionIds: [...(row.sessionIds ?? [])] }]))
  const hidden = new Set()
  for (const row of items) {
    let id = row.workspaceId; const seen = new Set()
    while (parents[id] && !seen.has(id)) { seen.add(id); id = parents[id] }
    if (seen.has(id) || id === row.workspaceId || !grouped.has(id)) continue
    const parent = grouped.get(id)
    parent.sessionIds = [...new Set([...parent.sessionIds, ...(row.sessionIds ?? [])])]; hidden.add(row.workspaceId)
  }
  return [...grouped].filter(([id]) => !hidden.has(id)).map(([, row]) => row)
}
// A saved SSH connection is not consent to pin its entire loose history.
// Keep complete host directories for explicit resume/search; scope only the sidebar.
function remoteSidebarSessions(host) {
  const visible = new Set([...(host.workspaces ?? []).flatMap(row => row.sessionIds ?? []), ...(host.pinnedSessionIds ?? [])])
  for (const id of host.archivedSessionIds ?? []) visible.add(id)
  const hidden = new Set(host.hiddenSessionIds ?? [])
  return (host.sessions ?? []).filter(row => visible.has(row.id) && !hidden.has(row.id))
}
function resumeCandidates(hosts, target, query = '', nativeSessions = [], options = {}) {
  if (!target?.profile) return []
  const host = (hosts ?? []).find(item => item.id === target.hostId)
  const archivedIds = new Set([...(host?.archivedSessionIds ?? []), ...(options?.archivedSessionIds ?? [])])
  const indexed = (host?.sessions ?? []).filter(row => row.nativeThreadId && row.agent?.id === target.profile.id)
  const current = target.sessionId ? indexed.find(row => row.id === target.sessionId)?.nativeThreadId : undefined
  const indexedByThread = new Map()
  for (const row of indexed) {
    const prev = indexedByThread.get(row.nativeThreadId)
    if (!prev || (prev.id?.startsWith('saved:') && !row.id?.startsWith('saved:'))) {
      indexedByThread.set(row.nativeThreadId, row)
    }
  }
  const candidates = new Map()
  for (const row of nativeSessions ?? []) {
    if (!row?.nativeThreadId || (target.sessionId && row.id === target.sessionId) || (current && row.nativeThreadId === current) || candidates.has(row.nativeThreadId)) continue
    const match = indexedByThread.get(row.nativeThreadId)
    if (match) {
      if (target.sessionId && match.id === target.sessionId) continue
      candidates.set(row.nativeThreadId, {
        ...row,
        id: row.id ?? match.id,
        localSessionId: match.id,
        imported: true,
        archived: archivedIds.has(match.id),
        running: Boolean(match.running),
        updatedAt: Math.max(row.updatedAt ?? 0, match.updatedAt ?? 0) || row.updatedAt || match.updatedAt,
      })
    } else {
      candidates.set(row.nativeThreadId, {
        ...row,
        imported: false,
        archived: false,
        running: false,
      })
    }
  }
  for (const row of indexed) {
    if ((target.sessionId && row.id === target.sessionId) || (current && row.nativeThreadId === current) || candidates.has(row.nativeThreadId)) continue
    candidates.set(row.nativeThreadId, {
      ...row,
      localSessionId: row.id,
      imported: true,
      archived: archivedIds.has(row.id),
      running: Boolean(row.running),
    })
  }
  const text = String(query ?? '').trim().toLocaleLowerCase()
  const statusFilter = options?.statusFilter ?? 'all'
  const sortKey = options?.sortKey ?? 'updatedAt'
  const sortDir = options?.sortDir ?? 'desc'
  return [...candidates.values()]
    .filter(row => {
      if (statusFilter === 'new' && row.imported) return false
      if (statusFilter === 'imported' && !row.imported) return false
      if (!text) return true
      return `${row.title ?? ''} ${row.cwd ?? ''} ${row.nativeThreadId ?? ''}`.toLocaleLowerCase().includes(text)
    })
    .sort((a, b) => {
      let cmp = 0
      if (sortKey === 'title') {
        cmp = String(a.title ?? '').localeCompare(String(b.title ?? ''), undefined, { sensitivity: 'base' })
      } else if (sortKey === 'cwd') {
        cmp = splitResumeCwd(a.cwd).leaf.localeCompare(splitResumeCwd(b.cwd).leaf, undefined, { sensitivity: 'base' })
        if (cmp === 0) cmp = String(a.cwd ?? '').localeCompare(String(b.cwd ?? ''), undefined, { sensitivity: 'base' })
      } else {
        cmp = (a.updatedAt ?? 0) - (b.updatedAt ?? 0)
      }
      if (cmp !== 0) return sortDir === 'asc' ? cmp : -cmp
      return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
    })
}
function splitResumeCwd(cwd) {
  const raw = String(cwd ?? '').trim()
  if (!raw) return { parent: '', leaf: '—', full: '' }
  const normalized = raw.replace(/\\/g, '/').replace(/\/+$/, '')
  const isPosix = normalized.startsWith('/')
  const parts = normalized.split('/').filter(Boolean)
  if (!parts.length) return { parent: '', leaf: '/', full: raw }
  if (parts.length <= 2) return { parent: isPosix ? '/' : '', leaf: parts.join('/'), full: raw }
  const leaf = parts.slice(-2).join('/')
  const parentParts = parts.slice(0, -2)
  const fullParent = (isPosix ? '/' : '') + parentParts.join('/')
  const parent = fullParent.length > 26 ? `…/${parentParts.at(-1)}` : fullParent
  return { parent, leaf, full: raw }
}
function shortThreadId(id) {
  const value = String(id ?? '').trim()
  if (!value) return '—'
  if (value.length <= 12) return value
  return `${value.slice(0, 7)}…${value.slice(-3)}`
}
function formatResumeRelativeTime(ts, now = Date.now(), t = (k, p) => p ? k.replace(/\{(\w+)\}/g, (m, n) => n in p ? String(p[n]) : m) : k) {
  if (!(typeof ts === 'number' && Number.isFinite(ts) && ts > 0)) return '—'
  const diff = Math.max(0, now - ts)
  const min = Math.floor(diff / 60_000)
  if (min < 1) return t('刚刚')
  if (min < 60) return t('{n} 分钟前', { n: min })
  const hr = Math.floor(diff / 3_600_000)
  if (hr < 24) return t('{n} 小时前', { n: hr })
  const day = Math.floor(diff / 86_400_000)
  if (day === 1) return t('昨天')
  if (day < 30) return t('{n} 天前', { n: day })
  const d = new Date(ts)
  const nowYear = new Date(now).getFullYear()
  return d.getFullYear() === nowYear
    ? `${d.getMonth() + 1}/${d.getDate()}`
    : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}`
}
function formatResumeFullTime(ts) {
  if (!(typeof ts === 'number' && Number.isFinite(ts) && ts > 0)) return ''
  const d = new Date(ts)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}
function resumeRowAction(row) {
  if (row?.imported && row?.archived) return { kind: 'unarchive', label: '恢复打开' }
  if (row?.imported) return { kind: 'open', label: '打开' }
  return { kind: 'import', label: '导入' }
}
// Composer recall: ↑ at the draft start walks back through this conversation's
// sent messages and cleared drafts; ↓ at the end walks forward, then restores
// what was being typed. Cleared drafts live in sessionStorage, best effort.
// This section is inlined into a classic script combo, outside the module
// factory. `var` keeps a second evaluation (HMR / plugin update) from throwing
// "Can't create duplicate variable"; lexical `const` does not allow that.
var COMPOSER_HISTORY_PREFIX = 'kode.composer-history:v1:', COMPOSER_HISTORY_LIMIT = 40
function composerHistoryStorage() { try { return globalThis.sessionStorage } catch { return undefined } }
function readComposerHistory(sessionId, storage = composerHistoryStorage()) {
  try {
    const rows = JSON.parse(storage?.getItem(COMPOSER_HISTORY_PREFIX + sessionId) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => typeof row?.text === 'string' && row.text.trim() && Number.isFinite(row.time) && ['sent', 'draft'].includes(row.source)) : []
  } catch { return [] }
}
function archiveComposerText(sessionId, text, source, time = Date.now(), storage = composerHistoryStorage()) {
  const trimmed = typeof text === 'string' ? text.trim() : ''
  if (!sessionId || !trimmed || !storage) return
  try {
    const rows = [{ text: trimmed, time, source }, ...readComposerHistory(sessionId, storage).filter(row => row.text.trim() !== trimmed)]
    storage.setItem(COMPOSER_HISTORY_PREFIX + sessionId, JSON.stringify(rows.slice(0, COMPOSER_HISTORY_LIMIT)))
  } catch { /* Recall must never block editing or sending. */ }
}
function composerRecallEntries(sessionId, nodes, current = '', storage = composerHistoryStorage()) {
  const sent = []
  for (const node of nodes ?? []) {
    const data = node?.data
    if (!['user', 'steering'].includes(node?.kind) || !['user', 'human'].includes(data?.source?.kind)) continue
    const text = (data.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n').trim()
    if (text) sent.push({ text, time: data.time ?? 0, source: 'sent' })
  }
  const seen = new Set([current.trim()])
  return [...readComposerHistory(sessionId, storage), ...sent].sort((a, b) => b.time - a.time)
    .filter(row => !seen.has(row.text) && seen.add(row.text)).slice(0, COMPOSER_HISTORY_LIMIT)
}
/** One ↑/↓ step: shows `text` and consumes the key when present; otherwise the editor keeps the key. Typing ends navigation. */
function composerRecallStep(nav, key, draft, caret, load) {
  if (nav && draft.trim() !== nav.entries[nav.index]?.text) nav = null
  if (caret.start !== caret.end) return { nav }
  if (key === 'up') {
    if (!nav) {
      const entries = caret.start === 0 ? load() : []
      if (entries.length === 0) return { nav }
      nav = { entries, index: -1, scratch: draft }
    }
    const index = Math.min(nav.index + 1, nav.entries.length - 1)
    return { nav: { ...nav, index }, text: nav.entries[index].text }
  }
  if (key !== 'down' || !nav || caret.end !== draft.length) return { nav }
  const index = nav.index - 1
  return index < 0 ? { nav: null, text: nav.scratch } : { nav: { ...nav, index }, text: nav.entries[index].text }
}
var composerRecallLabel = nav => nav && `${nav.entries[nav.index].source === 'draft' ? '已删除草稿' : '历史消息'} ${nav.index + 1}/${nav.entries.length}`
// C0 controls (except \t, \n, \r), DEL (\u007F), and Apple NSEvent function-key PUA (\uF700-\uF7FF).
var COMPOSER_CONTROL_OR_FUNCTION_KEY_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uF700-\uF7FF]/g
var COMPOSER_ARROW_KEYS = {
  ArrowLeft: 'ArrowLeft', '\u001c': 'ArrowLeft', '\uF702': 'ArrowLeft',
  ArrowRight: 'ArrowRight', '\u001d': 'ArrowRight', '\uF703': 'ArrowRight',
  ArrowUp: 'ArrowUp', '\u001e': 'ArrowUp', '\uF700': 'ArrowUp',
  ArrowDown: 'ArrowDown', '\u001f': 'ArrowDown', '\uF701': 'ArrowDown',
}
var COMPOSER_ARROW_BY_KEYCODE = { 37: 'ArrowLeft', 38: 'ArrowUp', 39: 'ArrowRight', 40: 'ArrowDown' }
function composerArrowName(event) {
  if (!event) return null
  if (Object.hasOwn(COMPOSER_ARROW_KEYS, event.key)) return COMPOSER_ARROW_KEYS[event.key]
  if (typeof event.key === 'string' && event.key.length === 1) {
    COMPOSER_CONTROL_OR_FUNCTION_KEY_RE.lastIndex = 0
    if (COMPOSER_CONTROL_OR_FUNCTION_KEY_RE.test(event.key)) {
      return COMPOSER_ARROW_KEYS[event.code] ?? COMPOSER_ARROW_BY_KEYCODE[event.keyCode] ?? null
    }
  }
  return null
}
function composerArrowOfGlyph(text) {
  return typeof text === 'string' && text.length === 1 ? (COMPOSER_ARROW_KEYS[text] ?? null) : null
}
function stripComposerControlChars(text) {
  if (typeof text !== 'string' || !text) return text
  COMPOSER_CONTROL_OR_FUNCTION_KEY_RE.lastIndex = 0
  return COMPOSER_CONTROL_OR_FUNCTION_KEY_RE.test(text) ? text.replace(COMPOSER_CONTROL_OR_FUNCTION_KEY_RE, '') : text
}
// Composer Enter/IME contract, shared by the PA cockpit and the remote-device
// textarea. Mirrors the shipped Lexical keymap: `isComposing`, the legacy
// `keyCode === 229` signal, and a short settle window after `compositionend`
// for Safari's late candidate-confirm keydown. A composing Enter must reach the
// IME untouched (no preventDefault), while Shift+Enter reaches the textarea for
// a native newline.
var COMPOSER_COMPOSITION_SETTLE_MS = 10
function composerEnterGuard() {
  let composing = false
  let settlingUntil = 0
  return {
    onCompositionStart(event) {
      composing = true
      event?.currentTarget?.setAttribute?.('data-composer-composing', '')
    },
    onCompositionEnd(event) {
      composing = false
      settlingUntil = Date.now() + COMPOSER_COMPOSITION_SETTLE_MS
      event?.currentTarget?.removeAttribute?.('data-composer-composing')
    },
    isComposing(event) {
      return Boolean(event?.isComposing || event?.nativeEvent?.isComposing || event?.keyCode === 229
        || composing || settlingUntil > Date.now()
        || event?.currentTarget?.hasAttribute?.('data-composer-composing'))
    },
  }
}
function composerShouldSubmitOnEnter(event, guard) {
  if (!event || event.key !== 'Enter') return false
  if (event.shiftKey || event.altKey || event.getModifierState?.('AltGraph')) return false
  if (event.ctrlKey && event.metaKey) return false
  if (event.repeat === true) return false
  return !guard?.isComposing?.(event)
}
var directoryBindingCache = new WeakMap()
function stableDirectoryBindings(entry, host) {
  const cached = directoryBindingCache.get(entry)
  if (cached?.host === host) return cached.bindings
  const bindings = entry.inject?.() ?? {}
  directoryBindingCache.set(entry, { host, bindings })
  return bindings
}
async function parseHostJson(response) {
  if (response.status === 404) throw Object.assign(new Error('所选主机的接口不存在（HTTP 404），请更新或重新连接该主机的 Kode 服务。'), { code: 'KODE_SERVICE_UPDATE_REQUIRED' })
  try { return await response.json() } catch {
    throw new Error(`主机返回了无效响应（HTTP ${response.status ?? '未知'}），请检查连接后重试。`)
  }
}
async function recoverHostService(host, { request, readSettings, delay, signal, progress, confirmedSessions }) {
  signal.throwIfAborted()
  let job = await request({ action: 'recover-service', id: host, ...(confirmedSessions ? { confirmedSessions } : {}) })
  if (job.status === 'confirmation-required') return job
  const deadline = Date.now() + (host === 'local' ? 90000 : 1800000)
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    progress(job)
    if (['failed', 'cancelled'].includes(job.status)) throw new Error(job.error || '服务恢复未完成，请重试。')
    if (job.status === 'done' || (host === 'local' && !job.id)) {
      try { return await readSettings() } catch (error) {
        if (error.status === 401 || error.status === 403) throw error
      }
      await delay(1500, signal)
    } else {
      await delay(1500, signal)
      job = await request(undefined, job.id)
    }
  }
  throw new Error('等待服务恢复超时，请检查服务状态后重新连接。')
}
function changedFileSummary({ path, paths, changes, patch }) {
  const files = [...new Set([...(typeof path === 'string' ? [path] : []), ...(Array.isArray(paths) ? paths : []), ...(Array.isArray(changes) ? changes.map(change => change?.path) : [])].filter(value => typeof value === 'string' && value && value !== '/dev/null'))]
  if (!files.length && typeof patch === 'string') {
    for (const line of patch.split('\n')) {
      const match = /^(?:\*\*\* (?:Update File|Add File|Delete File|Move to): |\+\+\+ (?:b\/)?)(.+)$/.exec(line)
      const file = match?.[1]?.split('\t')[0]
      if (file && file !== '/dev/null' && !files.includes(file)) files.push(file)
    }
  }
  return files.length > 1 ? `${files[0]} 等 ${files.length} 个文件` : files[0] ?? '文件'
}
function shallowEqualSessionFields(left, right) {
  if (Object.is(left, right)) return true
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
  if (Array.isArray(left) || Array.isArray(right)) return false
  const leftKeys = Object.keys(left), rightKeys = Object.keys(right)
  if (leftKeys.length !== rightKeys.length) return false
  for (let i = 0; i < leftKeys.length; i++) {
    const key = leftKeys[i]
    if (!Object.hasOwn(right, key) || !Object.is(left[key], right[key])) return false
  }
  return true
}
function stabilizeSessionSummaryRow(prevRow, nextRow) {
  if (Object.is(prevRow, nextRow)) return prevRow
  if (!prevRow || !nextRow || typeof prevRow !== 'object' || typeof nextRow !== 'object') return nextRow
  const keepRetainedBy = prevRow.retainedBy !== nextRow.retainedBy
    && shallowEqualSessionFields(prevRow.retainedBy, nextRow.retainedBy)
  const keepProjectionValues = prevRow.projectionValues !== nextRow.projectionValues
    && shallowEqualSessionFields(prevRow.projectionValues, nextRow.projectionValues)
  const resolvedRetainedBy = keepRetainedBy ? prevRow.retainedBy : nextRow.retainedBy
  const resolvedProjectionValues = keepProjectionValues ? prevRow.projectionValues : nextRow.projectionValues
  const prevKeys = Object.keys(prevRow), nextKeys = Object.keys(nextRow)
  if (prevKeys.length === nextKeys.length) {
    let same = true
    for (let i = 0; i < nextKeys.length; i++) {
      const key = nextKeys[i]
      if (!Object.hasOwn(prevRow, key)) { same = false; break }
      const nextVal = key === 'retainedBy'
        ? resolvedRetainedBy
        : (key === 'projectionValues' ? resolvedProjectionValues : nextRow[key])
      if (!Object.is(prevRow[key], nextVal)) { same = false; break }
    }
    if (same) return prevRow
  }
  if (!keepRetainedBy && !keepProjectionValues) return nextRow
  return {
    ...nextRow,
    ...(keepRetainedBy ? { retainedBy: resolvedRetainedBy } : {}),
    ...(keepProjectionValues ? { projectionValues: resolvedProjectionValues } : {}),
  }
}
function stabilizeProjectionsBySession(prevMap, nextMap) {
  if (Object.is(prevMap, nextMap)) return prevMap
  if (!prevMap || !nextMap || typeof prevMap !== 'object' || typeof nextMap !== 'object') return nextMap
  const prevKeys = Object.keys(prevMap), nextKeys = Object.keys(nextMap)
  const stabilized = {}
  let allSame = prevKeys.length === nextKeys.length
  let anyReused = false
  for (let i = 0; i < nextKeys.length; i++) {
    const id = nextKeys[i]
    const nextEntry = nextMap[id]
    if (!Object.hasOwn(prevMap, id)) {
      allSame = false
      stabilized[id] = nextEntry
      continue
    }
    const prevEntry = prevMap[id]
    if (Object.is(prevEntry, nextEntry)) {
      stabilized[id] = prevEntry
      anyReused = true
      continue
    }
    if (prevEntry && nextEntry && typeof prevEntry === 'object' && typeof nextEntry === 'object') {
      const keepValues = prevEntry.values !== nextEntry.values
        && shallowEqualSessionFields(prevEntry.values, nextEntry.values)
      const resolvedValues = keepValues ? prevEntry.values : nextEntry.values
      const pKeys = Object.keys(prevEntry), nKeys = Object.keys(nextEntry)
      let entrySame = pKeys.length === nKeys.length
      if (entrySame) {
        for (let j = 0; j < nKeys.length; j++) {
          const k = nKeys[j]
          if (!Object.hasOwn(prevEntry, k)) { entrySame = false; break }
          const v = k === 'values' ? resolvedValues : nextEntry[k]
          if (!Object.is(prevEntry[k], v)) { entrySame = false; break }
        }
      }
      if (entrySame) {
        stabilized[id] = prevEntry
        anyReused = true
        continue
      }
      allSame = false
      stabilized[id] = keepValues ? { ...nextEntry, values: resolvedValues } : nextEntry
      if (keepValues) anyReused = true
      continue
    }
    allSame = false
    stabilized[id] = nextEntry
  }
  if (allSame) return prevMap
  return anyReused ? stabilized : nextMap
}
function stabilizeSessionListState(prev, next) {
  if (Object.is(prev, next)) return prev
  if (!next || typeof next !== 'object') return next
  if (!prev || typeof prev !== 'object') return next
  let ids = next.ids
  if (Array.isArray(prev.ids) && Array.isArray(next.ids) && prev.ids !== next.ids && prev.ids.length === next.ids.length) {
    let sameIds = true
    for (let i = 0; i < prev.ids.length; i++) {
      if (!Object.is(prev.ids[i], next.ids[i])) { sameIds = false; break }
    }
    if (sameIds) ids = prev.ids
  }
  let byId = next.byId
  if (prev.byId && next.byId && typeof prev.byId === 'object' && typeof next.byId === 'object' && prev.byId !== next.byId) {
    const prevById = prev.byId, nextById = next.byId
    const prevKeys = Object.keys(prevById), nextKeys = Object.keys(nextById)
    const mergedById = {}
    let sameById = prevKeys.length === nextKeys.length
    let reusedAny = false
    for (let i = 0; i < nextKeys.length; i++) {
      const id = nextKeys[i]
      if (!Object.hasOwn(prevById, id)) {
        sameById = false
        mergedById[id] = nextById[id]
        continue
      }
      const prevRow = prevById[id]
      const row = stabilizeSessionSummaryRow(prevRow, nextById[id])
      mergedById[id] = row
      if (row === prevRow) reusedAny = true
      else sameById = false
    }
    byId = sameById ? prevById : (reusedAny ? mergedById : nextById)
  }
  const hasProjections = Object.hasOwn(next, 'projectionsBySession')
  const projectionsBySession = hasProjections
    ? stabilizeProjectionsBySession(prev.projectionsBySession, next.projectionsBySession)
    : undefined
  const prevTopKeys = Object.keys(prev), nextTopKeys = Object.keys(next)
  if (
    prevTopKeys.length === nextTopKeys.length
    && Object.is(ids, prev.ids)
    && Object.is(byId, prev.byId)
    && (!hasProjections || Object.is(projectionsBySession, prev.projectionsBySession))
  ) {
    let allTopSame = true
    for (let i = 0; i < nextTopKeys.length; i++) {
      const key = nextTopKeys[i]
      if (key === 'ids' || key === 'byId' || key === 'projectionsBySession') continue
      if (!Object.hasOwn(prev, key) || !Object.is(prev[key], next[key])) { allTopSame = false; break }
    }
    if (allTopSame) return prev
  }
  if (
    ids === next.ids
    && byId === next.byId
    && (!hasProjections || projectionsBySession === next.projectionsBySession)
  ) {
    return next
  }
  return {
    ...next,
    ...(Object.hasOwn(next, 'ids') ? { ids } : {}),
    ...(Object.hasOwn(next, 'byId') ? { byId } : {}),
    ...(hasProjections ? { projectionsBySession } : {}),
  }
}
function adaptSessionListStore(listStore, options = {}) {
  const rawList = cordisKey(listStore)
  if (!rawList || typeof rawList.getSnapshot !== 'function' || typeof rawList.set !== 'function') return () => {}
  if (rawList.__kodeSessionListAdapted) return () => {}
  const hadOwnGetSnapshot = Object.hasOwn(rawList, 'getSnapshot')
  const hadOwnSet = Object.hasOwn(rawList, 'set')
  const prevGetSnapshot = rawList.getSnapshot
  const prevSet = rawList.set
  const originalGetSnapshot = prevGetSnapshot.bind(rawList)
  const originalSet = prevSet.bind(rawList)
  const doc = options.document ?? (typeof document !== 'undefined' ? document : undefined)
  const raf = options.requestAnimationFrame ?? (typeof requestAnimationFrame === 'function' ? requestAnimationFrame : undefined)
  const caf = options.cancelAnimationFrame ?? (typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : undefined)
  const setTimer = options.setTimeout ?? setTimeout
  const clearTimer = options.clearTimeout ?? clearTimeout
  const frameIntervalMs = Number.isFinite(options.frameIntervalMs) && options.frameIntervalMs > 0 ? options.frameIntervalMs : 16
  const hiddenIntervalMs = Number.isFinite(options.hiddenIntervalMs) && options.hiddenIntervalMs > 0 ? options.hiddenIntervalMs : 250
  let published = stabilizeSessionListState(null, originalGetSnapshot())
  let latest = published
  let cooldownActive = false
  let pendingFlush = false
  let rafHandle = 0
  let timerHandle = null
  let usingHiddenTimer = false
  let disposed = false
  const isHidden = () => Boolean(doc?.hidden)
  const cancelScheduled = () => {
    if (rafHandle && typeof caf === 'function') caf(rafHandle)
    rafHandle = 0
    if (timerHandle !== null) clearTimer(timerHandle)
    timerHandle = null
    usingHiddenTimer = false
  }
  const onCooldownBoundary = () => {
    rafHandle = 0
    timerHandle = null
    usingHiddenTimer = false
    if (disposed) return
    if (!pendingFlush || Object.is(published, latest)) {
      cooldownActive = false
      pendingFlush = false
      return
    }
    pendingFlush = false
    scheduleCooldown()
    const nextToPublish = latest
    published = nextToPublish
    originalSet(nextToPublish)
  }
  function scheduleCooldown() {
    if (disposed) return
    cancelScheduled()
    const hidden = isHidden()
    if (!hidden && typeof raf === 'function') {
      usingHiddenTimer = false
      rafHandle = raf(onCooldownBoundary)
      return
    }
    usingHiddenTimer = hidden
    timerHandle = setTimer(onCooldownBoundary, hidden ? hiddenIntervalMs : frameIntervalMs)
    timerHandle?.unref?.()
  }
  const onVisibilityChange = () => {
    if (disposed || isHidden() || !cooldownActive || !usingHiddenTimer) return
    scheduleCooldown()
  }
  Object.defineProperty(rawList, '__kodeSessionListAdapted', { value: true, configurable: true })
  rawList.getSnapshot = () => latest
  rawList.set = next => {
    const stabilized = stabilizeSessionListState(latest, next)
    if (Object.is(stabilized, latest)) return
    latest = stabilized
    if (disposed) {
      published = latest
      originalSet(latest)
      return
    }
    if (!cooldownActive) {
      cooldownActive = true
      pendingFlush = false
      scheduleCooldown()
      published = latest
      originalSet(latest)
      return
    }
    pendingFlush = true
  }
  doc?.addEventListener?.('visibilitychange', onVisibilityChange)
  return () => {
    if (disposed) return
    disposed = true
    cancelScheduled()
    doc?.removeEventListener?.('visibilitychange', onVisibilityChange)
    delete rawList.__kodeSessionListAdapted
    if (hadOwnGetSnapshot) rawList.getSnapshot = prevGetSnapshot
    else delete rawList.getSnapshot
    if (hadOwnSet) rawList.set = prevSet
    else delete rawList.set
    if (!Object.is(published, latest)) {
      published = latest
      originalSet(latest)
    }
  }
}
function installSessionListAdapter(ctx) {
  if (!ctx?.sessions?.list) return () => {}
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => adaptSessionListStore(ctx.sessions?.list), 'kode.sessions-list-adapter')
    return () => {}
  }
  return adaptSessionListStore(ctx.sessions.list)
}
/** Native dsh menus and modal; Agent occupies the preset seat, model stays in the composer. */
