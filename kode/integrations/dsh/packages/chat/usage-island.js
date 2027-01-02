import { IslandHistory, IslandRawDetails, readIslandUsage } from './usage-island-history.js'
/** Shared by the DSH overlay and the Tauri monitor. */
const defaultIslandAppearance = { tokenIsland: true, tokenPeriod: 'today' }
const desktopIdleActivity = { state: 'idle', label: 'Kode 用量' }
const idleIslandActivity = { state: 'idle', label: '全局：所有会话空闲' }
// Trailing room below the HUD so its rounded corners and shadow are never clipped.
const hudGutter = 8

// This file is inlined into the Chat bundle, whose `h` is plain
// React.createElement, so its copy never sees the Client's kodeTextProps
// wrapper in src/agent-client.js. The workbench bindings pass the same `kode`
// locale here: exact Chinese sources in display props/children are dictionary
// keys, while composite copy goes through kodeT with {name} placeholders.
const interpolateIsland = (template, params) => params
  ? template.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
  : template
let islandTranslate = interpolateIsland
const kodeT = (key, params) => islandTranslate(key, params)
const KODE_TEXT_PROPS = new Set(['title', 'aria-label', 'ariaLabel', 'placeholder', 'label', 'alt',
  'closeLabel', 'description', 'submenuBackLabel', 'text', 'empty', 'emptyText', 'emptyMessage',
  'note', 'hint', 'summary', 'detail', 'tagline', 'subtitle', 'helpText', 'disabledReason',
  'clearLabel', 'searchLabel', 'selectedLabel', 'backLabel'])
const KODE_DATA_FIELDS = new Set([...KODE_TEXT_PROPS, 'children'])
function islandTextData(value, depth = 0) {
  if (typeof value === 'string') return islandTranslate(value)
  if (depth > 2 || !value || typeof value !== 'object' || value.$$typeof || value.nodeType) return value
  let result
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const translated = islandTextData(value[i], depth + 1)
      if (translated !== value[i]) (result ??= value.slice())[i] = translated
    }
  } else {
    for (const [key, entry] of Object.entries(value)) {
      if (!KODE_DATA_FIELDS.has(key)) continue
      const translated = islandTextData(entry, depth + 1)
      if (translated !== entry) (result ??= { ...value })[key] = translated
    }
  }
  return result ?? value
}
function islandTextProps(props, hasChildren) {
  if (!props || typeof props !== 'object') return props
  let result
  for (const [key, value] of Object.entries(props)) {
    if (!KODE_TEXT_PROPS.has(key) && !(key === 'children' && !hasChildren)) continue
    const translated = islandTextData(value)
    if (translated !== value) (result ??= { ...props })[key] = translated
  }
  return result ?? props
}
const islandH = createElement => (type, props, ...children) => createElement(type,
  islandTextProps(props, children.length > 0), ...children.map(child => islandTextData(child)))

