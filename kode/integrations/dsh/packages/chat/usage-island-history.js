/** The same reader supplies the period summary and the optional daily history. */
export async function readIslandUsage(desktopRead, period, start, end, signal) {
  if (desktopRead) return desktopRead(period, start, end)
  const path = `/api/kode/model-usage?scope=devices&period=${period}&timezone_offset_minutes=${-new Date().getTimezoneOffset()}${start == null ? '' : `&since_ms=${start}`}${end == null ? '' : `&until_ms=${end}`}`
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', signal })
  if (response.status === 404) throw new Error('当前 Kode 服务尚未支持 token 统计，请更新后重试。')
  const value = await response.json()
  if (!response.ok) throw new Error(value.error ?? '读取 token 统计失败，请重试。')
  return value
}

function islandDayKey(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

export function islandHistoryStart(end) {
  const first = new Date(end)
  first.setHours(0, 0, 0, 0)
  first.setDate(first.getDate() - 83)
  return first.getTime()
}

export function islandDailyValues(snapshot, start, dimension, selected) {
  const timeline = new Map((snapshot.timeline ?? []).map(bucket => [bucket.date, bucket.rows]))
  const daily = new Map((snapshot.daily ?? []).map(day => [day.date, day]))
  const chosen = selected && new Set(selected)
  const cursor = new Date(start)
  const days = []
  for (let index = 0; index < 84; index++) {
    const date = islandDayKey(cursor)
    const day = daily.get(date), rows = timeline.get(date) ?? []
    let tokens = 0
    if (!chosen && day) tokens = day.total_tokens
    else if (chosen?.size !== 0) {
      const sum = rows.reduce((n, row) => n + row.total_tokens, 0)
      if (day && day.total_tokens !== sum) {
        // Older hosts have daily totals but may lack one or more dimensions.
        const byBackend = Object.entries(day.by_backend ?? {})
        if (dimension !== 'backend' || byBackend.reduce((n, [, count]) => n + count, 0) !== day.total_tokens) return null
        for (const [backend, count] of byBackend) if (chosen.has(backend)) tokens += count
      } else {
        for (const row of rows) if (!chosen || chosen.has(row[dimension] || '未知')) tokens += row.total_tokens
      }
    }
    days.push({ date, tokens })
    cursor.setDate(cursor.getDate() + 1)
  }
  return days
}

function islandDailyCharts(h, days, format) {
  const recent = days.slice(-30)
  const trendMax = Math.max(1, ...recent.map(day => day.tokens))
  const points = recent.map((day, i) => `${(300*i/29).toFixed(1)},${(48-42*day.tokens/trendMax).toFixed(1)}`).join(' ')
  const heatMax = Math.max(1, ...days.map(day => day.tokens))
  const labels = list => h('div', { className: 'kode-token-chart-labels' }, h('span', null, list[0].date), h('span', null, list.at(-1).date))
  return h('div', { className: 'kode-token-history-charts' },
    h('section', { className: 'kode-token-trend' },
      h('h3', null, '30 天趋势 · ', format(recent.reduce((sum, day) => sum + day.tokens, 0)), ' tokens'),
      h('svg', { viewBox: '0 0 300 54', role: 'img', 'aria-label': '最近 30 天每日 token 用量' },
        h('polygon', { points: '0,48 ' + points + ' 300,48' }), h('polyline', { points })),
      labels(recent)),
    h('section', null, h('h3', null, '12 周活跃度'),
      h('div', { className: 'kode-token-days' }, ...days.map(day => {
        const text = day.date + ' · ' + day.tokens.toLocaleString() + ' tokens'
        return h('span', { key: day.date, 'data-level': Math.ceil(day.tokens / heatMax * 4), title: text, role: 'img', 'aria-label': text })
      })), labels(days)))
}

function formatDotBoundLabel(key, period, fallbackChartTime) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(String(key ?? ''))
  if (m) {
    const [, y, mo, d, hh, mm] = m
    if (hh != null) return `${hh}:${mm}`
    return period === 'all' ? `${y}/${Number(mo)}/${Number(d)}` : `${Number(mo)}/${Number(d)}`
  }
  const ym = /^(\d{4})-(\d{2})$/.exec(String(key ?? ''))
  if (ym) return `${ym[1]}/${Number(ym[2])}`
  return fallbackChartTime ? fallbackChartTime(key) : String(key ?? '')
}

