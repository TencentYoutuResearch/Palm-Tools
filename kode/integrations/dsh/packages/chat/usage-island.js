import { IslandHistory, IslandRawDetails, readIslandUsage } from './usage-island-history.js'
/** Shared by the DSH overlay and the Tauri monitor. */
const defaultIslandAppearance = { tokenIsland: true, tokenPeriod: 'today' }
const desktopIdleActivity = { state: 'idle', label: 'Kode 用量' }
const idleIslandActivity = { state: 'idle', label: '全局：所有会话空闲' }

// The native window has square corners; CSS owns only the two bottom corners.
// Paint through the camera clearance, so the real cutout and wings form one bar.
export const nativeIslandStyle = `
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;width:100%;height:100%;min-height:100%;overflow:hidden;background:transparent;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
.kode-token-rail{width:100%;height:var(--kode-menu-height,28px);min-height:var(--kode-menu-height,28px)}
.kode-token-notch,.kode-token-notch:hover{width:240px;height:min(var(--kode-menu-height,28px),100dvh);border-radius:0 0 8px 8px;background:#000;box-shadow:none}
.kode-token-panel{max-height:calc(100dvh - 4px);box-shadow:none}
button,input{font:inherit}
html[data-kode-menu-camera=true] .kode-token-notch,html[data-kode-menu-camera=true] .kode-token-notch:hover{display:grid;grid-template-columns:24px var(--kode-camera-gap,200px) 96px;position:absolute;left:calc(var(--kode-camera-center,124px) - var(--kode-camera-gap,200px)/2 - 24px);width:calc(120px + var(--kode-camera-gap,200px));gap:0;padding:0;background:#000}
html[data-kode-menu-camera=true] .kode-island-name,html[data-kode-menu-camera=true] .kode-island-period-label{display:none}
html[data-kode-menu-camera=true] .kode-token-notch::before{content:"";grid-column:2;grid-row:1}
html[data-kode-menu-camera=true] .kode-island-host{grid-column:1;grid-row:1;justify-content:flex-end;height:100%;padding:0 8px}
html[data-kode-menu-camera=true] .kode-island-usage{grid-column:3;grid-row:1;align-items:center;justify-content:flex-start;height:100%;margin:0;padding:0 22px 0 8px}
html[data-kode-menu-camera=true] .kode-token-notch>svg{position:absolute;right:8px;top:calc(50% - 6px)}
`