// The native window has square corners; CSS owns only the two bottom corners.
// Paint through the camera clearance, so the real cutout and wings form one bar.
// The notch button never becomes the 3-column grid itself: WebKit degrades a
// `<button>` grid container, so an inner `.kode-token-notch-grid` owns the layout.
// Non-camera windows size compactly to their content so the pill never stretches
// into an empty black gap in the middle.
export const nativeIslandStyle = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;min-height:100%;overflow:hidden;background:transparent;color-scheme:dark;color:#f3f6fc;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
html[data-theme=light],html[data-theme=light] body{color-scheme:light;color:#0f172a}
.kode-token-rail,.kode-token-rail[data-dsh=true]{width:100%;height:var(--kode-menu-height,28px);min-height:var(--kode-menu-height,28px)}
.kode-token-rail .kode-token-notch,.kode-token-rail .kode-token-notch:hover,.kode-token-rail[data-dsh=true] .kode-token-notch,.kode-token-rail[data-dsh=true] .kode-token-notch:hover{min-width:0;width:max-content;max-width:100%;height:min(var(--kode-menu-height,28px),100dvh);margin:0;border:1px solid var(--island-line,rgba(255,255,255,.16));border-radius:999px;corner-shape:round;background-color:var(--nb-surface-notch,rgba(18,22,34,.88));backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:none}
html:not([data-kode-menu-camera=true]) .kode-token-rail .kode-token-notch[aria-expanded=false],html:not([data-kode-menu-camera=true]) .kode-token-rail[data-dsh=true] .kode-token-notch[aria-expanded=false]{min-width:0;width:max-content;max-width:100%}
.kode-token-notch{-webkit-appearance:none;appearance:none;margin:0;isolation:isolate;overflow:hidden}
.kode-token-notch-grid{display:flex;align-items:center;justify-content:center;width:100%;height:100%;gap:inherit}
html:not([data-kode-menu-camera=true]) .kode-token-notch-grid{justify-content:center;gap:6px}
html:not([data-kode-menu-camera=true]) .kode-island-host,html:not([data-kode-menu-camera=true]) .kode-island-usage{flex-shrink:0;min-width:auto}
html:not([data-kode-menu-camera=true]) .kode-island-usage{margin-left:0}
html:not([data-kode-menu-camera=true]) .kode-island-usage:empty{display:none}
.kode-island-camera-gap{display:none}
.kode-token-panel{max-height:calc(100dvh - 4px);box-shadow:none}
button,input{font:inherit}
html[data-kode-menu-camera=true] .kode-token-notch,html[data-kode-menu-camera=true] .kode-token-notch:hover,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true] .kode-token-notch,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true] .kode-token-notch:hover{display:block;position:absolute;top:0;left:calc(var(--kode-camera-center,216px) - var(--kode-camera-gap,185px)/2 - var(--kode-wing-width,116px));width:calc(var(--kode-camera-gap,185px) + var(--kode-wing-width,116px)*2);min-width:0;max-width:none;height:min(var(--kode-menu-height,32px),100dvh);gap:0;padding:0;border:0;border-radius:0 0 15px 15px;background-color:var(--nb-surface-notch,rgba(18,22,34,.88));backdrop-filter:none;-webkit-backdrop-filter:none;box-shadow:inset 1px 0 0 var(--island-line,rgba(255,255,255,.16)),inset -1px 0 0 var(--island-line,rgba(255,255,255,.16)),inset 0 -1px 0 var(--island-line,rgba(255,255,255,.16))}
html[data-kode-menu-camera=true] .kode-token-notch-grid{display:grid;grid-template-columns:var(--kode-wing-width,116px) var(--kode-camera-gap,185px) var(--kode-wing-width,116px);align-items:center;width:100%;height:100%}
html[data-kode-menu-camera=true] .kode-island-name{display:none}
html[data-kode-menu-camera=true] .kode-island-host,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true] .kode-island-host{grid-column:1;grid-row:1;min-width:0;overflow:hidden;justify-content:flex-end;height:100%;gap:5px;padding:0 9px}
html[data-kode-menu-camera=true] .kode-island-camera-gap{display:block;grid-column:2;grid-row:1;width:var(--kode-camera-gap,185px);height:100%;pointer-events:none}
html[data-kode-menu-camera=true] .kode-island-usage,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true] .kode-island-usage{grid-column:3;grid-row:1;min-width:0;overflow:hidden;align-items:center;justify-content:flex-start;height:100%;margin:0;padding:0 9px;gap:5px}
html[data-kode-menu-camera=true] .kode-island-period-label,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true] .kode-island-period-label{display:block}
:is(html[data-kode-scene-motion],body[data-kode-scene-motion]) :is(.kode-token-rail,.kode-token-rail[data-dsh=true]) :is(.kode-token-notch,.kode-token-notch:hover){background-color:var(--nb-surface-notch,rgba(18,22,34,.88));backdrop-filter:none;-webkit-backdrop-filter:none}
@media(prefers-reduced-transparency:reduce){:is(.kode-token-rail,.kode-token-rail[data-dsh=true],html[data-kode-menu-camera=true] .kode-token-rail,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true],:is(html[data-kode-scene-motion],body[data-kode-scene-motion]) .kode-token-rail[data-dsh=true]) :is(.kode-token-notch,.kode-token-notch:hover){background-color:var(--nb-surface-solid,#111521);background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}}
@media(prefers-contrast:more){:is(.kode-token-rail,.kode-token-rail[data-dsh=true],html[data-kode-menu-camera=true] .kode-token-rail,html[data-kode-menu-camera=true] .kode-token-rail[data-dsh=true],:is(html[data-kode-scene-motion],body[data-kode-scene-motion]) .kode-token-rail[data-dsh=true]) :is(.kode-token-notch,.kode-token-notch:hover){background-color:var(--nb-surface-solid,#111521);background-image:none;border-color:var(--nb-border);backdrop-filter:none;-webkit-backdrop-filter:none}}
`

function usageNumber(value) {
  if (!Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}
const USAGE_USD = '\x24'

function formatUsageCost(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value === 0) return `${USAGE_USD}0.00`
  if (value < 0.01) return `<${USAGE_USD}0.01`
  if (value >= 1000) return USAGE_USD + new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
  return USAGE_USD + value.toFixed(2)
}
function formatUsageCostExact(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value > 0 && value < 0.01) return USAGE_USD + value.toFixed(4)
  return USAGE_USD + value.toFixed(2)
}
const quotaCatalogOrder = ['codex', 'claude', 'antigravity', 'cursor', 'copilot', 'tcodex', 'gemini', 'tclaude', 'kimi']
function canonicalQuotaKey(backend) {
  const key = String(backend ?? '').trim().toLowerCase()
  return key === 'agy' ? 'antigravity' : key
}
function isQuotaBackendVisible(backend, preferences) {
  if ((preferences?.quotaMode ?? 'auto') !== 'custom') return true
  const key = canonicalQuotaKey(backend)
  if (!key) return true
  if (preferences?.autoIncludeNew !== false) {
    return !(preferences?.excluded ?? []).some(id => canonicalQuotaKey(id) === key)
  }
  return (preferences?.included ?? []).some(id => canonicalQuotaKey(id) === key)
}
function toggleQuotaBackendPatch(preferences, rawKey, detectedKeys = []) {
  const key = canonicalQuotaKey(rawKey)
  const detected = [...new Set(detectedKeys.map(canonicalQuotaKey).filter(Boolean))]
  const mode = preferences?.quotaMode ?? 'auto'
  const autoIncludeNew = preferences?.autoIncludeNew !== false
  if (mode === 'auto') {
    return {
      quotaMode: 'custom',
      autoIncludeNew: true,
      excluded: [key],
      included: detected.filter(id => id !== key),
    }
  }
  if (autoIncludeNew) {
    const excluded = new Set((preferences?.excluded ?? []).map(canonicalQuotaKey).filter(Boolean))
    if (excluded.has(key)) excluded.delete(key); else excluded.add(key)
    const nextExcluded = [...excluded]
    return {
      quotaMode: 'custom',
      autoIncludeNew: true,
      excluded: nextExcluded,
      included: detected.filter(id => !excluded.has(id)),
    }
  }
  const included = new Set((preferences?.included ?? []).map(canonicalQuotaKey).filter(Boolean))
  if (included.has(key)) included.delete(key); else included.add(key)
  const nextIncluded = [...included]
  return {
    quotaMode: 'custom',
    autoIncludeNew: false,
    included: nextIncluded,
    excluded: detected.filter(id => !included.has(id)),
  }
}
function resolveQuotaRingSpec(backend, entries = [], preferences = null) {
  const key = canonicalQuotaKey(backend)
  const spec = key ? preferences?.quotaRings?.[key] : null
  if (!spec || typeof spec.outer !== 'string' || !entries.length) return null
  const outer = entries.find(entry => entry.key === spec.outer) ?? entries[0] ?? null
  if (!outer) return null
  const innerKey = typeof spec.inner === 'string' && spec.inner !== 'none' ? spec.inner : null
  const inner = innerKey ? (entries.find(entry => entry.key === innerKey && entry.key !== outer.key) ?? null) : null
  return { outer, inner }
}
function buildQuotaRingPatch(preferences, backend, which, entryKey, entries = []) {
  const key = canonicalQuotaKey(backend)
  const existing = resolveQuotaRingSpec(key, entries, preferences)
  let outer = existing?.outer?.key ?? entries[0]?.key ?? ''
  let inner = existing ? (existing.inner?.key ?? null) : (entries[1]?.key ?? null)
  if (which === 'outer') {
    outer = entryKey
    if (inner === outer) inner = null
  } else {
    if (!entryKey || entryKey === 'none') {
      inner = null
    } else if (entryKey === outer) {
      const alt = entries.find(entry => entry.key !== entryKey)?.key ?? null
      if (alt) { outer = alt; inner = entryKey } else { inner = null }
    } else {
      inner = entryKey
    }
  }
  return {
    quotaRings: {
      ...(preferences?.quotaRings ?? {}),
      [key]: { outer, inner },
    },
  }
}
const usagePalette = ['#60a5fa', '#a78bfa', '#38bdf8', '#f5b942', '#e6a58b', '#ef96bd', '#94a3b8', '#d5b899']
const usageDimensions = { backend: 'Agent', model: '模型', source: '设备' }
const usageBackendNames = {codex:'Codex',tcodex:'TCodex',claude:'Claude',tclaude:'TClaude','claude-internal':'Claude Int',codebuddy:'CodeBuddy',antigravity:'Antigravity',agy:'Antigravity',cursor:'Cursor',dsh:'DSH',opencode:'OpenCode',gemini:'Gemini',kimi:'Kimi',pi:'Pi',amp:'Amp',copilot:'Copilot',grok:'Grok',kiro:'Kiro',droid:'Droid'}
// Built-in notch icons keep original brand colors on transparent backgrounds:
// - 4 native transparent colorful marks (`claude`, `antigravity`, `gemini`, `amp`)
// - 4 de-boxed transparent colorful marks (`codex`, `codebuddy`, `kiro`, `kode`)
// - 7 native monochrome white marks rendered via theme-adaptive CSS mask (`cursor`, `copilot`, `kimi`, `opencode`, `pi`, `grok`, `droid`)
const builtinNotchAvatars = {
  codex: { type: 'codex-transparent', mask: false },
  tcodex: { type: 'codex-transparent', mask: false },
  claude: { type: 'claude', mask: false },
  tclaude: { type: 'claude', mask: false },
  'claude-code': { type: 'claude', mask: false },
  claudecode: { type: 'claude', mask: false },
  'claude-internal': { type: 'claude', mask: false },
  codebuddy: { type: 'codebuddy-transparent', mask: false },
  tcodebuddy: { type: 'codebuddy-transparent', mask: false },
  antigravity: { type: 'antigravity', mask: false },
  agy: { type: 'antigravity', mask: false },
  gemini: { type: 'gemini', mask: false },
  amp: { type: 'amp', mask: false },
  kiro: { type: 'kiro-transparent', mask: false },
  'kiro-cli': { type: 'kiro-transparent', mask: false },
  dsh: { type: 'kode-transparent', mask: false },
  kode: { type: 'kode-transparent', mask: false },
  'deepseek-harness': { type: 'kode-transparent', mask: false },
  cursor: { type: 'cursor-mono', mask: true },
  'cursor-agent': { type: 'cursor-mono', mask: true },
  copilot: { type: 'copilot-mono', mask: true },
  'github-copilot': { type: 'copilot-mono', mask: true },
  githubcopilot: { type: 'copilot-mono', mask: true },
  kimi: { type: 'kimi-mono', mask: true },
  opencode: { type: 'opencode-mono', mask: true },
  pi: { type: 'pi-mono', mask: true },
  grok: { type: 'grok-mono', mask: true },
  droid: { type: 'droid-mono', mask: true },
}
const usageBackendMonograms = {copilot:'CP',gemini:'GM',kimi:'KM',opencode:'OC',pi:'PI',amp:'AM',grok:'GK',kiro:'KR',droid:'DR'}

function usageGroupRows(rows, dimension) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[dimension] || '未知'
    let group = groups.get(key)
    if (!group) { group = { key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0, cost_usd: 0 }; groups.set(key, group) }
    for (const field of ['input_tokens', 'output_tokens', 'cached_tokens', 'total_tokens', 'requests']) group[field] += row[field] ?? 0
    if (Number.isFinite(row.cost_usd)) group.cost_usd += row.cost_usd
  }
  return [...groups.values()].sort((a, b) => b.total_tokens - a.total_tokens || a.key.localeCompare(b.key))
}
export function usageView(snapshot, period, dimension, selected, now = new Date(), startAt = null) {
  const names = new Map(dimension === 'source' ? (snapshot?.devices ?? []).map(device => [device.id, device.name]) : [])
  const groups = usageGroupRows(snapshot?.rows ?? [], dimension).map((row, index) => ({ ...row, label: names.get(row.key) ?? (dimension === "backend" ? usageBackendNames[row.key] : null) ?? row.key, color: usagePalette[index % usagePalette.length] }))
  const chosen = new Set(selected ?? groups.map(row => row.key)), rows = groups.filter(row => chosen.has(row.key))
  const totals = { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0, cost_usd: 0 }
  for (const row of rows) for (const field of Object.keys(totals)) totals[field] += row[field] ?? 0
  const pad = n => String(n).padStart(2, '0'), dateKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const buckets = new Map((snapshot?.timeline ?? []).map(bucket => [bucket.date, usageGroupRows(bucket.rows, dimension)]))
  const keys = []
  const firstRecord = [...buckets.keys()].sort().find(key => buckets.get(key).some(row => chosen.has(row.key) && row.total_tokens > 0))
  const startDate = startAt === null ? null : new Date(startAt)
  let first = firstRecord
  if (startDate) {
    first = dateKey(startDate)
    if (period === 'today') first += `T${pad(startDate.getHours())}:00`
    else if (period === 'all') first = first.slice(0, 7)
  }
  if (first) {
    const parts = first.split(/[-T:]/).map(Number)
    const cursor = new Date(parts[0], parts[1] - 1, parts[2] ?? 1, parts[3] ?? 0)
    while (cursor <= now) {
      keys.push(period === 'today' ? `${dateKey(cursor)}T${pad(cursor.getHours())}:00` : period === 'month' ? dateKey(cursor) : dateKey(cursor).slice(0, 7))
      if (period === 'today') cursor.setHours(cursor.getHours() + 1)
      else if (period === 'month') cursor.setDate(cursor.getDate() + 1)
      else cursor.setMonth(cursor.getMonth() + 1)
    }
  }
  const timeline = keys.map(key => {
    const values = new Map((buckets.get(key) ?? []).map(row => [row.key, row.total_tokens]))
    const layers = rows.map(row => ({ key: row.key, label: row.label, color: row.color, value: values.get(row.key) ?? 0 }))
    return { key, layers, total: layers.reduce((sum, row) => sum + row.value, 0) }
  })
  return { groups, rows, totals, timeline, max: Math.max(1, ...timeline.map(bucket => bucket.total)) }
}
export function buildDshDotView(snapshot, dailySnapshot, period, bucketPeriod, range, rangeEnd, dimension, selected, rows) {
  const pad = n => String(n).padStart(2, '0')
  const dayKey = date => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  const parseLocalDay = text => {
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(text ?? ''))
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
  }
  const buildFromDailyTimeline = (timelineBuckets, startDate, endDate, futureAfter = null) => {
    const rawByDay = new Map()
    for (const bucket of timelineBuckets ?? []) {
      const k = String(bucket?.date ?? '').slice(0, 10)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k)) continue
      const existing = rawByDay.get(k)
      if (existing) existing.push(...(bucket.rows ?? []))
      else rawByDay.set(k, [...(bucket.rows ?? [])])
    }
    const map = new Map([...rawByDay.entries()].map(([k, list]) => [k, usageGroupRows(list, dimension)]))
    const items = []
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate())
    const last = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate())
    while (cursor <= last) {
      const key = dayKey(cursor)
      if (futureAfter && key > futureAfter) {
        items.push({ key, layers: [], total: 0, future: true })
      } else {
        const values = new Map((map.get(key) ?? []).map(row => [row.key, row.total_tokens]))
        const layers = rows.map(row => ({ key: row.key, label: row.label, color: row.color, value: values.get(row.key) ?? 0 }))
        items.push({ key, layers, total: layers.reduce((sum, row) => sum + row.value, 0), future: false })
      }
      cursor.setDate(cursor.getDate() + 1)
    }
    const max = Math.max(1, ...items.filter(item => !item.future).map(item => item.total))
    return { timeline: items, max }
  }

  // 1. Preset "本月": full calendar month (Day 1 .. last day of month) in week-column × weekday-row matrix,
  //    marking unreached days after today as empty slots.
  if (period === 'month' && !range) {
    const nowDate = new Date(rangeEnd)
    const year = nowDate.getFullYear(), month = nowDate.getMonth()
    const todayStr = dayKey(nowDate)
    const monthStart = new Date(year, month, 1)
    const monthEnd = new Date(year, month + 1, 0)
    const { timeline, max } = buildFromDailyTimeline(snapshot?.timeline, monthStart, monthEnd, todayStr)
    const elapsedDays = Math.min(monthEnd.getDate(), nowDate.getDate())
    const activeDays = timeline.filter(item => !item.future && item.total > 0).length
    return {
      period: 'month',
      timeline,
      max,
      meta: kodeT('本月 {days} 天（已过 {elapsed} 天 · 活跃 {active} 天） · 峰值 {peak}', {
        days: timeline.length, elapsed: elapsedDays, active: activeDays, peak: usageNumber(max),
      }),
    }
  }

  // 2. "全部" (or custom range > 120d where bucketPeriod === 'all'): GitHub-style daily contribution calendar!
  //    Preset "全部" always spans at least a full 52-week rolling year (53 week columns across 12 months),
  //    extending earlier to Sunday if older usage exists.
  if (period === 'all' || bucketPeriod === 'all') {
    const endRaw = new Date(rangeEnd)
    const endDate = new Date(endRaw.getFullYear(), endRaw.getMonth(), endRaw.getDate())
    const endWeekSunday = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - endDate.getDay())
    const rollingYearStart = new Date(endWeekSunday.getFullYear(), endWeekSunday.getMonth(), endWeekSunday.getDate() - 52 * 7)
    const resolveAllStart = earliestStr => {
      if (range) return new Date(new Date(range.since).getFullYear(), new Date(range.since).getMonth(), new Date(range.since).getDate())
      const earliest = parseLocalDay(earliestStr)
      if (!earliest || earliest >= rollingYearStart) return rollingYearStart
      return new Date(earliest.getFullYear(), earliest.getMonth(), earliest.getDate() - earliest.getDay())
    }

    if (dailySnapshot?.timeline?.length) {
      const sortedDates = dailySnapshot.timeline.map(b => String(b.date ?? '').slice(0, 10)).filter(Boolean).sort()
      const startDate = resolveAllStart(sortedDates[0])
      const { timeline, max } = buildFromDailyTimeline(dailySnapshot.timeline, startDate, endDate)
      const activeDays = timeline.filter(item => item.total > 0).length
      const meta = range
        ? kodeT('共 {days} 天 · 活跃 {active} 天 · 峰值 {peak}', { days: timeline.length, active: activeDays, peak: usageNumber(max) })
        : kodeT('近 {weeks} 周 · 活跃 {active} 天 · 峰值 {peak}', { weeks: Math.ceil(timeline.length / 7), active: activeDays, peak: usageNumber(max) })
      return { period: 'all', timeline, max, meta }
    }

    const dailyList = snapshot?.daily ?? []
    const dailyMap = new Map(dailyList.map(day => [day.date, day]))
    const dayTotalAndLayers = day => {
      if (!day || selected?.length === 0) return { layers: [], total: 0 }
      if (dimension === 'backend' && day.by_backend) {
        const layers = rows.map(row => ({ key: row.key, label: row.label, color: row.color, value: day.by_backend[row.key] ?? 0 }))
        const total = selected === null ? day.total_tokens : layers.reduce((sum, row) => sum + row.value, 0)
        return { layers, total }
      }
      return { layers: [], total: selected === null ? day.total_tokens : 0 }
    }
    const firstRecorded = dailyList.find(day => dayTotalAndLayers(day).total > 0)?.date ?? dailyList[0]?.date
    const startDate = resolveAllStart(firstRecorded)
    const items = []
    const cursor = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate())
    while (cursor <= endDate) {
      const key = dayKey(cursor)
      const { layers, total } = dayTotalAndLayers(dailyMap.get(key))
      items.push({ key, layers, total, future: false })
      cursor.setDate(cursor.getDate() + 1)
    }
    const max = Math.max(1, ...items.map(item => item.total))
    const activeDays = items.filter(item => item.total > 0).length
    const meta = range
      ? kodeT('共 {days} 天 · 活跃 {active} 天 · 峰值 {peak}', { days: items.length, active: activeDays, peak: usageNumber(max) })
      : kodeT('近 {weeks} 周 · 活跃 {active} 天 · 峰值 {peak}', { weeks: Math.ceil(items.length / 7), active: activeDays, peak: usageNumber(max) })
    return { period: 'all', timeline: items, max, meta }
  }

  // 3. Custom range <= 120d (both 2..120d daily and <= 2d hourly aggregated to calendar days):
  const sinceDate = range ? new Date(range.since) : new Date(rangeEnd)
  const untilDate = range ? new Date(range.until) : new Date(rangeEnd)
  const { timeline, max } = buildFromDailyTimeline(snapshot?.timeline, sinceDate, untilDate)
  const activeDays = timeline.filter(item => item.total > 0).length
  return {
    period: 'custom',
    timeline,
    max,
    meta: kodeT('共 {days} 天 · 活跃 {active} 天 · 峰值 {peak}', { days: timeline.length, active: activeDays, peak: usageNumber(max) }),
  }
}

function usagePeriod(period, since, now = Date.now()) {
  if (period !== 'custom') return period
  const duration = now - since
  return duration <= 2 * 86400000 ? 'today' : duration <= 120 * 86400000 ? 'month' : 'all'
}
function monotoneTangents(points) {
  const n = points.length
  if (n <= 1) return [0]
  const slopes = []
  for (let i = 0; i < n - 1; i++) {
    const dx = points[i + 1][0] - points[i][0]
    slopes.push(dx === 0 ? 0 : (points[i + 1][1] - points[i][1]) / dx)
  }
  const tangents = new Array(n)
  tangents[0] = slopes[0]
  tangents[n - 1] = slopes[n - 2]
  for (let i = 1; i < n - 1; i++) {
    tangents[i] = slopes[i - 1] * slopes[i] <= 0 ? 0 : (slopes[i - 1] + slopes[i]) / 2
  }
  for (let i = 0; i < n - 1; i++) {
    if (slopes[i] === 0) {
      tangents[i] = 0
      tangents[i + 1] = 0
    } else {
      const a = tangents[i] / slopes[i], b = tangents[i + 1] / slopes[i], s = a * a + b * b
      if (s > 9) {
        const scale = 3 / Math.sqrt(s)
        tangents[i] = scale * a * slopes[i]
        tangents[i + 1] = scale * b * slopes[i]
      }
    }
  }
  return tangents
}
function usageAreaPaths(view) {
  const { timeline, rows, max } = view
  if (!timeline.length) return []
  const base = timeline.map(() => 0)
  return rows.map(row => {
    const lower = [...base]
    timeline.forEach((bucket, index) => { base[index] += bucket.layers.find(layer => layer.key === row.key)?.value ?? 0 })
    if (timeline.length === 1) {
      const yTop = (100 - base[0] / max * 88).toFixed(2)
      const yLow = (100 - lower[0] / max * 88).toFixed(2)
      const line = `M0.00 ${yTop} L560.00 ${yTop}`
      const area = `${line} L560.00 ${yLow} L0.00 ${yLow} Z`
      return { key: row.key, label: row.label, color: row.color, line, area }
    }
    const points = values => values.map((value, index) => [index * 560 / (values.length - 1), 100 - value / max * 88])
    const upper = points(base), bottom = points(lower)
    const mUp = monotoneTangents(upper), mLow = monotoneTangents(bottom)
    let line = `M${upper[0][0].toFixed(2)} ${upper[0][1].toFixed(2)}`
    for (let i = 0; i < upper.length - 1; i++) {
      const dx = (upper[i + 1][0] - upper[i][0]) / 3
      const cp1x = upper[i][0] + dx, cp1y = upper[i][1] + mUp[i] * dx
      const cp2x = upper[i + 1][0] - dx, cp2y = upper[i + 1][1] - mUp[i + 1] * dx
      line += ` C${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${upper[i + 1][0].toFixed(2)} ${upper[i + 1][1].toFixed(2)}`
    }
    let back = ` L${bottom[bottom.length - 1][0].toFixed(2)} ${bottom[bottom.length - 1][1].toFixed(2)}`
    for (let i = bottom.length - 2; i >= 0; i--) {
      const dx = (bottom[i + 1][0] - bottom[i][0]) / 3
      const cp1x = bottom[i + 1][0] - dx, cp1y = bottom[i + 1][1] - mLow[i + 1] * dx
      const cp2x = bottom[i][0] + dx, cp2y = bottom[i][1] + mLow[i] * dx
      back += ` C${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${bottom[i][0].toFixed(2)} ${bottom[i][1].toFixed(2)}`
    }
    return { key: row.key, label: row.label, color: row.color, line, area: line + back + ' Z' }
  })
}
function usageDateTime(value) {
  const date = new Date(value), pad = n => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
function usageDefaultStart(snapshot, period, end) {
  const first = (snapshot?.timeline ?? []).find(bucket => bucket.rows.some(row => row.total_tokens > 0))?.date
  if (first) return new Date(first.length === 7 ? `${first}-01T00:00` : first.length === 10 ? `${first}T00:00` : first).getTime()
  const start = new Date(end)
  start.setHours(0, 0, 0, 0)
  if (period === 'month') start.setDate(1)
  return period === 'all' ? end : start.getTime()
}
const islandExactNumber = new Intl.NumberFormat()
const islandClock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const quotaGroupNames = { 'gemini models': 'Gemini', 'claude and gpt models': 'Claude / GPT' }
const quotaStatusNames = { stale: '数据待更新', rate_limited: '刷新受限', unavailable: '暂不可用' }
const quotaStatusNotes = {
  'Refresh unavailable': '暂时无法刷新额度。',
  'Rate limited; retry in 5 minutes': '查询受限，5 分钟后可重试。',
  'Antigravity is not currently available in your location.': 'Antigravity 当前在您所在地区不可用。',
  'Antigravity account eligibility check failed.': 'Antigravity 账号资格校验失败。',
  'Antigravity CLI could not retrieve quota.': 'Antigravity CLI 暂时无法读取额度。',
  'Antigravity CLI returned no usable quota data.': 'Antigravity CLI 未返回可用的额度数据。',
  'Antigravity CLI exceeded its output limit.': 'Antigravity CLI 输出超出上限。',
  'Could not read Antigravity CLI output.': '无法读取 Antigravity CLI 输出。',
  'Antigravity quota request timed out.': 'Antigravity 额度查询超时。',
  'Could not run the Antigravity CLI.': '无法运行 Antigravity CLI。',
}

function quotaGroups(windows = [], backend = '', name = '') {
  const groups = new Map()
  for (const window of windows) {
    const groupName = (window.group || window.label?.match(/^(.+) · Weekly$/i)?.[1] || '').trim()
    const key = [backend.toLowerCase(), name.toLowerCase()].includes(groupName.toLowerCase()) ? '' : groupName
    if (!groups.has(key)) groups.set(key, { key, label: quotaGroupNames[key.toLowerCase()] ?? (key || kodeT('通用')), other: [] })
    const group = groups.get(key)
    const period = window.window_minutes === 300 ? 'short' : window.window_minutes === 10080 ? 'week' : null
    if (period && !group[period]) group[period] = window
    else group.other.push(window)
  }
  return [...groups.values()]
}

function quotaTone(remaining) {
  if (!Number.isFinite(remaining)) return 'muted'
  return remaining <= 15 ? 'critical' : remaining <= 35 ? 'warning' : 'normal'
}

function quotaRingStroke(remaining, role = 'outer') {
  const tone = quotaTone(remaining)
  if (tone === 'critical') return 'var(--nb-crit,#ff7b74)'
  if (tone === 'warning') return 'var(--nb-warn,#f5b942)'
  return role === 'inner' ? 'var(--nb-ring-inner,#a78bfa)' : 'var(--nb-ring-outer,#5b9bff)'
}

function formatQuotaReset(window, now = new Date()) {
  const date = new Date(window?.resets_at_ms)
  const hasReset = window?.resets_at_ms > 0 && Number.isFinite(date.getTime())
  const resetTime = !hasReset ? '—' : date <= now ? kodeT('待刷新') : date.toDateString() === now.toDateString()
    ? islandClock.format(date) : (date.getMonth() + 1) + '/' + date.getDate() + ' ' + islandClock.format(date)
  const resetHint = hasReset ? kodeT('重置时间 {time}', { time: date.toLocaleString('zh-CN', { hour12: false }) }) : kodeT('暂无重置时间')
  return { date, hasReset, resetTime, resetHint }
}

export function renderBackendAvatar(h, backend, quotaSnapshot, size = 16, dotLevel = null, resolveAvatar = null) {
  const key = String(backend ?? '').trim().toLowerCase()
  const snapshotAvatar = quotaSnapshot?.avatars?.[key] ?? (key === 'agy' ? quotaSnapshot?.avatars?.antigravity : null) ?? null
  const isCustomGallery = Boolean(snapshotAvatar?.id && snapshotAvatar?.url)
  const resolved = isCustomGallery ? null : (resolveAvatar?.(key) ?? null)
  const builtin = !isCustomGallery && !resolveAvatar ? builtinNotchAvatars[key] : null
  const url = isCustomGallery
    ? snapshotAvatar.url
    : (resolved?.url ?? (builtin ? `/api/kode/avatars/media?type=${builtin.type}&state=idle` : (snapshotAvatar?.url ?? null)))
  const isMask = !isCustomGallery && Boolean((resolved ? resolved.mask : builtin?.mask) && url)
  const tint = resolved?.tint ?? null
  const name = usageBackendNames[key] ?? backend ?? '?'
  const monogram = resolved?.fallback ?? usageBackendMonograms[key] ?? String(name).slice(0, 2).toUpperCase()
  const maskStyle = { maskImage: `url("${url}")`, WebkitMaskImage: `url("${url}")`, ...(tint ? { '--kode-av-tint': tint } : {}) }
  return h('span', { className: 'kode-cli-avatar', 'data-backend': key, 'data-custom': isCustomGallery ? 'true' : undefined,
    style: { '--kode-av-size': size + 'px' }, 'aria-hidden': true },
    h('span', { className: 'kode-cli-avatar-art' },
      isMask
        ? h('span', { className: 'kode-cli-avatar-mask', style: maskStyle })
        : url ? h('img', { src: url, alt: '' }) : h('span', { className: 'kode-cli-avatar-monogram' }, monogram)),
    dotLevel && h('i', { className: 'kode-cli-dot', 'data-level': dotLevel }))
}

function accountWindowEntries(account) {
  const isAgy = account.backend === 'antigravity' || account.backend === 'agy'
  const entries = []
  for (const group of account.groups ?? []) {
    const prefix = isAgy ? `AGY · ${group.label}` : group.key ? group.label : ''
    if (group.short) entries.push({ key: `${group.key}:short`, shortLabel: isAgy ? `${group.label} 5h` : '5h', title: [prefix, '5h'].filter(Boolean).join(' · '), window: group.short })
    if (group.week) entries.push({ key: `${group.key}:week`, shortLabel: isAgy ? kodeT('{label} 周', { label: group.label }) : kodeT('周'), title: [prefix, kodeT('周')].filter(Boolean).join(' · '), window: group.week })
    group.other.forEach((window, index) => {
      const isMonthly = window.window_minutes === 43200 && (!window.label || window.label === 'Monthly')
      const periodName = isMonthly ? kodeT('月度') : (window.label || window.id || kodeT('订阅额度'))
      entries.push({ key: `${group.key}:other:${index}`, shortLabel: periodName, title: [prefix, periodName].filter(Boolean).join(' · '), window })
    })
  }
  return entries
}

function accountMinRemaining(account) {
  const values = (account?.windows ?? []).map(w => w.remaining_percent).filter(Number.isFinite)
  return values.length ? Math.max(0, Math.min(100, Math.min(...values))) : null
}

function accountDotTone(account) {
  if (account?.unauth) return 'muted'
  const min = accountMinRemaining(account)
  if (min === null) return account?.status ? 'warning' : 'muted'
  if (min <= 15) return 'critical'
  if (min <= 35 || account?.status === 'stale' || account?.status === 'rate_limited') return 'warning'
  return 'normal'
}

function quotaMissingMessage(backend) {
  const name = usageBackendNames[backend] ?? backend
  return kodeT('{name}：本机额度接口未返回额度；请确认本机 CLI 已登录且当前账号支持额度查询。', { name })
}

function formatAccountMeta(account) {
  const { credits, status, method } = account
  const balance = credits?.unlimited ? kodeT('不限额') : credits?.balance != null ? kodeT('余额 {balance}', { balance: credits.balance }) : ''
  const creditUsage = credits?.used != null && credits?.limit != null ? kodeT('积分 {used} / {limit}', { used: credits.used, limit: credits.limit }) : ''
  return [account.plan, balance, creditUsage,
    quotaStatusNames[status] ? kodeT(quotaStatusNames[status]) : (method === 'rollout_cache' ? kodeT('缓存') : '')].filter(Boolean).join(' · ')
}

function formatAccountHud(account, now = new Date()) {
  if (account.unauth) return [kodeT('{name} · 未读取到额度', { name: account.name }), quotaMissingMessage(account.backend)].join('\n')
  const head = [account.name, formatAccountMeta(account)].filter(Boolean).join(' · ')
  const entries = accountWindowEntries(account)
  if (!entries.length) {
    const note = account.message ? kodeT(quotaStatusNotes[account.message] ?? account.message) : quotaMissingMessage(account.backend)
    return `${head}\n${note}`
  }
  const lines = entries.map(({ title, window }) => {
    const rem = Math.round(Math.max(0, Math.min(100, window.remaining_percent)))
    const { hasReset, resetTime } = formatQuotaReset(window, now)
    return kodeT('{title}：剩 {rem}%{reset}', {
      title, rem, reset: hasReset ? kodeT('（{time} 重置）', { time: resetTime }) : '',
    })
  })
  return [head, ...lines].join('\n')
}

function buildQuotaHaloItems(snapshot, usageRows = []) {
  const accounts = (snapshot?.backends ?? [])
    .filter(account => !account.source || account.source === 'local')
    .map(account => {
      const name = usageBackendNames[account.backend] ?? account.backend
      return { ...account, name, groups: quotaGroups(account.windows, account.backend, name) }
    })
  const missing = snapshot ? [...new Set(usageRows
    .filter(row => !row.source || row.source === 'local')
    .map(row => row.backend)
    .filter(backend => ['codex', 'tcodex'].includes(backend) && !accounts.some(account => account.backend === backend)))]
    .map(backend => ({ backend, name: usageBackendNames[backend] ?? backend, unauth: true, groups: [], windows: [] })) : []
  return [...accounts, ...missing]
}

function compactQuota(snapshot, preferences = null) {
  let reading = null
  for (const account of snapshot?.backends ?? []) {
    if (preferences && !isQuotaBackendVisible(account.backend, preferences)) continue
    for (const window of account.windows ?? []) {
      if (!Number.isFinite(window.remaining_percent)) continue
      if (!reading || window.remaining_percent < reading.window.remaining_percent) reading = { account, window }
    }
  }
  return reading
}

function renderC2HaloRingSvg(h, item, size = 23, preferences = null) {
  const large = size > 40
  const cx = size / 2, cy = size / 2
  const sw = large ? 5.6 : 1.85
  const swInner = large ? 5.0 : 1.65
  const gap = large ? 4.2 : 1.1
  const rOut = (size - sw) / 2
  const rIn = rOut - sw / 2 - gap - swInner / 2
  const track = 'var(--nb-ring-track,#272f3a)'
  const clampFrac = val => Math.max(0, Math.min(100, val)) / 100
  const finiteEntries = accountWindowEntries(item).filter(entry => Number.isFinite(entry.window?.remaining_percent))
  if (item.unauth || !(item.windows ?? []).some(w => Number.isFinite(w.remaining_percent))) {
    return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
      h('circle', { cx, cy, r: (rOut - (large ? 0.8 : 0.3)).toFixed(2), fill: 'none', stroke: '#58606d', strokeWidth: large ? 4.5 : 1.6, strokeDasharray: large ? '6 6' : '2.4 2.4' }))
  }
  const ring = (key, r, rem, width = sw, role = 'outer') => {
    const full = (2 * Math.PI * r).toFixed(2)
    const fill = (clampFrac(rem) * 2 * Math.PI * r).toFixed(2)
    return [
      h('circle', { key: key + ':t', cx, cy, r: r.toFixed(2), fill: 'none', stroke: track, strokeWidth: width }),
      h('circle', { key: key + ':f', cx, cy, r: r.toFixed(2), fill: 'none', stroke: quotaRingStroke(rem, role), strokeWidth: width,
        strokeLinecap: 'round', strokeDasharray: `${fill} ${full}`, transform: `rotate(-90 ${cx} ${cy})` }),
    ]
  }
  const custom = resolveQuotaRingSpec(item.backend, finiteEntries, preferences)
  if (custom) {
    if (!custom.inner) {
      return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
        ...ring('single', rOut - (large ? 0.8 : 0.4), custom.outer.window.remaining_percent, large ? 6.0 : 2.0, 'outer'))
    }
    return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
      ...ring('outer', rOut, custom.outer.window.remaining_percent, sw, 'outer'),
      ...ring('inner', rIn, custom.inner.window.remaining_percent, swInner, 'inner'))
  }
  const isAgy = item.backend === 'antigravity' || item.backend === 'agy'
  if (isAgy && item.groups.length >= 2) {
    const pickWindows = group => [group.short, group.week, ...group.other].filter(w => w && Number.isFinite(w.remaining_percent))
    const rightWins = pickWindows(item.groups[0]), leftWins = pickWindows(item.groups[1])
    const hasInner = rightWins.length > 1 || leftWins.length > 1
    const semi = (key, r, rem, deg, role = 'outer') => {
      const half = Math.PI * r * 0.88, full = 2 * Math.PI * r
      const len = (clampFrac(rem) * half).toFixed(2)
      return [
        h('circle', { key: key + ':t', cx, cy, r: r.toFixed(2), fill: 'none', stroke: track, strokeWidth: sw,
          strokeDasharray: `${half.toFixed(2)} ${full.toFixed(2)}`, transform: `rotate(${deg} ${cx} ${cy})` }),
        h('circle', { key: key + ':f', cx, cy, r: r.toFixed(2), fill: 'none', stroke: quotaRingStroke(rem, role), strokeWidth: sw,
          strokeLinecap: 'round', strokeDasharray: `${len} ${full.toFixed(2)}`, transform: `rotate(${deg} ${cx} ${cy})` }),
      ]
    }
    const rSingle = hasInner ? rOut : rOut - (large ? 0.8 : 0.4)
    return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
      ...(rightWins[0] ? semi('ro', rSingle, rightWins[0].remaining_percent, -83, 'outer') : []),
      ...(leftWins[0] ? semi('lo', rSingle, leftWins[0].remaining_percent, 97, 'outer') : []),
      ...(hasInner && rightWins[1] ? semi('ri', rIn, rightWins[1].remaining_percent, -83, 'inner') : []),
      ...(hasInner && leftWins[1] ? semi('li', rIn, leftWins[1].remaining_percent, 97, 'inner') : []))
  }
  if (finiteEntries.length <= 1) {
    const rem = finiteEntries[0]?.window.remaining_percent ?? 0
    return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
      ...ring('single', rOut - (large ? 0.8 : 0.4), rem, large ? 6.0 : 2.0, 'outer'))
  }
  return h('svg', { className: 'kode-c2-svg', width: size, height: size, viewBox: `0 0 ${size} ${size}`, 'aria-hidden': true },
    ...ring('outer', rOut, finiteEntries[0].window.remaining_percent, sw, 'outer'),
    ...ring('inner', rIn, finiteEntries[1].window.remaining_percent, swInner, 'inner'))
}

function renderC2QuotaHalo(h, item, snapshot, active = false, now = new Date(), resolveAvatar = null, preferences = null, showDot = false) {
  const min = accountMinRemaining(item)
  const tone = item.unauth ? 'muted' : quotaTone(min)
  const hud = formatAccountHud(item, now)
  const entries = accountWindowEntries(item).filter(e => Number.isFinite(e.window?.remaining_percent))
  const custom = resolveQuotaRingSpec(item.backend, entries, preferences)
  const summaryEntries = custom ? [custom.outer, ...(custom.inner ? [custom.inner] : [])] : entries
  const ariaSummary = item.unauth
    ? kodeT('{name} 暂无订阅额度', { name: item.name })
    : summaryEntries.map(e => kodeT('{title}剩余 {rem}%', { title: e.title, rem: Math.round(Math.max(0, Math.min(100, e.window.remaining_percent))) })).join('，')
  const hasDoubleRing = !item.unauth && (custom
    ? Boolean(custom.inner)
    : (((item.backend === 'antigravity' || item.backend === 'agy') && item.groups.some(g => [g.short, g.week, ...g.other].filter(Boolean).length > 1)) || entries.length >= 2))
  return h('span', { key: item.backend, className: 'kode-c2-halo', 'data-backend': item.backend, 'data-level': tone,
    'data-selected': active ? 'true' : undefined, 'data-kode-hud': hud, title: hud, role: 'img',
    'aria-label': [item.name, ariaSummary].filter(Boolean).join(' · ') },
    renderC2HaloRingSvg(h, item, 23, preferences),
    renderBackendAvatar(h, item.backend, snapshot, hasDoubleRing ? 12 : 14, showDot ? accountDotTone(item) : null, resolveAvatar))
}

function renderCompactQuota(h, snapshot, usageRows = [], activeBackend = null, resolveAvatar = null, preferences = null) {
  const items = buildQuotaHaloItems(snapshot, usageRows)
  if (!items.length) return null
  const now = new Date()
  return h('span', { className: 'kode-island-quota-halos', role: 'group', 'aria-label': '本机订阅额度概览' },
    ...items.map(item => renderC2QuotaHalo(h, item, snapshot, activeBackend === item.backend, now, resolveAvatar, preferences)))
}

function renderPaceMeter(h, entry, now) {
  const { key, title, window } = entry
  const remaining = Math.max(0, Math.min(100, window.remaining_percent))
  const percent = Math.round(remaining) + '%'
  const tone = quotaTone(remaining)
  const { date, hasReset, resetTime, resetHint } = formatQuotaReset(window, now)
  const counts = window.used != null && window.limit != null ? kodeT(' · 已用 {used} / {limit}', { used: window.used.toLocaleString(), limit: window.limit.toLocaleString() }) : ''
  const hasPace = hasReset && date > now && window.window_minutes > 0
  const pacePct = hasPace ? Math.max(0, Math.min(100, Math.round((window.resets_at_ms - now.getTime()) / (window.window_minutes * 60000) * 100))) : null
  const hud = [
    kodeT('{title} · 剩 {percent}', { title, percent }) + counts,
    resetHint,
    pacePct !== null ? kodeT('周期剩余时间基准：{pace}%', { pace: pacePct }) : '',
  ].filter(Boolean).join('\n')
  const meterTitle = (window.label || title) + kodeT(' · {percent} 剩余', { percent }) + counts
  return h('div', { key, className: 'kode-pace-meter', 'data-level': tone, 'data-kode-hud': hud, title: meterTitle },
    h('div', { className: 'kode-pace-head' },
      h('span', { className: 'kode-pace-label' }, title),
      h('span', { className: 'kode-pace-meta' },
        h('strong', { className: 'kode-pace-value' }, kodeT('剩 {percent}', { percent })),
        h('span', { className: 'kode-pace-reset', title: resetHint }, resetTime))),
    h('span', { className: 'kode-pace-track', role: 'meter', 'aria-label': title, 'aria-valuemin': 0, 'aria-valuemax': 100,
      'aria-valuenow': remaining, 'aria-valuetext': kodeT('{percent} 剩余{counts}', { percent, counts }), title: meterTitle },
      h('i', { className: 'kode-pace-fill', style: { width: remaining + '%' } }),
      pacePct !== null && h('i', { className: 'kode-pace-tick', style: { left: pacePct + '%' }, title: kodeT('周期剩余时间 {pace}%', { pace: pacePct }), 'aria-hidden': true })))
}

const islandIconPaths = {
  pencil: h => [
    h('path', { key: 'body', d: 'M11.6 2.4a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3 8.1-8.1Z' }),
    h('path', { key: 'band', d: 'M9.8 4.2l2 2' }),
  ],
  grid: h => [
    h('rect', { key: 'tl', x: '2.5', y: '2.5', width: '4.5', height: '4.5', rx: '1' }),
    h('rect', { key: 'tr', x: '9', y: '2.5', width: '4.5', height: '4.5', rx: '1' }),
    h('rect', { key: 'bl', x: '2.5', y: '9', width: '4.5', height: '4.5', rx: '1' }),
    h('rect', { key: 'br', x: '9', y: '9', width: '4.5', height: '4.5', rx: '1' }),
  ],
  gear: h => [
    h('circle', { key: 'hub', cx: '8', cy: '8', r: '2.2' }),
    h('path', { key: 'teeth', d: 'M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1' }),
  ],
  funnel: h => [
    h('path', { key: 'body', d: 'M2.5 3.5h11l-4.2 4.8v4l-2.6 1.2V8.3L2.5 3.5Z' }),
  ],
  info: h => [
    h('circle', { key: 'ring', cx: '8', cy: '8', r: '5.75' }),
    h('path', { key: 'stem', d: 'M8 7.5v3.3' }),
    h('path', { key: 'dot', d: 'M8 5.2h.01' }),
  ],
  refresh: h => [
    h('path', { key: 'arc', d: 'M13.2 8a5.2 5.2 0 1 1-1.3-3.4M13.2 2.8v2.6h-2.6' }),
  ],
  close: h => [
    h('path', { key: 'x', d: 'M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6' }),
  ],
  check: h => [
    h('path', { key: 'v', d: 'M3 8.4l2.7 2.7 6.8-6.8' }),
  ],
  checkAll: h => [
    h('path', { key: 'v1', d: 'M2.4 8.3l2.4 2.4 5.2-5.2' }),
    h('path', { key: 'v2', d: 'M7.6 10.7l1.2 1.2 4.8-4.8' }),
  ],
  group: h => [
    h('path', { key: 'bars', d: 'M2.5 4h11M2.5 8h7.5M2.5 12h5' }),
  ],
}

export function renderIslandIcon(h, name, size = 12) {
  const shapes = islandIconPaths[name]?.(h)
  if (!shapes) return null
  const cls = size === 13 ? 'kode-island-icon kode-island-icon-13' : size === 10 ? 'kode-island-icon kode-island-icon-10' : 'kode-island-icon'
  return h('svg', {
    className: cls,
    'data-icon': name,
    width: size,
    height: size,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }, ...shapes)
}

function renderQuotaTabsStrip(h, accounts, allAccounts, { snapshot, now, validTab, setQuotaTab, selectBackend, selectedBackend, updatedText, canManage, cliPickerOpen, setCliPickerOpen, hiddenCount, resolveAvatar, preferences, haloInTabs = false }) {
  if (!accounts.length && !canManage) return null
  return h('div', { className: 'kode-n1-tabs', role: 'tablist', 'aria-label': '本机订阅 CLI' },
    ...accounts.map(account => {
      const hud = formatAccountHud(account, now)
      const isCurrent = validTab === account.backend
      return h('button', { key: account.backend, type: 'button', role: 'tab', className: 'kode-n1-tab',
        'aria-selected': isCurrent, 'data-filtered': selectedBackend === account.backend ? 'true' : undefined,
        'data-backend': account.backend, 'data-kode-hud': hud, title: hud,
        onClick: () => { setQuotaTab(account.backend); if (isCurrent) selectBackend(account.backend) } },
        haloInTabs
          ? renderC2QuotaHalo(h, account, snapshot, isCurrent, now, resolveAvatar, preferences, true)
          : renderBackendAvatar(h, account.backend, snapshot, 16, accountDotTone(account), resolveAvatar),
        h('span', { className: 'kode-n1-tab-label' }, account.name))
    }),
    accounts.length === 0 && allAccounts.length > 0 && h('span', { className: 'kode-quota-note' }, '已隐藏全部订阅额度项'),
    accounts.length > 1 && h('button', { key: 'all', type: 'button', role: 'tab', className: 'kode-n1-tab kode-n1-tab-all',
      'aria-selected': validTab === 'all', 'aria-label': '全部并排',
      'data-kode-hud': [kodeT('全部并排'), updatedText || kodeT('同时对比查看全部本机订阅额度')].join('\n'),
      title: updatedText || '并排查看全部本机订阅',
      onClick: () => setQuotaTab('all') }, renderIslandIcon(h, 'grid'), '全部并排'),
    canManage && h('button', {
      key: 'manage', type: 'button', className: 'kode-n1-manage-btn',
      'aria-expanded': cliPickerOpen, 'aria-haspopup': 'dialog',
      'aria-label': hiddenCount > 0 ? kodeT('显示项（已隐藏 {count} 项）', { count: hiddenCount }) : '显示项',
      'data-kode-hud': [
        hiddenCount > 0 ? kodeT('显示项设置（已隐藏 {count} 项）', { count: hiddenCount }) : kodeT('显示项设置'),
        kodeT('选择在刘海和此处显示的本机订阅 CLI'),
      ].join('\n'),
      title: hiddenCount > 0 ? kodeT('选择在刘海和此处显示的本机订阅 CLI（已隐藏 {count} 项）', { count: hiddenCount }) : '选择在刘海和此处显示的本机订阅 CLI',
      onClick: () => { setCliPickerOpen(value => !value) },
    }, renderIslandIcon(h, 'gear'), hiddenCount > 0 ? kodeT('显示项·{count}', { count: hiddenCount }) : '显示项'))
}

function renderQuota(h, snapshot, failed, selectBackend, selectedBackend, usageRows = [], quotaTab = null, setQuotaTab = () => {}, loading = false, onRetry = null, resolveAvatar = null, preferences = defaultIslandAppearance, onUpdatePreferences = null, cliPickerOpen = false, setCliPickerOpen = () => {}, options = {}) {
  const { hoistedTabs = false, ringEditorOpen = false, setRingEditorOpen = null } = options
  if (!snapshot && !failed && !loading) return null
  const allAccounts = (snapshot?.backends ?? []).map(account => {
    const name = usageBackendNames[account.backend] ?? account.backend
    return { ...account, name, groups: quotaGroups(account.windows, account.backend, name) }
  })
  const accounts = allAccounts.filter(account => isQuotaBackendVisible(account.backend, preferences))
  const missingBackends = (!failed && !loading) ? [...new Set(usageRows
    .filter(row => !row.source || row.source === 'local')
    .map(row => row.backend)
    .filter(backend => ['codex', 'tcodex'].includes(backend) && !allAccounts.some(account => account.backend === backend) && isQuotaBackendVisible(backend, preferences)))] : []
  const detectedKeys = allAccounts.map(account => canonicalQuotaKey(account.backend))
  const hiddenCount = allAccounts.length - accounts.length
  const now = new Date()
  const updatedText = snapshot?.fetched_at_ms > 0 ? kodeT('{time} 更新', { time: islandClock.format(snapshot.fetched_at_ms) }) : ''
  const validTab = (quotaTab === 'all' && accounts.length > 1) || accounts.some(a => a.backend === quotaTab)
    ? quotaTab : accounts[0]?.backend ?? null
  const chosen = accounts.find(account => account.backend === validTab) ?? null
  const isAuto = (preferences?.quotaMode ?? 'auto') !== 'custom'
  const autoIncludeNew = preferences?.autoIncludeNew !== false
  const accountByKey = new Map(allAccounts.map(account => [canonicalQuotaKey(account.backend), account]))
  const catalogKeys = [...new Set([...quotaCatalogOrder, ...detectedKeys])]
  const canManage = typeof onUpdatePreferences === 'function' && allAccounts.length > 0
  const chosenEntries = chosen ? accountWindowEntries(chosen).filter(entry => Number.isFinite(entry.window?.remaining_percent)) : []
  const canEditRings = Boolean(chosen && validTab !== 'all' && chosenEntries.length > 1 && typeof onUpdatePreferences === 'function' && typeof setRingEditorOpen === 'function')
  const chosenRingSpec = chosen ? resolveQuotaRingSpec(chosen.backend, chosenEntries, preferences) : null
  const selectedOuterKey = chosenRingSpec?.outer?.key ?? chosenEntries[0]?.key ?? ''
  const selectedInnerKey = chosenRingSpec ? (chosenRingSpec.inner?.key ?? 'none') : (chosenEntries[1]?.key ?? 'none')
  const chosenDoubleRing = chosenRingSpec ? Boolean(chosenRingSpec.inner) : chosenEntries.length > 1
  return h('section', { className: 'kode-quota kode-quota-n1', 'aria-label': '本机订阅额度' },
    !snapshot && loading && h('p', { className: 'kode-quota-note', role: 'status' }, '正在读取本机订阅额度…'),
    failed && !snapshot && !loading && h('p', { className: 'kode-token-error', role: 'status' }, '暂时无法更新订阅额度。',
      onRetry && h('button', { type: 'button', className: 'kode-token-retry-btn', onClick: onRetry }, renderIslandIcon(h, 'refresh'), '重试')),
    !failed && !loading && !allAccounts.length && !missingBackends.length && h('p', { className: 'kode-quota-note' }, '暂无可读取的订阅额度。'),
    !hoistedTabs && renderQuotaTabsStrip(h, accounts, allAccounts, { snapshot, now, validTab, setQuotaTab, selectBackend, selectedBackend, updatedText, canManage, cliPickerOpen, setCliPickerOpen, hiddenCount, resolveAvatar, preferences, haloInTabs: false }),
    cliPickerOpen && canManage && h('div', { className: 'kode-n1-cli-popover', role: 'dialog', 'aria-label': '选择刘海显示的 CLI' },
      h('div', { className: 'kode-n1-cli-modes' },
        h('button', { type: 'button', className: 'kode-n1-cli-radio', role: 'radio', 'aria-checked': isAuto, onClick: () => onUpdatePreferences({ quotaMode: 'auto' }) },
          h('span', { className: 'kode-n1-cli-radio-dot', 'aria-hidden': true }),
          h('span', null, h('strong', null, '自动显示全部就绪 CLI'), h('small', null, '随本机安装与登录状态自动增减'))),
        h('button', { type: 'button', className: 'kode-n1-cli-radio', role: 'radio', 'aria-checked': !isAuto, onClick: () => onUpdatePreferences({ quotaMode: 'custom', autoIncludeNew }) },
          h('span', { className: 'kode-n1-cli-radio-dot', 'aria-hidden': true }),
          h('span', null, h('strong', null, '自定义显示的 CLI'), h('small', null, '手动隐藏不想在刘海常驻的订阅光环')))),
      h('div', { className: 'kode-n1-cli-list' },
        ...catalogKeys.map(key => {
          const account = accountByKey.get(key)
          const checked = isQuotaBackendVisible(key, preferences)
          const label = usageBackendNames[key] ?? key
          const dot = account ? accountDotTone(account) : 'muted'
          const status = account ? (account.status === 'unavailable' ? quotaStatusNames.unavailable : (account.plan || ((account.windows ?? []).length ? '已就绪' : '未登录'))) : '未检出'
          return h('button', {
            key, type: 'button', role: 'checkbox', className: 'kode-n1-cli-option',
            'aria-checked': checked, 'data-absent': !account ? 'true' : undefined,
            onClick: () => onUpdatePreferences(toggleQuotaBackendPatch(preferences, key, detectedKeys)),
          },
          h('span', { className: 'kode-n1-cli-check', 'aria-hidden': true }, checked ? renderIslandIcon(h, 'check', 10) : ''),
          renderBackendAvatar(h, key, snapshot, 16, dot, resolveAvatar),
          h('span', { className: 'kode-n1-cli-name' }, label),
          h('small', { className: 'kode-n1-cli-status' }, status))
        })),
      !isAuto && h('div', { className: 'kode-n1-cli-foot' },
        h('label', null,
          h('input', { type: 'checkbox', checked: autoIncludeNew, onChange: event => onUpdatePreferences({ quotaMode: 'custom', autoIncludeNew: event.target.checked }) }),
          h('span', null, '新装 CLI 默认显示')),
        h('button', { type: 'button', className: 'kode-n1-cli-done', onClick: () => setCliPickerOpen(false) }, renderIslandIcon(h, 'check'), '完成'))),
    validTab === 'all' && accounts.length > 1 && h('div', { className: 'kode-n1-all-grid' },
      ...accounts.map(account => {
        const entries = accountWindowEntries(account)
        const hud = formatAccountHud(account, now)
        return h('button', { key: account.backend, type: 'button', className: 'kode-n1-mini-card',
          'data-kode-hud': hud, title: hud, onClick: () => setQuotaTab(account.backend) },
          h('div', { className: 'kode-n1-mini-head' },
            renderBackendAvatar(h, account.backend, snapshot, 15, accountDotTone(account), resolveAvatar),
            h('strong', null, account.name),
            account.plan && h('small', null, account.plan)),
          entries.length > 0
            ? entries.map(entry => {
              const rem = Math.max(0, Math.min(100, entry.window.remaining_percent))
              const tone = quotaTone(rem)
              return h('div', { key: entry.key, className: 'kode-n1-mini-row', 'data-level': tone },
                h('span', null, entry.shortLabel),
                h('span', { className: 'kode-n1-mini-track' }, h('i', { style: { width: rem + '%' } })),
                h('b', null, Math.round(rem) + '%'))
            })
            : h('span', { className: 'kode-quota-note' }, account.message ? (quotaStatusNotes[account.message] ?? account.message) : '无额度窗口'))
      })),
    chosen && validTab !== 'all' && h('div', { className: 'kode-n1-detail' },
      h('div', { className: 'kode-n1-detail-bar' },
        h('span', { className: 'kode-n1-account-meta' }, [chosen.name, formatAccountMeta(chosen), updatedText].filter(Boolean).join(' · ')),
        h('span', { className: 'kode-n1-detail-actions' },
          canEditRings && h('button', {
            type: 'button',
            className: 'kode-n1-ring-edit-btn',
            'aria-expanded': ringEditorOpen,
            'aria-haspopup': 'dialog',
            'aria-label': kodeT('编辑 {name} 圆环显示', { name: chosen.name }),
            title: kodeT('从 {name} 的 {count} 项额度中选择 1~2 项上圆环', { name: chosen.name, count: chosenEntries.length }),
            onClick: () => { setRingEditorOpen(value => !value); if (!ringEditorOpen) setCliPickerOpen(false) },
          }, renderIslandIcon(h, 'pencil'), ringEditorOpen ? '收起编辑' : '编辑圆环'),
          h('button', { type: 'button', className: 'kode-n1-filter-btn', 'aria-pressed': selectedBackend === chosen.backend,
            onClick: () => selectBackend(chosen.backend), title: kodeT('筛选 {name} 的 token 用量', { name: chosen.name }) },
            renderIslandIcon(h, 'funnel'),
            selectedBackend === chosen.backend ? kodeT('已筛 {name}', { name: chosen.name }) : '筛选用量'))),
      ringEditorOpen && canEditRings && h('div', { className: 'kode-n1-ring-popover', role: 'dialog', 'aria-label': kodeT('{name} 双圈解剖', { name: chosen.name }) },
        h('div', { className: 'kode-n1-ring-pop-head' },
          h('strong', null, kodeT('{name} 双圈解剖（{count} 选 1~2）', { name: chosen.name, count: chosenEntries.length })),
          h('button', { type: 'button', className: 'kode-n1-cli-done', onClick: () => setRingEditorOpen(false) }, renderIslandIcon(h, 'check'), '完成')),
        h('div', { className: 'kode-n1-ring-anatomy' },
          h('div', { className: 'kode-n1-ring-zoom' },
            renderC2HaloRingSvg(h, chosen, 68, preferences),
            renderBackendAvatar(h, chosen.backend, snapshot, chosenDoubleRing ? 28 : 34, null, resolveAvatar)),
          h('div', { className: 'kode-n1-ring-fields' },
            h('div', { className: 'kode-n1-ring-locked' },
              h('span', null, kodeT('中心图标 · {name}', { name: chosen.name })),
              h('small', null, '已锁定不可改')),
            h('label', { className: 'kode-n1-ring-field' },
              h('span', { className: 'kode-n1-ring-tag', 'data-ring': 'outer' }, '外圈'),
              h('select', {
                'aria-label': '外圈',
                value: selectedOuterKey,
                onChange: event => onUpdatePreferences(buildQuotaRingPatch(preferences, chosen.backend, 'outer', event.target.value, chosenEntries)),
              }, ...chosenEntries.map(entry => h('option', { key: entry.key, value: entry.key },
                kodeT('{title}（剩 {rem}%）', { title: entry.title, rem: Math.round(Math.max(0, Math.min(100, entry.window.remaining_percent))) }))))),
            h('label', { className: 'kode-n1-ring-field' },
              h('span', { className: 'kode-n1-ring-tag', 'data-ring': 'inner' }, '内圈'),
              h('select', {
                'aria-label': '内圈',
                value: selectedInnerKey,
                onChange: event => onUpdatePreferences(buildQuotaRingPatch(preferences, chosen.backend, 'inner', event.target.value, chosenEntries)),
              },
              h('option', { value: 'none' }, '（留空 · 仅显示单圈）'),
              ...chosenEntries.map(entry => h('option', { key: entry.key, value: entry.key },
                kodeT('{title}（剩 {rem}%）', { title: entry.title, rem: Math.round(Math.max(0, Math.min(100, entry.window.remaining_percent))) })))))))),
      (() => {
        const entries = accountWindowEntries(chosen)
        return h(
          'div',
          { className: 'kode-n1-meters' },
          ...entries.map(entry => renderPaceMeter(h, entry, now)),
          !entries.length && !chosen.message && h('p', { className: 'kode-quota-note' }, quotaMissingMessage(chosen.backend)),
          chosen.message && h('p', { className: 'kode-quota-note' }, quotaStatusNotes[chosen.message] ?? chosen.message),
        )
      })()),
    ...missingBackends.map(backend =>
      h('p', { key: 'missing:' + backend, className: 'kode-quota-note', 'data-quota-missing': backend }, quotaMissingMessage(backend))))
}

function renderDshUsageSummary(h, totals, exact) {
  const hasCost = Number.isFinite(totals.cost_usd) && totals.cost_usd > 0
  const costText = hasCost ? formatUsageCost(totals.cost_usd) : null
  const hud = [
    kodeT('精确 Token 统计（本机 + SSH）'),
    kodeT('总计：{total}（{requests} 次请求）{cost}', {
      total: exact(totals.total_tokens), requests: exact(totals.requests),
      cost: hasCost ? kodeT(' · 预估费用 {cost}', { cost: formatUsageCostExact(totals.cost_usd) }) : '',
    }),
    kodeT('输入 {input} · 输出 {output} · 缓存 {cached}', {
      input: exact(totals.input_tokens), output: exact(totals.output_tokens), cached: exact(totals.cached_tokens),
    }),
  ].join('\n')
  return h('dl', { className: 'kode-token-totals', 'data-kode-hud': hud },
    ...[['总计', 'total_tokens'], ['输入', 'input_tokens'], ['输出', 'output_tokens'], ['缓存', 'cached_tokens']].map(([label, key]) =>
      h('div', { key, 'data-metric': key },
        h('dt', null, key === 'total_tokens' ? kodeT('{label} · {count} 次请求', { label: kodeT(label), count: exact(totals.requests) }) : label),
        h('dd', { title: key === 'total_tokens' && hasCost ? `${exact(totals[key])} · ${formatUsageCostExact(totals.cost_usd)}` : exact(totals[key]) },
          usageNumber(totals[key]),
          key === 'total_tokens' && costText && h('span', { className: 'kode-token-cost-pill', title: kodeT('预估 API 折算费用 {cost}', { cost: formatUsageCostExact(totals.cost_usd) }) }, costText)))))
}

export function isAllGroupsSelected(groups, selected) {
  if (!groups?.length) return false
  if (selected === null) return true
  const chosen = new Set(selected)
  return groups.every(group => chosen.has(group.key))
}

export function renderDshTopFilters(h, groups, total, dimension, selected, selectDimension, toggle, exact, quotaSnapshot, resolveAvatar = null, onToggleAll = null) {
  const label = usageDimensions[dimension]
  const hasGroups = groups.length > 0
  const allSelected = isAllGroupsSelected(groups, selected)
  const actionLabel = kodeT(allSelected ? '全不选' : '全选')
  const actionHint = kodeT(allSelected ? '取消全选当前维度下的全部筛选项' : '全选当前维度下的全部筛选项')
  return h('div', { className: 'kode-dsh-filter-head' },
    h('div', { className: 'kode-token-dimensions' },
      h('div', { className: 'kode-token-dim-group', role: 'group', 'aria-label': '统计维度' },
        ...Object.entries(usageDimensions).map(([id, name]) => h('button', { key: id, type: 'button', 'aria-pressed': dimension === id, onClick: () => selectDimension(id) }, name))),
      h('button', {
        type: 'button',
        className: 'kode-token-select-all',
        disabled: !hasGroups,
        'data-all': allSelected ? 'true' : undefined,
        'aria-pressed': allSelected,
        'aria-label': actionLabel,
        'data-kode-hud': actionHint,
        title: actionHint,
        onClick: () => {
          if (!hasGroups) return
          if (typeof onToggleAll === 'function') onToggleAll()
          else selectDimension(dimension)
        },
      }, renderIslandIcon(h, 'checkAll'), actionLabel)),
    groups.length > 0 && h('div', { className: 'kode-token-filters', role: 'group', 'aria-label': kodeT('选择{dimension}，支持多选', { dimension: kodeT(label) }) },
      ...groups.map(group => {
        const share = total ? Math.round(group.total_tokens / total * 100) + '%' : '0%'
        const hud = [
          kodeT('{label} · 占比 {share}', { label: group.label, share }),
          kodeT('总计 {total} · 输入 {input} · 输出 {output} · 缓存 {cached}', {
            total: exact(group.total_tokens), input: exact(group.input_tokens), output: exact(group.output_tokens), cached: exact(group.cached_tokens),
          }),
        ].join('\n')
        return h('button', { key: group.key, type: 'button', 'aria-pressed': selected === null || selected.includes(group.key),
          onClick: () => toggle(group.key), title: group.label + ' · ' + exact(group.total_tokens) + ' tokens', 'data-kode-hud': hud },
          dimension === 'backend'
            ? renderBackendAvatar(h, group.key, quotaSnapshot, 14, null, resolveAvatar)
            : h('i', { style: { background: group.color }, 'aria-hidden': true }),
          h('span', null, group.label),
          h('strong', null, usageNumber(group.total_tokens)))
      })))
}

export function renderUsageTable(h, rows, total, dimension, selected, exact, hasGroups = true) {
  const label = usageDimensions[dimension]
  const columns = [['输入', 'input_tokens'], ['输出', 'output_tokens'], ['缓存', 'cached_tokens'], ['费用', 'cost_usd'], ['请求', 'requests'], ['总计', 'total_tokens']]
  return rows.length ? h('div', { className: 'kode-token-table-scroll' }, h('table', null,
    h('thead', null, h('tr', null, ...[label, ...columns.map(([name]) => name)].map(name => h('th', { key: name, scope: 'col' }, name)))),
    h('tbody', null, ...rows.map(row => h('tr', { key: row.key },
      h('th', { scope: 'row', title: row.label }, row.label, h('small', null, total ? Math.round(row.total_tokens / total * 100) + '%' : '0%')),
      ...columns.map(([, key]) => h('td', { key, title: key === 'cost_usd' ? formatUsageCostExact(row[key]) : exact(row[key]) },
        key === 'cost_usd' ? formatUsageCost(row[key]) : usageNumber(row[key]))))))))
    : h('p', { className: 'kode-token-empty' }, hasGroups && selected?.length === 0 ? kodeT('请选择要统计的{dimension}。', { dimension: kodeT(label) }) : '这个时间段暂无 CLI 用量记录。')
}

function renderStackedAreaChart(h, view, panelId, rangeLabel, dimensionLabel, unit, startLabel, endLabel, chartTime, rangeStart, rangeEnd, exact, headerExtra = null) {
  const { rows, timeline } = view
  const paths = usageAreaPaths(view)
  return h('section', { className: 'kode-token-stack' },
    h('div', { className: 'kode-island-section-head' },
      h('span', { className: 'kode-token-chart-meta', title: rangeLabel }, kodeT('峰值 {peak} · 按{unit}', { peak: usageNumber(view.max), unit })),
      headerExtra),
    h('svg', { viewBox: '0 0 560 112', preserveAspectRatio: 'none', role: 'img', 'aria-label': kodeT('{range}，按{dimension}堆积面积折线用量', { range: rangeLabel, dimension: dimensionLabel }) },
      h('defs', null, ...paths.map((layer, idx) => h('linearGradient', { key: layer.key, id: `${panelId}-grad-${idx}`, x1: '0', y1: '0', x2: '0', y2: '1' },
        h('stop', { offset: '0%', stopColor: layer.color, stopOpacity: '0.52' }),
        h('stop', { offset: '100%', stopColor: layer.color, stopOpacity: '0.09' })))),
      ...[12, 56, 100].map(y => h('path', { key: y, d: `M0 ${y}H560`, className: 'kode-token-axis' })),
      ...paths.flatMap((layer, idx) => [
        h('path', { key: `${layer.key}:area`, d: layer.area, fill: `url(#${panelId}-grad-${idx})` }, h('title', null, layer.label)),
        h('path', { key: `${layer.key}:line`, d: layer.line, fill: 'none', stroke: layer.color, strokeWidth: 1.9, strokeLinecap: 'round', strokeLinejoin: 'round', vectorEffect: 'non-scaling-stroke' }),
      ]),
      ...timeline.map((bucket, index) => {
        const hud = [
          kodeT('{key} · 合计 {total} tokens', { key: bucket.key, total: exact(bucket.total) }),
          ...bucket.layers.filter(l => l.value > 0).map(layer => `${layer.label}：${exact(layer.value)}`),
        ].join('\n')
        return h('rect', { key: bucket.key, x: Math.max(0, (index - .5) * 560 / Math.max(1, timeline.length - 1)), y: 0, width: timeline.length === 1 ? 560 : (index === 0 || index === timeline.length - 1 ? 280 : 560) / (timeline.length - 1), height: 112, tabIndex: 0, 'aria-label': `${bucket.key}，${exact(bucket.total)} tokens`, 'data-kode-hud': hud, fill: 'transparent' }, h('title', null, hud))
      })),
    h('div', { className: 'kode-token-chart-labels' }, h('span', { title: startLabel }, chartTime(rangeStart)), h('span', { title: endLabel }, chartTime(rangeEnd))),
    rows.length > 0 && h('ul', { className: 'kode-token-chart-legend', 'aria-label': '用量趋势图例' },
      ...rows.slice(0, 4).map(row => h('li', { key: row.key, title: row.label },
        h('i', { 'aria-hidden': true, style: { background: row.color } }), h('span', null, row.label))),
      rows.length > 4 && h('li', { title: rows.slice(4).map(row => row.label).join('、') }, '＋' + (rows.length - 4))))
}

const QUOTA_CLIENT_CACHE_MS = 30_000
const USAGE_CLIENT_CACHE_MS = 15_000
const ISLAND_WAKE_THROTTLE_MS = 30_000
const ISLAND_LEAVE_CLOSE_DELAY_MS = 120
const ISLAND_HOVER_COOLDOWN_CLOSE_MS = 380
const ISLAND_HOVER_COOLDOWN_LEAVE_MS = 120
const ISLAND_NATIVE_PICKER_GUARD_MS = 500
const quotaClientCache = { value: null, at: 0, promise: null }
const usageClientCache = new Map()
const usageClientInflight = new Map()

const noopIslandSubscribe = () => () => {}
const getDefaultLocaleRevision = () => 0
const getDefaultIslandAppearance = () => defaultIslandAppearance
const getDesktopIdleActivity = () => desktopIdleActivity
const getIdleIslandActivity = () => idleIslandActivity

function safeNativeDocument(popup) {
  try {
    if (!popup || popup.closed) return null
    const doc = popup.document
    return doc?.body && (!doc.URL || doc.URL === 'about:blank') ? doc : null
  } catch { return null }
}

// A WindowProxy can change origin between render, effect setup and cleanup.
function nativeListener(popup, type, listener) {
  try { popup?.addEventListener?.(type, listener) } catch {}
  return () => { try { popup?.removeEventListener?.(type, listener) } catch {} }
}

export function renderUsageIsland(react, react_dom, icons, { activity, appearance, desktop, locale } = {}) {
  islandTranslate = typeof locale?.t === 'function' ? locale.t : interpolateIsland
  // Dictionary registration and language switches bump the locale revision;
  // the native popup is a separate React tree and must refresh with them.
  react.useSyncExternalStore(locale?.subscribe ?? noopIslandSubscribe, locale?.revision ?? getDefaultLocaleRevision)
  const resolveAvatar = desktop?.resolveAvatar ?? null
  const h = islandH(react.createElement)
  const storedPreferences = react.useSyncExternalStore(appearance?.subscribe ?? noopIslandSubscribe, appearance?.getSnapshot ?? getDefaultIslandAppearance)
  const [localPrefOverride, setLocalPrefOverride] = react.useState(null)
  const preferences = localPrefOverride ? { ...storedPreferences, ...localPrefOverride } : storedPreferences
  const enabled = preferences.tokenIsland, tokenPeriod = preferences.tokenPeriod ?? 'today'
  const tokenMetric = ['tokens', 'tokens_cost', 'cost', 'none'].includes(preferences.tokenMetric) ? preferences.tokenMetric : 'tokens'
  const followRange = tokenPeriod === 'follow'
  const status = react.useSyncExternalStore(activity?.subscribe ?? noopIslandSubscribe, activity?.getSnapshot ?? (desktop ? getDesktopIdleActivity : getIdleIslandActivity))
  const [webOpen, setWebOpen] = react.useState(false), [webPresent, setPresent] = react.useState(false)
  const open = desktop?.open ?? webOpen, present = desktop?.present ?? webPresent
  const setOpen = desktop?.setOpen ?? setWebOpen
  const [period, setPeriod] = react.useState(followRange ? 'today' : tokenPeriod)
  const [dimension, setDimension] = react.useState('backend'), [selected, setSelected] = react.useState(null)
  const [result, setResult] = react.useState(null), [error, setError] = react.useState(''), [loading, setLoading] = react.useState(false), [refresh, setRefresh] = react.useState(0)
  const [quota, setQuota] = react.useState(null), [quotaFailed, setQuotaFailed] = react.useState(false), [quotaLoading, setQuotaLoading] = react.useState(false)
  const [quotaTab, setQuotaTab] = react.useState(null), [cliPickerOpen, setCliPickerOpen] = react.useState(false), [ringEditorOpen, setRingEditorOpen] = react.useState(false)
  const updatePreferences = patch => {
    if (typeof appearance?.update === 'function') {
      appearance.update(patch)
      setLocalPrefOverride(null)
      return
    }
    if (typeof desktop?.updatePreferences === 'function') {
      void desktop.updatePreferences(patch)
      setLocalPrefOverride(prior => ({ ...(prior ?? {}), ...patch }))
      return
    }
    setLocalPrefOverride(prior => ({ ...(prior ?? {}), ...patch }))
    const next = { ...preferences, ...patch }
    globalThis.fetch?.('/api/kode/interface-preferences', {
      method: 'PUT', headers: { 'content-type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(next),
    })?.catch(() => {})
  }
  const [chartModes, setChartModes] = react.useState({ month: 'dots', all: 'dots', custom: 'dots' })
  const [allDailySnapshot, setAllDailySnapshot] = react.useState(null)
  const [hudState, setHudState] = react.useState(null)
  const quotaLoaderRef = react.useRef(null)
  const lastQuotaRefresh = react.useRef(0)
  const openRef = react.useRef(open)
  openRef.current = open
  const pinnedRef = react.useRef(false)
  const leaveTimerRef = react.useRef(null)
  const suppressHoverUntilLeaveRef = react.useRef(false)
  const hoverCooldownUntilRef = react.useRef(0)
  const nativePickerGuardUntilRef = react.useRef(0)
  const clearLeaveTimer = () => {
    if (leaveTimerRef.current != null) {
      clearTimeout(leaveTimerRef.current)
      leaveTimerRef.current = null
    }
  }
  const openIsland = ({ pin = false } = {}) => {
    clearLeaveTimer()
    if (pin) {
      pinnedRef.current = true
      suppressHoverUntilLeaveRef.current = false
      hoverCooldownUntilRef.current = 0
    }
    if (!openRef.current) setOpen(true)
  }
  const closeIsland = ({ suppressHover = 'none', cooldownMs = 0 } = {}) => {
    clearLeaveTimer()
    pinnedRef.current = false
    if (suppressHover === 'until-leave') suppressHoverUntilLeaveRef.current = true
    if (cooldownMs > 0) hoverCooldownUntilRef.current = Date.now() + cooldownMs
    if (openRef.current) setOpen(false)
  }
  const scheduleHoverClose = () => {
    suppressHoverUntilLeaveRef.current = false
    if (!openRef.current || pinnedRef.current) return
    clearLeaveTimer()
    leaveTimerRef.current = setTimeout(() => {
      leaveTimerRef.current = null
      if (!openRef.current || pinnedRef.current) return
      if (root.current?.querySelector?.(':hover') || root.current?.matches?.(':hover')) return
      closeIsland({ suppressHover: 'none', cooldownMs: ISLAND_HOVER_COOLDOWN_LEAVE_MS })
    }, ISLAND_LEAVE_CLOSE_DELAY_MS)
  }
  react.useEffect(() => {
    if (!open) {
      clearLeaveTimer()
      pinnedRef.current = false
    }
  }, [open])
  react.useEffect(() => () => clearLeaveTimer(), [])
  react.useEffect(() => {
    if (!enabled) { quotaLoaderRef.current = null; return }
    const controller = new AbortController()
    let pending = false, retryTimer = null
    const isVisible = () => Boolean(desktop) || typeof document === 'undefined' || !document.hidden
    const applyQuota = data => {
      if (!controller.signal.aborted) {
        setQuota({ ...data, backends: (data.backends ?? []).filter(account => !account.source || account.source === 'local') })
        setQuotaFailed(false)
      }
    }
    const load = async (force = false, attempt = 0) => {
      if (pending || controller.signal.aborted) return
      if (!force && !isVisible()) return
      if (!force && quotaClientCache.value && (Date.now() - quotaClientCache.at) < QUOTA_CLIENT_CACHE_MS) {
        applyQuota(quotaClientCache.value)
        return
      }
      pending = true
      setQuotaLoading(true)
      try {
        const readFresh = () => desktop
          ? desktop.readQuota(force)
          : fetch('/api/kode/model-quota?force=' + (force ? '1' : '0'), { credentials: 'same-origin', cache: 'no-store', signal: controller.signal }).then(r => { if (!r.ok) throw new Error('Quota unavailable'); return r.json() })
        let data
        if (!force && quotaClientCache.promise) {
          data = await quotaClientCache.promise
        } else {
          const request = Promise.resolve().then(readFresh)
          if (!force) quotaClientCache.promise = request
          try {
            data = await request
            quotaClientCache.value = data
            quotaClientCache.at = Date.now()
          } finally {
            if (quotaClientCache.promise === request) quotaClientCache.promise = null
          }
        }
        applyQuota(data)
      } catch {
        if (!controller.signal.aborted) {
          const delays = [800, 2400, 6000]
          if (attempt < delays.length && isVisible()) {
            retryTimer = setTimeout(() => { retryTimer = null; void load(force, attempt + 1) }, delays[attempt])
          } else {
            setQuotaFailed(true)
          }
        }
      } finally {
        pending = false
        if (!controller.signal.aborted && !retryTimer) setQuotaLoading(false)
      }
    }
    quotaLoaderRef.current = load
    if (quotaClientCache.value && (Date.now() - quotaClientCache.at) < QUOTA_CLIENT_CACHE_MS) {
      applyQuota(quotaClientCache.value)
    } else {
      // Truly async non-blocking initial probe; short client cache deduplicates concurrent mounts.
      void Promise.resolve().then(() => load(false))
    }
    const intervalMs = desktop && !openRef.current ? 180_000 : 120_000
    const timer = setInterval(() => void load(false), intervalMs)
    const onWake = () => { if (isVisible() && (!quotaClientCache.at || (Date.now() - quotaClientCache.at) >= ISLAND_WAKE_THROTTLE_MS)) void load(false) }
    document.addEventListener?.('visibilitychange', onWake)
    return () => {
      quotaLoaderRef.current = null
      if (retryTimer) clearTimeout(retryTimer)
      controller.abort()
      clearInterval(timer)
      document.removeEventListener?.('visibilitychange', onWake)
    }
  }, [enabled])
  react.useEffect(() => {
    if (!enabled || refresh === lastQuotaRefresh.current) return
    lastQuotaRefresh.current = refresh
    void quotaLoaderRef.current?.(true)
  }, [enabled, refresh])
  react.useEffect(() => {
    if (enabled && open && !quotaLoading && (quotaFailed || !quotaClientCache.at || (Date.now() - quotaClientCache.at) >= QUOTA_CLIENT_CACHE_MS)) {
      void quotaLoaderRef.current?.(false)
    }
  }, [enabled, open, quotaFailed, quotaLoading])
  const root = react.useRef(null), trigger = react.useRef(null), panelId = react.useId()
  const [showRange, setShowRange] = react.useState(false)
  const [rangeInputs, setRangeInputs] = react.useState({ start: null, end: null }), [range, setRange] = react.useState(null)
  const [nativeWindow, setNativeWindow] = react.useState(null)
  react.useEffect(() => { if (followRange) return; setPeriod(tokenPeriod); setRange(null); setRangeInputs({ start: null, end: null }); setSelected(null) }, [tokenPeriod])
  react.useEffect(() => {
    if (!enabled) { setNativeWindow(null); setOpen(false); setPresent(false); return }
    if (desktop || !globalThis.kodeDesktop?.island) return
    let popup, timer, disposed = false, delay = 250
    const close = () => {
      try { popup?.close() } catch {}
      popup = null
    }
    const recover = () => {
      if (disposed || timer != null) return
      setNativeWindow(null)
      close()
      timer = setTimeout(launch, delay)
      delay = Math.min(5000, delay * 2)
    }
    function launch() {
      timer = null
      try {
        popup = window.open('about:blank', 'kode-token-island', 'popup,width=250,height=28')
        const doc = safeNativeDocument(popup)
        if (!doc) return recover()
        doc.title = kodeT('Kode 用量')
        setNativeWindow({ popup, doc, recover, screen: popup.screen })
      } catch { recover() }
    }
    const off = globalThis.kodeDesktop.onIslandDismiss?.(payload => {
      if (payload?.reason === 'navigation') recover()
    })
    launch()
    return () => {
      disposed = true
      off?.()
      clearTimeout(timer)
      close()
    }
  }, [enabled])
  const nativeDoc = safeNativeDocument(nativeWindow?.popup)
  react.useEffect(() => {
    const targetRoot = nativeDoc?.documentElement
    if (!targetRoot || typeof document === 'undefined') return
    const syncNativeTheme = () => {
      const hostHtml = document.documentElement
      const hostBody = document.body
      const explicit = hostHtml?.getAttribute?.('data-theme') || hostBody?.getAttribute?.('data-theme') || hostBody?.getAttribute?.('data-island-theme')
      const resolved = explicit === 'light' || explicit === 'dark'
        ? explicit
        : hostBody?.hasAttribute?.('data-ds-dark-theme')
          ? 'dark'
          : hostBody?.classList?.contains?.('light')
            ? 'light'
            : null
      if (resolved) targetRoot.setAttribute?.('data-theme', resolved)
      else targetRoot.removeAttribute?.('data-theme')
      const motion = Boolean(hostHtml?.hasAttribute?.('data-kode-scene-motion') || hostBody?.hasAttribute?.('data-kode-scene-motion'))
      if (motion) targetRoot.setAttribute?.('data-kode-scene-motion', '')
      else targetRoot.removeAttribute?.('data-kode-scene-motion')
    }
    syncNativeTheme()
    const Observer = globalThis.MutationObserver
    if (typeof Observer !== 'function') return
    const observer = new Observer(syncNativeTheme)
    const opts = { attributes: true, attributeFilter: ['data-theme', 'data-ds-dark-theme', 'data-island-theme', 'data-kode-scene-motion', 'class'] }
    if (document.documentElement) observer.observe(document.documentElement, opts)
    if (document.body) observer.observe(document.body, opts)
    return () => observer.disconnect()
  }, [nativeDoc, nativeWindow])
  const cameraDocument = nativeDoc ?? (typeof document !== 'undefined' ? document : null)
  const readMenuCamera = () => {
    if (typeof desktop?.isNotched === 'boolean') return desktop.isNotched
    const rootEl = cameraDocument?.documentElement
    return rootEl?.dataset?.kodeMenuCamera === 'true' || rootEl?.getAttribute?.('data-kode-menu-camera') === 'true'
  }
  const [, setCameraSync] = react.useState(0)
  const hasCamera = readMenuCamera()
  react.useEffect(() => {
    const rootEl = cameraDocument?.documentElement
    const Observer = globalThis.MutationObserver
    if (!rootEl || typeof Observer !== 'function') return
    const observer = new Observer(() => setCameraSync(value => value + 1))
    observer.observe(rootEl, { attributes: true, attributeFilter: ['data-kode-menu-camera'] })
    return () => observer.disconnect()
  }, [cameraDocument, nativeWindow])
  const bucketPeriod = usagePeriod(period, range?.since, range?.until)
  const tokenPeriodLabel = kodeT({ today: '今日', month: '本月', all: '全部', custom: '所选范围' }[followRange ? period : tokenPeriod])
  const meter = result?.tokenPeriod === tokenPeriod && (!followRange || (result.period === period && result.range === range)) ? result.meter : null
  const snapshot = result?.period === period && result?.range === range ? result.snapshot : null
  const allHaloItems = buildQuotaHaloItems(quota, snapshot?.rows ?? meter?.rows ?? [])
  const haloItems = allHaloItems.filter(item => isQuotaBackendVisible(item.backend, preferences))
  const cameraLeftCount = Math.ceil(haloItems.length / 2)
  const cameraRightCount = haloItems.length - cameraLeftCount
  const leftHalos = hasCamera ? haloItems.slice(0, cameraLeftCount) : haloItems
  const rightHalos = hasCamera ? haloItems.slice(cameraLeftCount) : []
  const MIN_COLLAPSED_WING = 48
  const CAMERA_WING_PADDING_X = 19
  const estimateWingHalosWidth = count => count > 0 ? count * 28 - 5 : 0
  const compactWingMetricWidth = tokenMetric === 'none' ? 0 : tokenMetric === 'tokens_cost' ? 58 : tokenMetric === 'cost' ? 44 : 28
  const estimatedLeftWing = CAMERA_WING_PADDING_X + estimateWingHalosWidth(cameraLeftCount)
  const estimatedRightWing = CAMERA_WING_PADDING_X + estimateWingHalosWidth(cameraRightCount)
    + (compactWingMetricWidth > 0 ? (cameraRightCount > 0 ? 5 : 0) + compactWingMetricWidth : 0)
  const estimatedCollapsedWing = Math.max(MIN_COLLAPSED_WING, estimatedLeftWing, estimatedRightWing)
  const compactMetricWidth = tokenMetric === 'none' ? 0 : tokenMetric === 'tokens_cost' ? 78 : tokenMetric === 'cost' ? 56 : 52
  const compactContentWidth = 28 + (haloItems.length === 0 ? 34 : haloItems.length * 28) + compactMetricWidth
  const estimatedCollapsedWidth = Math.max(96, compactContentWidth)
  const wingMeasureKey = `${leftHalos.length}:${rightHalos.length}:${tokenMetric}:${tokenPeriodLabel}`
  const [measuredNotchWidth, setMeasuredNotchWidth] = react.useState(0)
  const [measuredNotchWing, setMeasuredNotchWing] = react.useState({ key: '', value: 0 })
  react.useEffect(() => {
    if (!enabled || hasCamera || open) {
      if (measuredNotchWidth !== 0) setMeasuredNotchWidth(0)
      return
    }
    const notchEl = trigger.current
    if (!notchEl || typeof notchEl.querySelector !== 'function') return
    const hostEl = notchEl.querySelector('.kode-island-host')
    const usageEl = notchEl.querySelector('.kode-island-usage')
    const measureElWidth = el => Math.max(el?.getBoundingClientRect?.()?.width ?? 0, el?.scrollWidth ?? 0)
    const hostWidth = measureElWidth(hostEl)
    const usageWidth = measureElWidth(usageEl)
    if (hostWidth <= 0) return
    const nextWidth = Math.max(96, Math.ceil(hostWidth + (usageWidth > 0 ? 6 + usageWidth : 0) + 24))
    if (Number.isFinite(nextWidth) && nextWidth !== measuredNotchWidth) setMeasuredNotchWidth(nextWidth)
  }, [enabled, nativeWindow, hasCamera, open, haloItems.length, tokenMetric, tokenPeriodLabel, meter])
  react.useEffect(() => {
    if (!enabled || !hasCamera) {
      if (measuredNotchWing.value !== 0) setMeasuredNotchWing({ key: '', value: 0 })
      return
    }
    if (open) return
    const notchEl = trigger.current
    if (!notchEl || typeof notchEl.querySelector !== 'function') return
    const hostEl = notchEl.querySelector('.kode-island-host')
    const usageEl = notchEl.querySelector('.kode-island-usage')
    const measureWingContentWidth = el => {
      if (!el || el.children == null) return null
      const getStyle = el.ownerDocument?.defaultView?.getComputedStyle ?? globalThis.getComputedStyle
      const visible = []
      for (const child of [...el.children]) {
        const style = typeof getStyle === 'function' ? getStyle(child) : null
        if (style?.display === 'none') continue
        const rect = child?.getBoundingClientRect?.()
        const hasTransform = Boolean(style?.transform && style.transform !== 'none')
        const width = hasTransform && (child?.offsetWidth ?? 0) > 0
          ? child.offsetWidth
          : Math.max(rect?.width ?? 0, child?.scrollWidth ?? 0, child?.offsetWidth ?? 0)
        if (width > 0) visible.push(width)
      }
      if (!visible.length) return 0
      const elStyle = typeof getStyle === 'function' ? getStyle(el) : null
      const gapValue = parseFloat(elStyle?.columnGap || elStyle?.gap || '')
      const gap = Number.isFinite(gapValue) ? gapValue : 5
      return visible.reduce((sum, width) => sum + width, 0) + gap * (visible.length - 1)
    }
    const leftWidth = measureWingContentWidth(hostEl)
    const rightWidth = measureWingContentWidth(usageEl)
    if (leftWidth === null && rightWidth === null) return
    const nextWing = Math.max(
      MIN_COLLAPSED_WING,
      Math.ceil((leftWidth ?? 0) + CAMERA_WING_PADDING_X),
      Math.ceil((rightWidth ?? 0) + CAMERA_WING_PADDING_X),
    )
    if (Number.isFinite(nextWing) && (nextWing !== measuredNotchWing.value || wingMeasureKey !== measuredNotchWing.key)) {
      setMeasuredNotchWing({ key: wingMeasureKey, value: nextWing })
    }
  }, [enabled, nativeWindow, hasCamera, open, leftHalos.length, rightHalos.length, tokenMetric, tokenPeriodLabel, meter, wingMeasureKey])
  const collapsedWidth = !hasCamera && measuredNotchWidth > 0 ? measuredNotchWidth : estimatedCollapsedWidth
  const collapsedWing = hasCamera && measuredNotchWing.value > 0 && measuredNotchWing.key === wingMeasureKey
    ? measuredNotchWing.value
    : estimatedCollapsedWing
  // The native window is sized by its host, so the collapsed HUD must be measured
  // from the window top edge and reported back before it gets clipped away.
  const hudNode = react.useRef(null)
  const [hudHeight, setHudHeight] = react.useState(0)
  react.useEffect(() => {
    const bottom = hudState ? hudNode.current?.getBoundingClientRect?.()?.bottom : null
    setHudHeight(Number.isFinite(bottom) ? Math.ceil(bottom) + hudGutter : 0)
  }, [hudState])
  react.useEffect(() => {
    if (enabled && desktop?.onMetrics) {
      desktop.onMetrics({ width: collapsedWidth, wing: collapsedWing })
    }
  }, [enabled, collapsedWidth, collapsedWing])
  react.useEffect(() => {
    if (!enabled) return
    // The host only grows the collapsed window; expanded state keeps its own height.
    const hud = open ? 0 : hudHeight
    if (desktop?.onHudHeight) desktop.onHudHeight({ width: open ? 640 : collapsedWidth, height: hud })
    if (nativeWindow) {
      globalThis.kodeDesktop?.resizeIsland({
        width: open ? 640 : collapsedWidth,
        wing: collapsedWing,
        height: open ? Math.min(820, (nativeWindow.screen?.availHeight ?? 852) - 32) : 28,
        hudHeight: hud,
      })
    }
  }, [enabled, nativeWindow, open, collapsedWidth, collapsedWing, hudHeight])
  react.useEffect(() => {
    if (desktop) return
    if (open) { setPresent(true); return }
    setHudState(null)
    const timer = setTimeout(() => setPresent(false), 280)
    return () => clearTimeout(timer)
  }, [open])
  react.useEffect(() => {
    if (!enabled) return
    let alive = true, pending = false, lastLoadedAt = 0, wasHidden = false
    const controller = new AbortController()
    const visible = () => Boolean(desktop) || !document.hidden || Boolean(nativeDoc && !nativeDoc.hidden)
    const readCached = (periodKey, start, end, bypassCache) => {
      const cacheKey = `${desktop ? 'd' : 'w'}:${periodKey}:${start ?? ''}:${end ?? ''}`
      const hit = !bypassCache ? usageClientCache.get(cacheKey) : null
      if (hit && (Date.now() - hit.at) < USAGE_CLIENT_CACHE_MS) return Promise.resolve(hit.value)
      if (!bypassCache && usageClientInflight.has(cacheKey)) return usageClientInflight.get(cacheKey)
      const request = readIslandUsage(desktop?.readUsage, periodKey, start, end, controller.signal).then(value => {
        usageClientCache.set(cacheKey, { value, at: Date.now() })
        return value
      }).finally(() => {
        if (usageClientInflight.get(cacheKey) === request) usageClientInflight.delete(cacheKey)
      })
      if (!bypassCache) usageClientInflight.set(cacheKey, request)
      return request
    }
    const load = async (bypassCache = false) => {
      if (!visible()) { wasHidden = true; return }
      if (pending) return
      pending = true; setLoading(true); setError('')
      try {
        const read = (p, start, end) => readCached(p, start, end, bypassCache)
        const meterRequest = followRange ? read(bucketPeriod, range?.since, range?.until) : read(tokenPeriod)
        const snapshotRequest = open && !followRange && (period !== tokenPeriod || range) ? read(bucketPeriod, range?.since, range?.until) : meterRequest
        const [meterResult, snapshotResult] = await Promise.allSettled([meterRequest, snapshotRequest])
        if (alive) {
          lastLoadedAt = Date.now()
          wasHidden = false
          setResult(prior => ({
            meter: meterResult.status === 'fulfilled' ? meterResult.value : prior?.tokenPeriod === tokenPeriod && !followRange ? prior.meter : null,
            tokenPeriod,
            snapshot: snapshotResult.status === 'fulfilled' ? snapshotResult.value : null,
            range: open || followRange ? range : null,
            period: open || followRange ? period : tokenPeriod,
          }))
        }
        if (snapshotResult.status === 'rejected') throw snapshotResult.reason
      } catch (error) { if (alive && !controller.signal.aborted) setError(error.message) }
      finally { pending = false; if (alive) setLoading(false) }
    }
    void load(true)
    const intervalMs = desktop && !open ? 180_000 : 120_000
    const timer = setInterval(() => void load(true), intervalMs)
    const onVisibility = () => {
      if (!visible()) { wasHidden = true; return }
      if (wasHidden || !lastLoadedAt || (Date.now() - lastLoadedAt) >= ISLAND_WAKE_THROTTLE_MS) void load(wasHidden)
    }
    const onFocus = () => {
      if (!lastLoadedAt || (Date.now() - lastLoadedAt) >= ISLAND_WAKE_THROTTLE_MS) void load(false)
    }
    document.addEventListener('visibilitychange', onVisibility)
    nativeDoc?.addEventListener('visibilitychange', onVisibility)
    const offFocus = nativeListener(nativeWindow?.popup, 'focus', onFocus)
    return () => {
      alive = false; controller.abort(); clearInterval(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      nativeDoc?.removeEventListener('visibilitychange', onVisibility)
      offFocus()
    }
  }, [enabled, tokenPeriod, period, bucketPeriod, range, open, refresh, nativeWindow])
  react.useEffect(() => {
    if (!open) return
    const dismissOutsidePointer = event => {
      if (root.current?.contains?.(event.target)) return
      closeIsland({ suppressHover: 'none', cooldownMs: ISLAND_HOVER_COOLDOWN_LEAVE_MS })
    }
    const dismissFromExternal = payload => {
      const reason = typeof payload === 'string' ? payload : payload?.reason ?? 'blur'
      if (reason === 'blur' && Date.now() < nativePickerGuardUntilRef.current) return
      closeIsland({ suppressHover: 'none', cooldownMs: ISLAND_HOVER_COOLDOWN_LEAVE_MS })
    }
    const onNativeBlur = () => dismissFromExternal('blur')
    const onNativeDocMouseLeave = () => scheduleHoverClose()
    document.addEventListener?.('pointerdown', dismissOutsidePointer, true)
    nativeDoc?.addEventListener?.('pointerdown', dismissOutsidePointer, true)
    nativeDoc?.documentElement?.addEventListener?.('mouseleave', onNativeDocMouseLeave)
    const offBlur = nativeListener(nativeWindow?.popup, 'blur', onNativeBlur)
    const offDesktopDismiss = nativeWindow ? globalThis.kodeDesktop?.onIslandDismiss?.(dismissFromExternal) : null
    return () => {
      document.removeEventListener?.('pointerdown', dismissOutsidePointer, true)
      nativeDoc?.removeEventListener?.('pointerdown', dismissOutsidePointer, true)
      nativeDoc?.documentElement?.removeEventListener?.('mouseleave', onNativeDocMouseLeave)
      offBlur()
      if (typeof offDesktopDismiss === 'function') offDesktopDismiss()
    }
  }, [open, nativeWindow])
  const rangeEnd = range?.until ?? snapshot?.until_ms ?? Date.now()
  const rangeStart = range?.since ?? usageDefaultStart(snapshot, bucketPeriod, rangeEnd)
  const view = usageView(snapshot, bucketPeriod, dimension, selected, new Date(rangeEnd), rangeStart), { totals, rows, timeline } = view
  const dimensionLabel = kodeT(usageDimensions[dimension])
  const unit = kodeT(bucketPeriod === 'today' ? '小时' : bucketPeriod === 'month' ? '天' : '月')
  const formatTime = value => new Date(value).toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const startLabel = formatTime(rangeStart), endLabel = formatTime(rangeEnd)
  const chartTime = value => {
    const date = new Date(value)
    if (bucketPeriod === 'today') return islandClock.format(date)
    if (bucketPeriod === 'all') return date.getFullYear() + '/' + (date.getMonth() + 1)
    return (date.getMonth() + 1) + '/' + date.getDate()
  }
  const rangeLabel = kodeT('{start} — {end} · 按{unit}', { start: startLabel, end: endLabel, unit })
  const startInput = rangeInputs.start ?? usageDateTime(rangeStart), endInput = rangeInputs.end ?? usageDateTime(rangeEnd)
  const startValue = new Date(startInput).getTime(), endValue = new Date(endInput).getTime()
  const rangeValid = Number.isFinite(startValue) && Number.isFinite(endValue) && startValue >= 0 && startValue <= endValue && endValue <= Date.now()
  const changeRange = (edge, value) => {
    const next = { start: startInput, end: endInput, [edge]: value }
    setRangeInputs(next)
    const since = new Date(next.start).getTime(), until = new Date(next.end).getTime()
    if (Number.isFinite(since) && Number.isFinite(until) && since >= 0 && since <= until && until <= Date.now()) {
      setRange({ since, until }); setPeriod('custom'); setShowRange(true)
    }
  }
  const toggle = key => setSelected(prior => {
    const next = new Set(prior ?? view.groups.map(row => row.key))
    if (next.has(key)) next.delete(key); else next.add(key)
    return [...next]
  })
  const toggleAll = () => {
    if (!view.groups.length) return
    setSelected(prior => isAllGroupsSelected(view.groups, prior) ? [] : null)
  }
  const exact = value => Number.isFinite(value) ? islandExactNumber.format(value) : '—'
  const quotaBackend = dimension === 'backend' && selected?.length === 1 ? selected[0] : undefined
  const selectQuotaBackend = backend => {
    setDimension('backend')
    setSelected(quotaBackend === backend ? null : [backend])
  }
  const compact = compactQuota(quota, preferences)
  const compactQuotaLabel = compact ? kodeT('；本机订阅最低剩余 {rem}%', { rem: Math.round(Math.max(0, Math.min(100, compact.window.remaining_percent))) }) : ''
  const now = new Date()
  const activeHaloBackend = open ? (quotaTab && quotaTab !== 'all' ? quotaTab : quotaBackend) : quotaBackend
  const dualVisualSupported = period === 'month' || period === 'all' || period === 'custom'
  const activeVisualMode = dualVisualSupported ? (chartModes[period] ?? 'dots') : 'area'
  const setVisualMode = mode => setChartModes(prior => ({ ...prior, [period]: mode }))
  const needsAllDailyBreakdown = Boolean(
    enabled && open && activeVisualMode === 'dots' && (period === 'all' || bucketPeriod === 'all')
    && snapshot && selected !== null && selected.length > 0 && dimension !== 'backend' && (snapshot.daily?.length ?? 0) > 0,
  )
  const allDailyStartMs = (() => {
    if (!needsAllDailyBreakdown) return null
    if (range?.since != null) return range.since
    const first = snapshot?.daily?.[0]?.date
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(first ?? ''))
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime() : null
  })()
  react.useEffect(() => {
    if (!needsAllDailyBreakdown || allDailyStartMs === null) {
      if (allDailySnapshot) setAllDailySnapshot(null)
      return
    }
    const controller = new AbortController()
    readIslandUsage(desktop?.readUsage, 'month', allDailyStartMs, range?.until ?? null, controller.signal)
      .then(data => { if (!controller.signal.aborted) setAllDailySnapshot(data) }, () => {})
    return () => controller.abort()
  }, [needsAllDailyBreakdown, allDailyStartMs, range?.until, refresh])
  const dotView = activeVisualMode === 'dots' && snapshot
    ? buildDshDotView(snapshot, needsAllDailyBreakdown ? allDailySnapshot : null, period, bucketPeriod, range, rangeEnd, dimension, selected, rows, view)
    : null
  const dualModeToggle = dualVisualSupported && h('span', { className: 'kode-token-vis-switch', role: 'group', 'aria-label': '图表视图' },
    h('button', { type: 'button', 'aria-pressed': activeVisualMode === 'dots', onClick: () => setVisualMode('dots') }, '点阵'),
    h('button', { type: 'button', 'aria-pressed': activeVisualMode === 'area', onClick: () => setVisualMode('area') }, '累积图'))
  const infoHudText = [
    kodeT('统计与额度说明'),
    kodeT('· 本机订阅：余量越用越少（>35% 绿，16%–35% 黄，≤15% 红）'),
    kodeT('· Token 用量：聚合本机与 SSH 设备 CLI 历史记录'),
    kodeT('· 每 30 秒自动刷新，不等同于当前对话上下文窗口占用'),
    ...(snapshot?.warnings ?? []).map(w => kodeT('· 提示：{warning}', { warning: w })),
  ].join('\n')
  const updateHud = event => {
    clearLeaveTimer()
    const target = event?.target?.closest?.('[data-kode-hud]')
    if (!target) { if (hudState) setHudState(null); return }
    const text = target.getAttribute('data-kode-hud')
    if (!text) { if (hudState) setHudState(null); return }
    const railRect = root.current?.getBoundingClientRect?.()
    const targetRect = target.getBoundingClientRect?.()
    if (!railRect || !targetRect) { setHudState({ text, left: 16, top: 44 }); return }
    const left = Math.max(8, Math.min(railRect.width - 252, targetRect.left - railRect.left + targetRect.width / 2 - 122))
    const top = targetRect.bottom - railRect.top + 7
    setHudState({ text, left, top })
  }
  const onRailPointerEnter = () => {
    clearLeaveTimer()
    if (openRef.current) return
    if (suppressHoverUntilLeaveRef.current) return
    if (Date.now() < hoverCooldownUntilRef.current) return
    openIsland({ pin: false })
  }
  const onRailPointerLeave = () => {
    setHudState(null)
    scheduleHoverClose()
  }
  const handleInternalInteract = event => {
    const target = event?.target
    if (!target || typeof target.closest !== 'function') return
    if (target.closest('.kode-token-close, .kode-n1-top-readout')) return
    if (target.closest('select, input[type="datetime-local"], input[type="date"], input[type="time"]')) {
      nativePickerGuardUntilRef.current = Date.now() + ISLAND_NATIVE_PICKER_GUARD_MS
    }
    if (target.closest('.kode-token-panel, .kode-n1-top-strip')) {
      clearLeaveTimer()
      pinnedRef.current = true
    }
  }
  const onNotchClick = event => {
    const halo = event?.target?.closest?.('.kode-c2-halo')
    const backend = halo?.getAttribute?.('data-backend')
    if (backend) {
      setQuotaTab(backend)
      openIsland({ pin: true })
      return
    }
    if (!openRef.current || !pinnedRef.current) {
      openIsland({ pin: true })
      return
    }
    closeIsland({ suppressHover: 'until-leave', cooldownMs: ISLAND_HOVER_COOLDOWN_CLOSE_MS })
  }
  const meterCost = Number.isFinite(meter?.totals?.cost_usd)
    ? meter.totals.cost_usd
    : (meter?.rows ?? []).reduce((sum, row) => sum + (Number.isFinite(row.cost_usd) ? row.cost_usd : 0), 0)
  const meterCostText = formatUsageCost(meterCost)
  const tokenNotchHud = tokenMetric === 'cost'
    ? [
      kodeT('{period}预估 API 折算费用（本机 + SSH）', { period: tokenPeriodLabel }),
      kodeT('费用：{cost}（共 {total} tokens）', { cost: formatUsageCostExact(meterCost), total: exact(meter?.totals?.total_tokens) }),
    ].join('\n')
    : [
      kodeT('{period} Token 汇总（本机 + SSH）', { period: tokenPeriodLabel }),
      kodeT('总计 {total} tokens{cost}', { total: exact(meter?.totals?.total_tokens), cost: meterCost > 0 ? kodeT(' · 预估费用 {cost}', { cost: formatUsageCostExact(meterCost) }) : '' }),
    ].join('\n')
  const tokenReadout = tokenMetric === 'none' ? null
    : tokenMetric === 'cost'
      ? h('span', { className: 'kode-island-token-stack', 'data-metric': 'cost', 'data-kode-hud': tokenNotchHud },
        h('strong', { className: 'kode-island-cost-value' }, meterCostText),
        h('span', { className: 'kode-island-period-label' }, kodeT('{period}费用', { period: tokenPeriodLabel })))
      : tokenMetric === 'tokens_cost'
        ? h('span', { className: 'kode-island-token-stack', 'data-metric': 'tokens_cost', 'data-kode-hud': tokenNotchHud },
          h('strong', null, usageNumber(meter?.totals?.total_tokens)),
          h('span', { className: 'kode-island-period-label' }, `${tokenPeriodLabel} · `, h('span', { className: 'kode-island-cost-accent' }, meterCostText)))
        : h('span', { className: 'kode-island-token-stack', 'data-metric': 'tokens', 'data-kode-hud': tokenNotchHud },
          h('strong', null, usageNumber(meter?.totals?.total_tokens)),
          h('span', { className: 'kode-island-period-label' }, tokenPeriodLabel))
  const hoistedTabs = Boolean(!hasCamera && (quota?.backends?.length > 0))
  const quotaAccountsAll = (quota?.backends ?? []).map(account => {
    const name = usageBackendNames[account.backend] ?? account.backend
    return { ...account, name, groups: quotaGroups(account.windows, account.backend, name) }
  })
  const quotaAccountsVisible = quotaAccountsAll.filter(account => isQuotaBackendVisible(account.backend, preferences))
  const validHoistedTab = (quotaTab === 'all' && quotaAccountsVisible.length > 1) || quotaAccountsVisible.some(a => a.backend === quotaTab)
    ? quotaTab : quotaAccountsVisible[0]?.backend ?? null
  const updatedTextTop = quota?.fetched_at_ms > 0 ? kodeT('{time} 更新', { time: islandClock.format(quota.fetched_at_ms) }) : ''
  const hiddenCountTop = quotaAccountsAll.length - quotaAccountsVisible.length
  const canManageTop = quotaAccountsAll.length > 0

  // Bidirectional FLIP halo transition & top-strip animation (keeps 23x23 halo height constant!)
  const prevFlipOpenRef = react.useRef(open)
  const haloRectsRef = react.useRef(new Map())
  const stripWidthRef = react.useRef(collapsedWidth)
  react.useEffect(() => {
    if (!open && ringEditorOpen) setRingEditorOpen(false)
  }, [open, ringEditorOpen])
  react.useEffect(() => {
    setRingEditorOpen(false)
  }, [quotaTab])
  react.useEffect(() => {
    if (cliPickerOpen && ringEditorOpen) setRingEditorOpen(false)
  }, [cliPickerOpen])
  ;(react.useLayoutEffect ?? react.useEffect)(() => {
    const rootEl = root.current
    if (!rootEl || typeof rootEl.querySelectorAll !== 'function') {
      prevFlipOpenRef.current = open
      return
    }
    const reduced = Boolean(globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches)
    const captureHalos = () => {
      const nextMap = new Map()
      const selector = open && hoistedTabs
        ? '.kode-n1-top-strip .kode-c2-halo[data-backend]'
        : open
          ? '.kode-n1-tab[data-backend] .kode-cli-avatar, .kode-token-notch .kode-c2-halo[data-backend]'
          : '.kode-token-notch .kode-c2-halo[data-backend]'
      rootEl.querySelectorAll(selector).forEach(el => {
        const key = el.closest('[data-backend]')?.getAttribute('data-backend') ?? el.getAttribute('data-backend')
        const rect = el.getBoundingClientRect?.()
        if (key && rect && rect.width > 0) nextMap.set(key, rect)
      })
      const activeBar = open && hoistedTabs
        ? rootEl.querySelector('.kode-n1-top-strip')
        : rootEl.querySelector('.kode-token-notch')
      const barRect = activeBar?.getBoundingClientRect?.()
      if (barRect && barRect.width > 0) stripWidthRef.current = barRect.width
      haloRectsRef.current = nextMap
    }

    const wasOpen = prevFlipOpenRef.current
    prevFlipOpenRef.current = open
    if (wasOpen !== open && !reduced) {
      const easing = 'cubic-bezier(0.22, 1, 0.36, 1)'
      const dur = open ? 300 : 260
      if (hoistedTabs) {
        if (open) {
          const stripEl = rootEl.querySelector('.kode-n1-top-strip')
          const afterW = stripEl?.getBoundingClientRect?.()?.width ?? 0
          const beforeW = stripWidthRef.current || collapsedWidth
          if (stripEl && typeof stripEl.animate === 'function' && afterW > 0 && Math.abs(afterW - beforeW) > 1) {
            stripEl.getAnimations?.().forEach(a => a.cancel())
            stripEl.animate(
              [{ width: `${Math.round(beforeW)}px`, opacity: 0.9 }, { width: `${Math.round(afterW)}px`, opacity: 1 }],
              { duration: dur, easing },
            )
            stripEl.querySelectorAll('.kode-n1-tab-label').forEach(lbl => {
              lbl.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: dur, easing })
            })
          }
          rootEl.querySelectorAll('.kode-n1-top-strip .kode-c2-halo[data-backend]').forEach(el => {
            const key = el.getAttribute('data-backend')
            const r0 = haloRectsRef.current.get(key)
            const r1 = el.getBoundingClientRect?.()
            if (r0 && r1 && typeof el.animate === 'function') {
              el.getAnimations?.().forEach(a => a.cancel())
              el.animate(
                [{ transform: `translate3d(${(r0.left - r1.left).toFixed(1)}px, 0px, 0)` }, { transform: 'translate3d(0px, 0px, 0)' }],
                { duration: dur, easing },
              )
            }
          })
        } else {
          const notchEl = rootEl.querySelector('.kode-token-notch')
          const afterW = notchEl?.getBoundingClientRect?.()?.width ?? collapsedWidth
          const beforeW = stripWidthRef.current || afterW
          if (notchEl && typeof notchEl.animate === 'function' && afterW > 0 && Math.abs(afterW - beforeW) > 1) {
            notchEl.getAnimations?.().forEach(a => a.cancel())
            notchEl.animate(
              [{ width: `${Math.round(beforeW)}px` }, { width: `${Math.round(afterW)}px` }],
              { duration: dur, easing },
            )
          }
          rootEl.querySelectorAll('.kode-token-notch .kode-c2-halo[data-backend]').forEach(el => {
            const key = el.getAttribute('data-backend')
            const r0 = haloRectsRef.current.get(key)
            const r1 = el.getBoundingClientRect?.()
            if (r0 && r1 && typeof el.animate === 'function') {
              el.getAnimations?.().forEach(a => a.cancel())
              el.animate(
                [{ transform: `translate3d(${(r0.left - r1.left).toFixed(1)}px, 0px, 0)` }, { transform: 'translate3d(0px, 0px, 0)' }],
                { duration: dur, easing },
              )
            }
          })
        }
      } else if (hasCamera && open) {
        rootEl.querySelectorAll('.kode-n1-tab[data-backend] .kode-cli-avatar').forEach(el => {
          const key = el.closest('[data-backend]')?.getAttribute('data-backend')
          const r0 = haloRectsRef.current.get(key)
          const r1 = el.getBoundingClientRect?.()
          if (r0 && r1 && typeof el.animate === 'function') {
            el.getAnimations?.().forEach(a => a.cancel())
            el.animate(
              [{ transform: `translate3d(${(r0.left - r1.left).toFixed(1)}px, ${(r0.top - r1.top).toFixed(1)}px, 0)` }, { transform: 'translate3d(0px, 0px, 0)' }],
              { duration: dur, easing },
            )
          }
        })
      }
    }
    const raf = globalThis.requestAnimationFrame?.(captureHalos)
    if (!raf) captureHalos()
    return () => { if (raf) globalThis.cancelAnimationFrame?.(raf) }
  }, [open, present, hoistedTabs, hasCamera, collapsedWidth])

  // Sync per-surface viewport/scene-aligned poster slice offsets (--kode-notch-gp-x/y)
  // strictly on mount, panel state changes, ResizeObserver, window.resize, and body poster/glass attribute changes
  // (never on scroll or video frames, and never triggering React setState).
  ;(react.useLayoutEffect ?? react.useEffect)(() => {
    if (!enabled || nativeDoc) return
    const railEl = root.current
    if (!railEl || typeof railEl.getBoundingClientRect !== 'function') return
    const doc = railEl.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null)
    if (!doc) return
    let disposed = false
    let rafId = 0
    const offsetCache = new WeakMap()
    const observedNodes = new Set()
    let observedScene = null
    let ro = null

    const isRootContainer = node => {
      if (!node || node === doc.body || node === doc.documentElement) return true
      const tag = String(node.tagName || '').toUpperCase()
      return tag === 'BODY' || tag === 'HTML'
    }

    const findSceneRoot = () => {
      if (typeof doc.querySelectorAll === 'function') {
        for (const sel of ['[data-kode-scene-glass="snapshot"]', '[data-kode-scene]']) {
          let list = null
          try { list = doc.querySelectorAll(sel) } catch {}
          if (!list) continue
          for (const node of list) {
            if (isRootContainer(node)) continue
            const r = node.getBoundingClientRect?.()
            if (r && r.width > 0 && r.height > 0) return node
          }
        }
      }
      for (const sel of ['[data-kode-scene-glass="snapshot"]:not(body):not(html)', '[data-kode-scene]:not(body):not(html)']) {
        let node = null
        try { node = doc.querySelector?.(sel) } catch {}
        if (node && !isRootContainer(node)) {
          const r = node.getBoundingClientRect?.()
          if (!r || (r.width > 0 && r.height > 0)) return node
        }
      }
      return null
    }

    const syncObservedScene = sceneEl => {
      if (!ro || sceneEl === observedScene) return
      if (observedScene && !observedNodes.has(observedScene)) {
        try { ro.unobserve(observedScene) } catch {}
      }
      observedScene = sceneEl
      if (observedScene && !observedNodes.has(observedScene)) {
        try { ro.observe(observedScene) } catch {}
      }
    }

    const syncOffsets = () => {
      if (disposed) return
      const railRect = railEl.getBoundingClientRect?.()
      if (!railRect || !(railRect.width > 0)) return
      const sceneEl = findSceneRoot()
      syncObservedScene(sceneEl)
      const sceneRect = sceneEl?.getBoundingClientRect?.()
      const originLeft = sceneRect && sceneRect.width > 0 ? sceneRect.left : 0
      const originTop = sceneRect && sceneRect.height > 0 ? sceneRect.top : 0

      const targets = [
        trigger.current,
        railEl.querySelector?.('.kode-n1-top-strip'),
        railEl.querySelector?.('.kode-token-panel'),
        hudNode.current,
      ].filter(Boolean)

      const writes = []
      for (const el of targets) {
        if (typeof el.getBoundingClientRect !== 'function' || typeof el.style?.setProperty !== 'function') continue
        const rect = el.getBoundingClientRect()
        let elLeft = rect.left
        let elTop = rect.top
        const ow = Number(el.offsetWidth) || 0
        if (ow > 0 && Math.abs(rect.width - ow) > 2) {
          elLeft = el.classList?.contains?.('kode-island-hud')
            ? railRect.left + (Number(el.offsetLeft) || 0)
            : railRect.left + (railRect.width - ow) / 2
          elTop = railRect.top + (Number(el.offsetTop) || 0)
        } else if (!(rect.width > 0 && rect.height > 0)) {
          continue
        }
        const x = Math.round((originLeft - elLeft) * 10) / 10
        const y = Math.round((originTop - elTop) * 10) / 10
        const sig = `${x}|${y}`
        if (offsetCache.get(el) === sig) continue
        writes.push([el, x, y, sig])
      }
      for (const [el, x, y, sig] of writes) {
        el.style.setProperty('--kode-notch-gp-x', `${x}px`)
        el.style.setProperty('--kode-notch-gp-y', `${y}px`)
        offsetCache.set(el, sig)
      }
    }

    const scheduleSync = () => {
      if (disposed) return
      const raf = win?.requestAnimationFrame ?? globalThis.requestAnimationFrame
      if (typeof raf !== 'function') {
        syncOffsets()
        return
      }
      if (rafId) return
      rafId = raf(() => {
        rafId = 0
        syncOffsets()
      })
    }

    const RO = win?.ResizeObserver ?? globalThis.ResizeObserver
    if (typeof RO === 'function') {
      ro = new RO(scheduleSync)
      const staticTargets = [
        railEl,
        trigger.current,
        railEl.querySelector?.('.kode-n1-top-strip'),
        railEl.querySelector?.('.kode-token-panel'),
        hudNode.current,
      ].filter(Boolean)
      for (const node of new Set(staticTargets)) {
        observedNodes.add(node)
        try { ro.observe(node) } catch {}
      }
    }

    syncOffsets()

    // Watch body's data-kode-scene-glass / style mutations only (never childList/subtree/scroll)
    // so late-arriving --kode-glass-blurred-poster or --kode-gp-vw/vh resyncs coordinates and scene RO.
    const readBodyGlassSig = () => {
      const bodyEl = doc.body
      if (!bodyEl) return ''
      const attr = bodyEl.getAttribute?.('data-kode-scene-glass') ?? ''
      const poster = bodyEl.style?.getPropertyValue?.('--kode-glass-blurred-poster') ?? ''
      const vw = bodyEl.style?.getPropertyValue?.('--kode-gp-vw') ?? ''
      const vh = bodyEl.style?.getPropertyValue?.('--kode-gp-vh') ?? ''
      return `${attr}|${poster}|${vw}|${vh}`
    }
    let lastBodyGlassSig = readBodyGlassSig()
    const MO = win?.MutationObserver ?? globalThis.MutationObserver
    let mo = null
    if (typeof MO === 'function' && doc.body) {
      mo = new MO(() => {
        const nextSig = readBodyGlassSig()
        if (nextSig === lastBodyGlassSig) return
        lastBodyGlassSig = nextSig
        scheduleSync()
      })
      try {
        mo.observe(doc.body, { attributes: true, attributeFilter: ['data-kode-scene-glass', 'style'] })
      } catch {}
    }

    win?.addEventListener?.('resize', scheduleSync, { passive: true })
    return () => {
      disposed = true
      if (rafId) {
        const cancelRaf = win?.cancelAnimationFrame ?? globalThis.cancelAnimationFrame
        cancelRaf?.(rafId)
        rafId = 0
      }
      ro?.disconnect?.()
      mo?.disconnect?.()
      win?.removeEventListener?.('resize', scheduleSync)
    }
  }, [enabled, nativeDoc, open, present, hoistedTabs, hasCamera, collapsedWidth, hudState])

  const notchState = ['ongoing', 'running', 'delegating', 'awaiting', 'done'].includes(status?.state) ? status.state : 'idle'
  const statusLabel = kodeT(status?.label)
  const content = h('div', { className: 'kode-token-rail', 'data-dsh': 'true', 'data-hoisted': hoistedTabs && open ? 'true' : undefined, ref: root,
    onPointerEnter: onRailPointerEnter,
    onPointerOver: updateHud,
    onPointerLeave: onRailPointerLeave,
    onPointerDownCapture: handleInternalInteract,
    onClickCapture: handleInternalInteract,
    onKeyDown: event => {
      if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); closeIsland({ suppressHover: 'none', cooldownMs: ISLAND_HOVER_COOLDOWN_CLOSE_MS }); trigger.current?.focus?.() }
    } },
    h('button', { type: 'button', ref: trigger, className: 'kode-token-notch', 'data-state': notchState, 'aria-expanded': open, 'aria-controls': panelId,
      onPointerEnter: onRailPointerEnter,
      onClick: onNotchClick,
      title: kodeT('{status} · 本机和 SSH 设备的{period} CLI 用量{warning}', {
        status: statusLabel, period: tokenPeriodLabel,
        warning: meter?.warnings?.length ? kodeT('（部分统计不可用）') : '',
      }),
      'aria-label': kodeT('{status}；{period} Token 用量：{total}{cost}{quota}', {
        status: statusLabel, period: tokenPeriodLabel, total: usageNumber(meter?.totals?.total_tokens),
        cost: meterCost > 0 ? kodeT('，预估费用：{cost}', { cost: meterCostText }) : '', quota: compactQuotaLabel,
      }) },
      h('span', { className: 'kode-notch-aura-wash', 'aria-hidden': 'true' }),
      h('span', { className: 'kode-notch-aura-rim', 'aria-hidden': 'true' }),
      h('span', { className: 'kode-token-notch-grid' },
        h('span', { className: 'kode-island-host' },
          haloItems.length === 0 && h('span', { className: 'kode-island-name' }, 'Kode'),
          ...leftHalos.map(item => renderC2QuotaHalo(h, item, quota, activeHaloBackend === item.backend, now, resolveAvatar, preferences))),
        h('span', { className: 'kode-island-camera-gap', 'aria-hidden': 'true' }),
        h('span', { className: 'kode-island-usage' },
          ...rightHalos.map(item => renderC2QuotaHalo(h, item, quota, activeHaloBackend === item.backend, now, resolveAvatar, preferences)),
          tokenReadout))),
    present && hoistedTabs && h('div', { className: 'kode-n1-top-strip', 'data-open': open, 'data-state': notchState, 'aria-label': statusLabel, title: statusLabel },
      h('span', { className: 'kode-notch-aura-wash', 'aria-hidden': 'true' }),
      h('span', { className: 'kode-notch-aura-rim', 'aria-hidden': 'true' }),
      h('span', { className: 'kode-n1-top-left' },
        renderQuotaTabsStrip(h, quotaAccountsVisible, quotaAccountsAll, {
          snapshot: quota, now, validTab: validHoistedTab, setQuotaTab, selectBackend: selectQuotaBackend,
          selectedBackend: quotaBackend, updatedText: updatedTextTop, canManage: canManageTop,
          cliPickerOpen, setCliPickerOpen, hiddenCount: hiddenCountTop, resolveAvatar, preferences, haloInTabs: true,
        })),
      h('button', { type: 'button', className: 'kode-n1-top-readout', onClick: () => { closeIsland({ suppressHover: 'until-leave', cooldownMs: ISLAND_HOVER_COOLDOWN_CLOSE_MS }); trigger.current?.focus?.() }, title: '收起用量为刘海胶囊' },
        tokenReadout ?? h('span', { className: 'kode-island-period-label' }, '收起'))),
    present && h('section', { id: panelId, ref: desktop?.panelRef, onAnimationEnd: desktop?.onPanelAnimationEnd, className: 'kode-token-panel', 'data-open': open, 'data-hoisted': hoistedTabs ? 'true' : undefined, inert: !open ? '' : undefined, 'aria-hidden': !open || undefined, 'aria-label': 'Token 用量', 'aria-busy': loading },
      renderQuota(h, quota, quotaFailed, selectQuotaBackend, quotaBackend, snapshot?.rows ?? [], quotaTab, setQuotaTab, quotaLoading, () => setRefresh(value => value + 1), resolveAvatar, preferences, updatePreferences, cliPickerOpen, setCliPickerOpen, { hoistedTabs, ringEditorOpen, setRingEditorOpen }),
      h('div', { className: 'kode-token-toolbar' },
        h('div', { className: 'kode-token-periods', role: 'group', 'aria-label': '统计范围' },
          ...[['today', '今天'], ['month', '本月'], ['all', '全部']].map(([id, label]) => h('button', {
            key: id, type: 'button', 'aria-pressed': period === id,
            onClick: () => { setPeriod(id); setRange(null); setRangeInputs({ start: null, end: null }); setSelected(null); setShowRange(false) },
          }, label)),
          h('button', {
            key: 'custom', type: 'button', 'aria-pressed': period === 'custom' || showRange,
            onClick: () => setShowRange(value => !value),
          }, '自定义')),
        h('div', { className: 'kode-token-actions' },
          h('button', { type: 'button', className: 'kode-token-info-btn', 'aria-label': '统计说明', 'data-kode-hud': infoHudText, title: infoHudText }, renderIslandIcon(h, 'info', 13)),
          h('button', {
            className: 'kode-token-refresh',
            type: 'button',
            disabled: loading,
            'data-loading': loading ? 'true' : undefined,
            'aria-label': loading ? '正在刷新数据' : '刷新数据',
            'data-kode-hud': [kodeT('刷新数据'), kodeT('立即拉取最新订阅额度与 Token 用量')].join('\n'),
            title: kodeT('刷新数据'),
            onClick: () => setRefresh(value => value + 1),
          }, renderIslandIcon(h, 'refresh', 13)),
          h('button', {
            type: 'button',
            className: 'kode-token-close',
            'aria-label': '收起 token 统计',
            'data-kode-hud': kodeT('收起面板 (Esc)'),
            title: kodeT('收起面板 (Esc)'),
            onClick: () => { closeIsland({ suppressHover: 'none', cooldownMs: ISLAND_HOVER_COOLDOWN_CLOSE_MS }); trigger.current?.focus?.() },
          }, renderIslandIcon(h, 'close', 13)))),
      h('div', { id: panelId + '-range', className: 'kode-token-start', role: 'group', 'aria-label': '统计时间范围', hidden: !(showRange || period === 'custom') },
        ...[['start', '开始时间', startInput], ['end', '结束时间', endInput]].map(([edge, label, value]) => h('label', { key: edge }, label,
          h('input', { type: 'datetime-local', step: 1, value, onChange: event => changeRange(edge, event.target.value), 'aria-label': label, 'aria-invalid': !rangeValid || undefined }))),
        !rangeValid && h('span', { role: 'alert', className: 'kode-token-error' }, '开始时间不能晚于结束时间，结束时间不能晚于当前时间。')),
      snapshot && !error && renderDshUsageSummary(h, totals, exact),
      error ? h('p', { role: 'alert', className: 'kode-token-error' }, error, h('button', { type: 'button', className: 'kode-token-retry-btn', onClick: () => setRefresh(value => value + 1) }, renderIslandIcon(h, 'refresh'), '重试')) : !snapshot ? h('p', { role: 'status' }, '正在读取 CLI 历史…') : h(react.Fragment, null,
        renderDshTopFilters(h, view.groups, totals.total_tokens, dimension, selected, id => {
          setDimension(id)
          setSelected(null)
        }, toggle, exact, quota, resolveAvatar, toggleAll),
        activeVisualMode === 'area' && (snapshot.timeline ? h('div', { className: 'kode-token-visuals' },
          renderStackedAreaChart(h, view, panelId, rangeLabel, dimensionLabel, unit, startLabel, endLabel, chartTime, rangeStart, rangeEnd, exact, dualModeToggle)) : h('p', { className: 'kode-token-error', role: 'status' }, '此主机需更新 Kode 服务后才能显示分维度堆积统计。')),
        activeVisualMode === 'dots' && (snapshot.timeline
          ? h('section', { className: 'kode-token-visuals kode-token-dots-card' },
            h('div', { className: 'kode-island-section-head' },
              h('span', { className: 'kode-token-chart-meta', title: rangeLabel }, dotView.meta),
              dualModeToggle),
            h(IslandHistory, { key: `dsh-${dotView.period}-${range?.since ?? 'preset'}-${range?.until ?? 'present'}`, react, desktopRead: desktop?.readUsage,
              end: range?.until ?? null, dimension, selected, refresh, format: usageNumber, active: open,
              period: dotView.period, timeline: dotView.timeline, viewMax: dotView.max, exact, chartTime, inline: true, renderIcon: renderIslandIcon }))
          : h('p', { className: 'kode-token-error', role: 'status' }, '此主机需更新 Kode 服务后才能显示历史点阵。')),
        h('details', { className: 'kode-token-disclosure kode-token-table-drawer' },
          h('summary', null, '用量明细表', h('small', null, kodeT('{dimension} · {count} 项', { dimension: dimensionLabel, count: rows.length }))),
          renderUsageTable(h, rows, totals.total_tokens, dimension, selected, exact, view.groups.length > 0),
          h(IslandRawDetails, { react, snapshot, dimension, selected, backendNames: usageBackendNames, format: usageNumber, renderIcon: renderIslandIcon })),
        snapshot.warnings?.length > 0 && h('details', { className: 'kode-token-disclosure' },
          h('summary', null, '统计状态', h('small', null, kodeT('{count} 条提示', { count: snapshot.warnings.length }))),
          ...snapshot.warnings.map((warning, i) => h('p', { key: i, className: 'kode-token-error' }, warning))))),
    hudState && h('div', { ref: hudNode, className: 'kode-island-hud', role: 'tooltip', style: { left: hudState.left + 'px', top: hudState.top + 'px' } },
      ...hudState.text.split('\n').map((line, index) => h('div', { key: index, className: index === 0 ? 'kode-island-hud-title' : 'kode-island-hud-line' }, line))))
  let portal = null
  if (enabled && nativeDoc && nativeDoc === nativeWindow?.doc) {
    try {
      portal = react_dom.createPortal(h(react.Fragment, null, h('style', { 'data-kode-native-island': '' }, (document.querySelector('[data-kode-workbench]')?.textContent ?? '') + nativeIslandStyle), content), nativeDoc.body)
    } catch { /* Recover after commit, outside React render. */ }
  }
  const failed = enabled && nativeWindow && !portal
  react.useEffect(() => {
    if (failed) nativeWindow.recover()
  }, [failed, nativeWindow])
  return !enabled ? null : nativeWindow ? portal : content
}