function islandPeriodDots(h, timeline, max, exact, chartTime, period) {
  if (!timeline.length) return h('p', { className: 'kode-token-empty' }, '这个时间段暂无 CLI 用量记录。')
  const labels = h('div', { className: 'kode-token-chart-labels' },
    h('span', null, formatDotBoundLabel(timeline[0].key, period, chartTime)),
    h('span', null, formatDotBoundLabel(timeline.at(-1).key, period, chartTime)))
  return h('div', { className: 'kode-token-period-chart' },
    h('div', { className: 'kode-token-period-days', 'data-period': period, role: 'group', 'aria-label': '所选范围历史点阵' },
      ...timeline.map(bucket => {
        if (bucket.future) {
          const summary = `${bucket.key} · 尚未到达`
          return h('span', { key: bucket.key, title: summary, 'data-kode-hud': summary, role: 'img',
            'aria-label': summary, 'data-future': 'true', 'data-level': 'empty' })
        }
        const summary = `${bucket.key} · ${exact(bucket.total)} tokens`
        const layers = (bucket.layers ?? []).filter(layer => layer.value > 0).slice(0, 5)
          .map(layer => `${layer.label}：${exact(layer.value)}`).join('\n')
        const hud = layers ? `${summary}\n${layers}` : summary
        return h('span', { key: bucket.key, title: hud, 'data-kode-hud': hud, role: 'img', 'aria-label': summary,
          'data-level': bucket.total ? Math.max(1, Math.ceil(bucket.total / max * 4)) : 0 })
      })),
    labels)
}

export function IslandHistory({ react, desktopRead, end, dimension, selected, refresh, format, active,
  period = 'today', timeline = null, viewMax = 1, exact = format, chartTime = String, inline = false }) {
  const h = react.createElement
  const rolling = period === 'today' && !inline
  const [expanded, setExpanded] = react.useState(!rolling)
  const [result, setResult] = react.useState(null)
  const [retry, setRetry] = react.useState(0)
  const start = islandHistoryStart(end ?? Date.now())
  // Refresh rolling history every five minutes while visible. A fixed historic
  // end needs a new scan only when the user changes it or explicitly refreshes.
  const sampling = rolling && end == null ? Math.floor(Date.now() / 300000) : 0
  react.useEffect(() => {
    if (!rolling || !active || !expanded) return
    const controller = new AbortController()
    readIslandUsage(desktopRead, 'month', Math.max(0, start), end, controller.signal).then(snapshot => {
      if (!controller.signal.aborted) setResult({ start, end, snapshot })
    }, error => {
      if (!controller.signal.aborted) setResult({ start, end, error: String(error.message ?? error) })
    })
    return () => controller.abort()
  }, [rolling, active, expanded, start, end, desktopRead, refresh, retry, sampling])
  const current = rolling && result?.start === start && result.end === end ? result : null
  const days = react.useMemo(() => rolling && expanded && current?.snapshot
    ? islandDailyValues(current.snapshot, start, dimension, selected) : null,
  [rolling, expanded, current, start, dimension, selected])
  if (inline) {
    return h('div', { className: 'kode-token-period-inline', 'data-period': period },
      islandPeriodDots(h, timeline ?? [], viewMax, exact, chartTime, period))
  }
  const periodContent = expanded && islandPeriodDots(h, timeline ?? [], viewMax, exact, chartTime, period)
  return h('details', { className: 'kode-token-disclosure' + (rolling ? '' : ' kode-token-period-history'), 'data-period': period,
    open: expanded, onToggle: e => setExpanded(e.currentTarget.open) },
    h('summary', null, '历史趋势', !rolling && h('small', null, `${timeline?.length ?? 0} 个${period === 'month' ? '日' : '月'}点`)),
    rolling ? expanded && (
      current?.error ? h('p', { className: 'kode-token-error', role: 'alert' }, current.error, ' ', h('button', { type: 'button', onClick: () => setRetry(value => value + 1) }, '重试'))
        : !current ? h('p', { role: 'status' }, '正在读取历史用量…')
          : h(react.Fragment, null, ...(current.snapshot.warnings ?? []).map((warning, i) => h('p', { key: i, className: 'kode-token-error' }, warning)),
            days ? islandDailyCharts(h, days, format) : h('p', { role: 'status' }, '部分设备缺少所选维度的历史明细。')))
      : periodContent)
}