function usageNumber(value) {
  if (!Number.isFinite(value)) return '—'
  return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
}
const usagePalette = ['#88e5b2', '#78b8ff', '#e6a58b', '#bdabff', '#f1cd78', '#ef96bd', '#63d5d1', '#d5b899']
const usageDimensions = { backend: 'Agent', model: '模型', source: '设备' }
function quotaResetLabel(at, now = Date.now()) {
  if (!Number.isFinite(at)) return ''
  if (at <= now) return '重置中'
  const m = Math.floor((at-now)/60000)
  return m < 1 ? '<1m' : m >= 1440 ? Math.floor(m/1440)+'d '+Math.floor(m%1440/60)+'h' : m >= 60 ? Math.floor(m/60)+'h '+m%60+'m' : m+'m'
}
const usageBackendNames = {codex:'Codex',tcodex:'TCodex',claude:'Claude',tclaude:'TClaude','claude-internal':'Claude Int',codebuddy:'CodeBuddy',antigravity:'Antigravity',agy:'Antigravity',cursor:'Cursor',dsh:'DSH',opencode:'OpenCode',gemini:'Gemini',kimi:'Kimi',pi:'Pi',amp:'Amp',copilot:'Copilot',grok:'Grok',kiro:'Kiro',droid:'Droid'}
function usageGroupRows(rows, dimension) {
  const groups = new Map()
  for (const row of rows) {
    const key = row[dimension] || '未知'
    let group = groups.get(key)
    if (!group) { group = { key, input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0 }; groups.set(key, group) }
    for (const field of ['input_tokens', 'output_tokens', 'cached_tokens', 'total_tokens', 'requests']) group[field] += row[field] ?? 0
  }
  return [...groups.values()].sort((a, b) => b.total_tokens - a.total_tokens || a.key.localeCompare(b.key))
}
function usageView(snapshot, period, dimension, selected, now = new Date(), startAt = null) {
  const names = new Map(dimension === 'source' ? (snapshot?.devices ?? []).map(device => [device.id, device.name]) : [])
  const groups = usageGroupRows(snapshot?.rows ?? [], dimension).map((row, index) => ({ ...row, label: names.get(row.key) ?? (dimension === "backend" ? usageBackendNames[row.key] : null) ?? row.key, color: usagePalette[index % usagePalette.length] }))
  const chosen = new Set(selected ?? groups.map(row => row.key)), rows = groups.filter(row => chosen.has(row.key))
  const totals = { input_tokens: 0, output_tokens: 0, cached_tokens: 0, total_tokens: 0, requests: 0 }
  for (const row of rows) for (const field of Object.keys(totals)) totals[field] += row[field]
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
function usagePeriod(period, since, now = Date.now()) {
  if (period !== 'custom') return period
  const duration = now - since
  return duration <= 2 * 86400000 ? 'today' : duration <= 120 * 86400000 ? 'month' : 'all'
}
function usageAreaPaths(view) {
  const { timeline, rows, max } = view
  if (!timeline.length) return []
  const base = timeline.map(() => 0)
  return rows.map(row => {
    const lower = [...base]
    timeline.forEach((bucket, index) => { base[index] += bucket.layers.find(layer => layer.key === row.key)?.value ?? 0 })
    const points = values => values.length === 1 ? [[0, 100 - values[0] / max * 88], [560, 100 - values[0] / max * 88]] : values.map((value, index) => [index * 560 / (values.length - 1), 100 - value / max * 88])
    const upper = points(base), bottom = points(lower).reverse()
    const line = upper.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')
    const area = line + bottom.map(([x, y]) => ` L${x.toFixed(2)} ${y.toFixed(2)}`).join('') + ' Z'
    return { key: row.key, label: row.label, color: row.color, line, area }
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
function renderQuota(h, snapshot, selectBackend) {
  if (!snapshot?.backends?.length && !snapshot?.warnings?.length) return null
  return h('section', { className: 'kode-quota', 'aria-label': '订阅额度' },
    h('h3', null, '订阅额度'),
    ...(snapshot.warnings ?? []).map(warning => h('p', { key: warning, className: 'kode-token-error' }, warning)),
    ...snapshot.backends.map(account => {
      const { backend, source, plan, credits, windows, status, method } = account
      const creditUsage = credits?.used != null && credits?.limit != null ? `积分 ${credits.used} / ${credits.limit}` : ''
      const balance = credits?.unlimited ? '不限额' : credits?.balance != null ? '余额 ' + credits.balance : ''
      const meta = [plan, balance, creditUsage, source && source !== 'local' ? account.device_name ?? source : '', method === 'rollout_cache' ? '缓存' : '', status === 'ok' ? '' : status].filter(Boolean).join(' · ')
      return h('div', { className: 'kode-quota-account', key: JSON.stringify([source, backend]) },
        h('button', { type: 'button', onClick: () => selectBackend(backend), title: '查看该 Agent 用量' }, usageBackendNames[backend] ?? backend),
        h('small', null, meta),
        ...windows.map(w => {
          const remaining = Math.max(0, Math.min(100, w.remaining_percent))
          const reset = w.used_percent > 0 || w.resets_at_ms > Date.now() ? quotaResetLabel(w.resets_at_ms) : ''
          const counts = w.used != null && w.limit != null ? ` · ${w.used} / ${w.limit}` : ''
          return h('div', { className: 'kode-quota-window', key: w.id },
            h('span', null, [w.group, w.label].filter(Boolean).join(' · ') + counts),
            h('meter', { min: 0, max: 100, value: remaining, 'aria-label': w.label + '剩余额度', 'data-level': w.used_percent >= 85 ? 'critical' : w.used_percent >= 65 ? 'warning' : 'normal' }),
            h('b', null, Math.round(remaining) + '% 剩余'),
            h('small', null, reset === '重置中' ? reset : reset && reset + ' 重置'))
        }),
        account.message && h('small', { className: 'kode-quota-note' }, account.message))
    }))
}

export function renderUsageIsland(react, react_dom, icons, { activity, appearance, desktop } = {}) {
  const h = react.createElement, { IconChevronDownOutlineRegular, IconCloseOutlineRegular } = icons
  const preferences = react.useSyncExternalStore(appearance?.subscribe ?? (() => () => {}), appearance?.getSnapshot ?? (() => defaultIslandAppearance))
  const enabled = preferences.tokenIsland, tokenPeriod = preferences.tokenPeriod ?? 'today'
  const followRange = tokenPeriod === 'follow'
  const status = react.useSyncExternalStore(activity?.subscribe ?? (() => () => {}), activity?.getSnapshot ?? (() => desktop ? desktopIdleActivity : idleIslandActivity))
  const [webOpen, setWebOpen] = react.useState(false), [webPresent, setPresent] = react.useState(false)
  const open = desktop?.open ?? webOpen, present = desktop?.present ?? webPresent
  const setOpen = desktop?.setOpen ?? setWebOpen
  const [period, setPeriod] = react.useState(followRange ? 'today' : tokenPeriod)
  const [dimension, setDimension] = react.useState('backend'), [selected, setSelected] = react.useState(null)
  const [result, setResult] = react.useState(null), [error, setError] = react.useState(''), [loading, setLoading] = react.useState(false), [refresh, setRefresh] = react.useState(0)
  const [quota, setQuota] = react.useState(null)
  const lastQuotaRefresh = react.useRef(0)
  const pressure = Math.max(0, ...(quota?.backends ?? []).flatMap(account => account.windows.map(w => w.used_percent)))
  react.useEffect(() => {
    if (!enabled || (!open && !desktop)) return
    const controller = new AbortController()
    let pending = false
    const load = async (force = false) => {
      if (pending) return
      pending = true
      try {
        const data = desktop
          ? await desktop.readQuota(force)
          : await fetch('/api/kode/model-quota?scope=devices&force=' + (force ? '1' : '0'), { credentials: 'same-origin', signal: controller.signal }).then(r => { if (!r.ok) throw new Error('Quota unavailable'); return r.json() })
        if (!controller.signal.aborted) setQuota(data)
      } catch {
        if (!controller.signal.aborted) setQuota(previous => ({
          ...previous, backends: previous?.backends ?? [], warnings: ['暂时无法更新订阅额度。'],
        }))
      }
      finally { pending = false }
    }
    void load(refresh !== lastQuotaRefresh.current)
    lastQuotaRefresh.current = refresh
    const timer = setInterval(load, 60000)
    return () => { controller.abort(); clearInterval(timer) }
  }, [enabled, open, refresh])
  const root = react.useRef(null), trigger = react.useRef(null), panelId = react.useId()
  const [rangeInputs, setRangeInputs] = react.useState({ start: null, end: null }), [range, setRange] = react.useState(null)
  const [nativeWindow, setNativeWindow] = react.useState(null)
  react.useEffect(() => { if (followRange) return; setPeriod(tokenPeriod); setRange(null); setRangeInputs({ start: null, end: null }); setSelected(null) }, [tokenPeriod])
  react.useEffect(() => {
    if (!enabled) { setNativeWindow(null); setOpen(false); setPresent(false); return }
    if (desktop || !globalThis.kodeDesktop?.island) return
    const popup = window.open('about:blank', 'kode-token-island', 'popup,width=240,height=28')
    if (!popup) return
    try {
      popup.document.title = 'Kode 用量'
      setNativeWindow(popup)
    } catch { popup.close(); return }
    return () => popup.close()
  }, [enabled])
  react.useEffect(() => {
    if (enabled && nativeWindow) globalThis.kodeDesktop?.resizeIsland({ width: open ? 640 : 240, height: open ? Math.min(820, nativeWindow.screen.availHeight - 32) : 28 })
  }, [enabled, nativeWindow, open])
  const bucketPeriod = usagePeriod(period, range?.since, range?.until)
  const tokenPeriodLabel = { today: '今日', month: '本月', all: '全部', custom: '所选范围' }[followRange ? period : tokenPeriod]
  const meter = result?.tokenPeriod === tokenPeriod && (!followRange || (result.period === period && result.range === range)) ? result.meter : null
  react.useEffect(() => {
    if (desktop) return
    if (open) { setPresent(true); return }
    const timer = setTimeout(() => setPresent(false), 280)
    return () => clearTimeout(timer)
  }, [open])
  react.useEffect(() => {
    if (!enabled) return
    let alive = true, pending = false
    const controller = new AbortController()
    const visible = () => Boolean(desktop) || !document.hidden || Boolean(nativeWindow && !nativeWindow.closed && !nativeWindow.document.hidden)
    const load = async () => {
      if (pending || !visible()) return
      pending = true; setLoading(true); setError('')
      try {
        const read = (period, start, end) => readIslandUsage(desktop?.readUsage, period, start, end, controller.signal)
        const meterRequest = followRange ? read(bucketPeriod, range?.since, range?.until) : read(tokenPeriod)
        const snapshotRequest = open && !followRange && (period !== tokenPeriod || range) ? read(bucketPeriod, range?.since, range?.until) : meterRequest
        const [meterResult, snapshotResult] = await Promise.allSettled([meterRequest, snapshotRequest])
        if (alive) setResult(prior => ({
          meter: meterResult.status === 'fulfilled' ? meterResult.value : prior?.tokenPeriod === tokenPeriod && !followRange ? prior.meter : null,
          tokenPeriod,
          snapshot: snapshotResult.status === 'fulfilled' ? snapshotResult.value : null,
          range: open || followRange ? range : null,
          period: open || followRange ? period : tokenPeriod,
        }))
        if (snapshotResult.status === 'rejected') throw snapshotResult.reason
      } catch (error) { if (alive && !controller.signal.aborted) setError(error.message) }
      finally { pending = false; if (alive) setLoading(false) }
    }
    void load()
    const timer = setInterval(load, desktop && !open ? 60000 : 30000), wake = () => { void load() }
    document.addEventListener('visibilitychange', wake)
    nativeWindow?.document.addEventListener('visibilitychange', wake)
    nativeWindow?.addEventListener('focus', wake)
    return () => {
      alive = false; controller.abort(); clearInterval(timer)
      document.removeEventListener('visibilitychange', wake)
      nativeWindow?.document.removeEventListener('visibilitychange', wake)
      nativeWindow?.removeEventListener('focus', wake)
    }
  }, [enabled, tokenPeriod, period, bucketPeriod, range, open, refresh, nativeWindow])
  react.useEffect(() => {
    if (!open || desktop) return
    const dismiss = event => { if (!root.current?.contains(event.target)) setOpen(false) }
    document.addEventListener('pointerdown', dismiss)
    return () => document.removeEventListener('pointerdown', dismiss)
  }, [open])
  const snapshot = result?.period === period && result?.range === range ? result.snapshot : null
  const rangeEnd = range?.until ?? snapshot?.until_ms ?? Date.now()
  const rangeStart = range?.since ?? usageDefaultStart(snapshot, bucketPeriod, rangeEnd)
  const view = usageView(snapshot, bucketPeriod, dimension, selected, new Date(rangeEnd), rangeStart), { totals, rows, timeline } = view
  const dimensionLabel = usageDimensions[dimension]
  const unit = bucketPeriod === 'today' ? '小时' : bucketPeriod === 'month' ? '天' : '月'
  const formatTime = value => new Date(value).toLocaleString([], { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
  const startLabel = formatTime(rangeStart), endLabel = formatTime(rangeEnd)
  const rangeLabel = `${startLabel} — ${endLabel} · 按${unit}`
  const startInput = rangeInputs.start ?? usageDateTime(rangeStart), endInput = rangeInputs.end ?? usageDateTime(rangeEnd)
  const startValue = new Date(startInput).getTime(), endValue = new Date(endInput).getTime()
  const rangeValid = Number.isFinite(startValue) && Number.isFinite(endValue) && startValue >= 0 && startValue <= endValue && endValue <= Date.now()
  const changeRange = (edge, value) => {
    const next = { start: startInput, end: endInput, [edge]: value }
    setRangeInputs(next)
    const since = new Date(next.start).getTime(), until = new Date(next.end).getTime()
    if (Number.isFinite(since) && Number.isFinite(until) && since >= 0 && since <= until && until <= Date.now()) {
      setRange({ since, until }); setPeriod('custom')
    }
  }
  const toggle = key => setSelected(prior => {
    const next = new Set(prior ?? view.groups.map(row => row.key))
    if (next.has(key)) next.delete(key); else next.add(key)
    return [...next]
  })
  const exact = value => Number.isFinite(value) ? value.toLocaleString() : '—'
  const content = h('div', { className: 'kode-token-rail', ref: root, onKeyDown: event => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus() }
  } },
    h('button', { type: 'button', ref: trigger, className: 'kode-token-notch', 'aria-expanded': open, 'aria-controls': panelId, onClick: () => setOpen(desktop ? true : !open), title: `本机和 SSH 设备的${tokenPeriodLabel} CLI 用量${meter?.warnings?.length ? '（部分统计不可用）' : ''}`, 'aria-label': `${status.label}；${tokenPeriodLabel} tokens：${usageNumber(meter?.totals?.total_tokens)}` },
      h('span', { className: 'kode-island-host' }, h('i', { 'data-state': status.state, role: 'img', 'aria-label': status.label, title: status.label }), h('span', { className: 'kode-island-name' }, 'Kode')), h('span', { className: 'kode-island-usage' }, h('strong', null, usageNumber(meter?.totals?.total_tokens)), h('span', { className: 'kode-island-period-label' }, `${tokenPeriodLabel} tokens`)),
      pressure >= 80 && h('i', { className: 'kode-quota-alert', 'data-critical': pressure >= 95, title: '最高订阅额度已用 ' + Math.round(pressure) + '%' }),
      h(IconChevronDownOutlineRegular, { size: 12, style: { transform: open ? 'rotate(180deg)' : undefined } })),
    present && h('section', { id: panelId, ref: desktop?.panelRef, onAnimationEnd: desktop?.onPanelAnimationEnd, className: 'kode-token-panel', 'data-open': open, inert: !open ? '' : undefined, 'aria-hidden': !open || undefined, 'aria-label': 'Token 用量', 'aria-busy': loading },
      h('header', null, h('div', null, h('strong', null, 'Token 用量'), h('p', null, '本机和 SSH 设备')),
        h('button', { type: 'button', className: 'kode-token-close', 'aria-label': '收起 token 统计', onClick: () => { setOpen(false); trigger.current?.focus() } }, h(IconCloseOutlineRegular, { size: 16 }))),
      h('button', { className: 'kode-token-refresh', type: 'button', disabled: loading, onClick: () => setRefresh(value => value + 1) }, '刷新'),
      h('div', { className: 'kode-token-periods', role: 'group', 'aria-label': '统计范围' }, ...[['today', '今天'], ['month', '本月'], ['all', '全部']].map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': period === id, onClick: () => { setPeriod(id); setRange(null); setRangeInputs({ start: null, end: null }); setSelected(null) } }, label))),
      h('div', { className: 'kode-token-start', role: 'group', 'aria-label': '统计时间范围' },
        ...[['start', '开始时间', startInput], ['end', '结束时间', endInput]].map(([edge, label, value]) => h('label', { key: edge }, label,
          h('input', { type: 'datetime-local', step: 1, value, onChange: event => changeRange(edge, event.target.value), 'aria-label': label, 'aria-invalid': !rangeValid || undefined }))),
        !rangeValid && h('span', { role: 'alert', className: 'kode-token-error' }, '开始时间不能晚于结束时间，结束时间不能晚于当前时间。')),
      (!snapshot || error) && renderQuota(h, quota, backend => { setDimension('backend'); setSelected([backend]) }),
      error ? h('p', { role: 'alert', className: 'kode-token-error' }, error, ' ', h('button', { type: 'button', onClick: () => setRefresh(value => value + 1) }, '重试')) : !snapshot ? h('p', { role: 'status' }, '正在读取 CLI 历史…') : h(react.Fragment, null,
        h('dl', { className: 'kode-token-totals' }, ...[['总计', 'total_tokens'], ['输入', 'input_tokens'], ['输出', 'output_tokens'], ['缓存', 'cached_tokens']].map(([label, key]) => h('div', { key }, h('dt', null, key === 'total_tokens' ? label + ' · ' + exact(totals.requests) + ' 次请求' : label), h('dd', { title: exact(totals?.[key]) }, usageNumber(totals?.[key]))))),
        ...(snapshot.warnings ?? []).map((warning, i) => h('p', { key: i, className: 'kode-token-error' }, warning)),
        renderQuota(h, quota, backend => { setDimension('backend'); setSelected([backend]) }),
        h('div', { className: 'kode-token-dimensions', role: 'group', 'aria-label': '统计维度' }, ...Object.entries(usageDimensions).map(([id, label]) => h('button', { key: id, type: 'button', 'aria-pressed': dimension === id, onClick: () => { setDimension(id); setSelected(null) } }, label)), h('button', { type: 'button', className: 'kode-token-select-all', onClick: () => setSelected(null) }, '全选')),
        view.groups.length > 0 && h('div', { className: 'kode-token-filters', role: 'group', 'aria-label': `选择${dimensionLabel}，支持多选` }, ...view.groups.map(group => h('button', { key: group.key, type: 'button', 'aria-pressed': selected === null || selected.includes(group.key), onClick: () => toggle(group.key), title: `${group.label} · ${exact(group.total_tokens)} tokens` }, h('i', { style: { background: group.color }, 'aria-hidden': true }), h('span', null, group.label), h('strong', null, usageNumber(group.total_tokens))))),
        snapshot.timeline ? h('div', { className: 'kode-token-visuals' },
          h('section', { className: 'kode-token-stack' }, h('h3', null, rangeLabel), h('div', { className: 'kode-token-scale' }, h('span', null, usageNumber(view.max)), h('span', null, 'tokens')),
            h('svg', { viewBox: '0 0 560 112', role: 'img', 'aria-label': `${rangeLabel}，按${dimensionLabel}堆积面积折线用量` },
              ...[12, 56, 100].map(y => h('path', { key: y, d: `M0 ${y}H560`, className: 'kode-token-axis' })),
              ...usageAreaPaths(view).flatMap(layer => [
                h('path', { key: `${layer.key}:area`, d: layer.area, fill: layer.color, fillOpacity: .42 }, h('title', null, layer.label)),
                h('path', { key: `${layer.key}:line`, d: layer.line, fill: 'none', stroke: layer.color, strokeWidth: 1.8, vectorEffect: 'non-scaling-stroke' }),
              ]),
              ...timeline.map((bucket, index) => h('rect', { key: bucket.key, x: Math.max(0, (index - .5) * 560 / Math.max(1, timeline.length - 1)), y: 0, width: timeline.length === 1 ? 560 : (index === 0 || index === timeline.length - 1 ? 280 : 560) / (timeline.length - 1), height: 112, tabIndex: 0, 'aria-label': `${bucket.key}，${exact(bucket.total)} tokens`, fill: 'transparent' }, h('title', null, `${bucket.key} · 合计 ${exact(bucket.total)} tokens\n${bucket.layers.map(layer => `${layer.label} ${exact(layer.value)}`).join('\n')}`)))),
            h('div', { className: 'kode-token-chart-labels' }, h('span', null, startLabel), h('span', null, endLabel))),
          h('section', { className: 'kode-token-heat' }, h('h3', null, `所选范围每${unit}活跃度`), h('div', { className: 'kode-token-activity', 'data-period': period }, ...timeline.map(bucket => h('span', { key: bucket.key, title: `${bucket.key} · ${exact(bucket.total)} tokens`, 'aria-label': `${bucket.key}: ${exact(bucket.total)} tokens`, 'data-level': bucket.total ? Math.max(1, Math.ceil(bucket.total / view.max * 4)) : 0 }, bucketPeriod === 'today' ? bucket.key.slice(11, 13) : bucketPeriod === 'month' ? bucket.key.slice(5) : bucket.key.slice(2)))))) : h('p', { className: 'kode-token-error', role: 'status' }, '此主机需更新 Kode 服务后才能显示分维度堆积统计。'),
        h(IslandHistory, { react, desktopRead: desktop?.readUsage, end: range?.until ?? null, dimension, selected, refresh, format: usageNumber, active: open }),
        h(IslandRawDetails, { react, snapshot, dimension, selected, backendNames: usageBackendNames, format: usageNumber }),
        rows.length === 0 ? h('p', { className: 'kode-token-empty' }, selected?.length === 0 ? `请选择要统计的${dimensionLabel}。` : '这个时间段暂无 CLI 用量记录。') : h('div', { className: 'kode-token-table-scroll' }, h('table', null,
          h('thead', null, h('tr', null, ...[dimensionLabel, '输入', '输出', '缓存', '请求', 'Token 总计'].map(label => h('th', { key: label, scope: 'col' }, label)))),
          h('tbody', null, ...rows.map(row => h('tr', { key: row.key }, h('th', { scope: 'row' }, h('span', null, row.label), h('small', null, totals.total_tokens ? Math.round(row.total_tokens / totals.total_tokens * 100) + '%' : '0%')), ...['input_tokens', 'output_tokens', 'cached_tokens', 'requests', 'total_tokens'].map(key => h('td', { key, title: exact(row[key]) }, usageNumber(row[key]))))))))),
      h('footer', null, '每 30 秒更新 · CLI 历史统计，不等同于当前对话上下文占用')))
  return !enabled ? null : nativeWindow ? react_dom.createPortal(h(react.Fragment, null, h('style', { 'data-kode-native-island': '' }, (document.querySelector('[data-kode-workbench]')?.textContent ?? '') + nativeIslandStyle), content), nativeWindow.document.body) : content
}