export function islandDetailGroups(raw, dimension, selected) {
  const chosen = selected && new Set(selected)
  const rows = raw.filter(row => !chosen || chosen.has(row[dimension] || '未知')).sort((a, b) => b.total_tokens - a.total_tokens)
  const groups = new Map()
  let total = 0
  for (const row of rows) {
    const backend = row.backend || '未知'
    if (!groups.has(backend)) groups.set(backend, { backend, models: new Set(), requests: 0, tokens: 0, rows: [] })
    const group = groups.get(backend)
    group.models.add(row.model)
    group.requests += row.requests ?? 0
    group.tokens += row.total_tokens
    group.rows.push(row)
    total += row.total_tokens
  }
  return { rows, groups: [...groups.values()].sort((a, b) => b.tokens - a.tokens || a.backend.localeCompare(b.backend)), total }
}

export function IslandRawDetails({ react, snapshot, selected, dimension, backendNames, format }) {
  const h = react.createElement
  const [expanded, setExpanded] = react.useState(false), [grouped, setGrouped] = react.useState(true)
  const data = react.useMemo(() => expanded ? islandDetailGroups(snapshot.rows, dimension, selected) : null, [expanded, snapshot.rows, dimension, selected])
  const sources = new Map((snapshot.devices ?? []).map(device => [device.id, device.name]))
  const percent = (n, total) => (total ? Math.round(100*n/total) : 0) + '%'
  const renderRow = (row, total) => h('tr', { key: JSON.stringify([row.backend, row.model, row.source]) },
    h('th', { scope: 'row', title: row.model }, row.model || '未知模型', h('small', null, backendNames[row.backend] ?? row.backend, ' · ', sources.get(row.source) ?? (row.source === 'local' ? '此计算机' : row.source || '未知设备'))),
    ...['input_tokens', 'output_tokens', 'cached_tokens', 'requests', 'total_tokens'].map(field =>
      h('td', { key: field, title: row[field]?.toLocaleString() }, field === 'requests' ? (row[field] ?? 0).toLocaleString() : format(row[field]))),
    h('td', null, percent(row.total_tokens, total)))
  const table = data?.rows.length > 0 && h('div', { className: 'kode-token-table-scroll' },
    h('table', null, h('thead', null, h('tr', null, ...['模型 / 设备', '输入', '输出', '缓存', '请求', 'Token 总计', grouped ? '组内占比' : '占比'].map(label => h('th', { key: label, scope: 'col' }, label)))),
      ...(grouped ? data.groups.map(group => h('tbody', { key: group.backend },
        h('tr', { className: 'kode-token-detail-group' }, h('th', { scope: 'rowgroup', colSpan: 7 }, backendNames[group.backend] ?? group.backend,
          ` · ${group.models.size} 个模型 · ${group.requests.toLocaleString()} 次请求 · ${format(group.tokens)} tokens · ${percent(group.tokens, data.total)}`)),
        ...group.rows.map(row => renderRow(row, group.tokens))))
        : [h('tbody', { key: 'flat' }, ...data.rows.map(row => renderRow(row, data.total)))])))
  return h('details', { className: 'kode-token-disclosure', onToggle: e => setExpanded(e.currentTarget.open) },
    h('summary', null, '用量明细'), expanded && h(react.Fragment, null,
      h('button', { type: 'button', className: 'kode-token-group-mode', 'aria-pressed': grouped, onClick: () => setGrouped(value => !value) }, '按 Agent 分组'),
      table || h('p', { className: 'kode-token-empty' }, '当前筛选没有用量记录。'),
      Number.isFinite(snapshot.scanned_files) && h('small', null, '已扫描 ', snapshot.scanned_files.toLocaleString(), ' 个历史文件')))
}
