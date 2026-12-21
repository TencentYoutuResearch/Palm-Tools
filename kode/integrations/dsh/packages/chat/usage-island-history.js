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
      islandPeriodDots(h, days.map(day => ({ key: day.date, total: day.tokens, future: false })), heatMax, n => n.toLocaleString(), String, 'quarter')))
}

const HEATMAP_WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function parseHeatmapDay(key) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ''))
  return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null
}

function buildHeatmapCalendar(timeline) {
  const firstDate = parseHeatmapDay(timeline[0]?.key)
  const lastDate = parseHeatmapDay(timeline.at(-1)?.key)
  if (!firstDate || !lastDate) return null
  const byKey = new Map(timeline.map(bucket => [bucket.key, bucket]))
  const gridStart = new Date(firstDate.getFullYear(), firstDate.getMonth(), firstDate.getDate() - firstDate.getDay())
  const gridEnd = new Date(lastDate.getFullYear(), lastDate.getMonth(), lastDate.getDate() + (6 - lastDate.getDay()))
  const weeks = []
  const cursor = new Date(gridStart)
  while (cursor <= gridEnd) {
    const week = []
    for (let dow = 0; dow < 7; dow++) {
      const key = islandDayKey(cursor)
      const bucket = byKey.get(key)
      week.push(bucket
        ? { ...bucket, key, outside: false, dow, month: cursor.getMonth() + 1, dayOfMonth: cursor.getDate() }
        : { key, outside: true, dow, month: cursor.getMonth() + 1, dayOfMonth: cursor.getDate() })
      cursor.setDate(cursor.getDate() + 1)
    }
    weeks.push(week)
  }

  const rawMonths = []
  let prevMonth = null
  for (let col = 0; col < weeks.length; col++) {
    const week = weeks[col]
    const firstOfMonth = week.find(cell => !cell.outside && cell.dayOfMonth === 1)
    const firstActive = week.find(cell => !cell.outside)
    const candidate = firstOfMonth ? firstOfMonth.month : (col === 0 && firstActive ? firstActive.month : null)
    if (candidate != null && candidate !== prevMonth) {
      rawMonths.push({ col, month: candidate, label: `${candidate}月` })
      prevMonth = candidate
    } else if (firstActive) {
      prevMonth = firstActive.month
    }
  }

  // Prevent leading partial-month label overlap when a new month starts within the first 2 columns of a wide matrix
  const filtered = weeks.length > 8 && rawMonths.length > 1 && rawMonths[0].col === 0 && rawMonths[1].col < 3
    ? rawMonths.slice(1)
    : rawMonths
  const monthMarkers = filtered.map((marker, idx) => {
    const nextCol = idx + 1 < filtered.length ? filtered[idx + 1].col : weeks.length
    return { ...marker, span: Math.max(1, nextCol - marker.col) }
  })
  return { weeks, monthMarkers }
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

function computeHeatmapLevelFn(timeline, max) {
  const positives = timeline
    .filter(bucket => !bucket?.future && (bucket?.total ?? 0) > 0)
    .map(bucket => bucket.total)
    .sort((a, b) => a - b)
  if (positives.length >= 8) {
    const q1 = positives[Math.floor((positives.length - 1) * 0.25)]
    const q2 = positives[Math.floor((positives.length - 1) * 0.50)]
    const q3 = positives[Math.floor((positives.length - 1) * 0.75)]
    if (q3 > q1) {
      return value => {
        if (!value || value <= 0) return 0
        if (value <= q1) return 1
        if (value <= q2) return 2
        if (value <= q3) return 3
        return 4
      }
    }
  }
  const denom = Math.max(1, max)
  return value => (value && value > 0 ? Math.max(1, Math.min(4, Math.ceil(value / denom * 4))) : 0)
}

function islandPeriodDots(h, timeline, max, exact, chartTime, period) {
  if (!timeline.length) return h('p', { className: 'kode-token-empty' }, '这个时间段暂无 CLI 用量记录。')
  const isDaily = timeline.every(bucket => /^\d{4}-\d{2}-\d{2}$/.test(String(bucket?.key ?? '')))
  const useYearHeatmap = isDaily && (period === 'all' || period === 'quarter' || timeline.length > 90)
  const calendar = useYearHeatmap ? buildHeatmapCalendar(timeline) : null
  const levelOf = computeHeatmapLevelFn(timeline, max)
  const hasFuture = timeline.some(bucket => bucket.future)
  const startText = formatDotBoundLabel(timeline[0].key, period, chartTime)
  const endText = formatDotBoundLabel(timeline.at(-1).key, period, chartTime)

  if (!calendar) {
    if (!isDaily) {
      const labels = h('div', { className: 'kode-token-chart-labels' },
        h('span', null, startText),
        h('span', null, endText))
      return h('div', { className: 'kode-token-period-chart' },
        h('div', { className: 'kode-token-period-days', 'data-period': period, role: 'group', 'aria-label': '所选范围历史点阵' },
          ...timeline.map(bucket => {
            const summary = `${bucket.key} · ${exact(bucket.total)} tokens`
            return h('span', { key: bucket.key, title: summary, 'data-kode-hud': summary, role: 'img', 'aria-label': summary,
              'data-level': levelOf(bucket.total) })
          })),
        labels)
    }

    const singleMonthRow = timeline.length >= 28 && timeline.length <= 31
    return h('div', {
      className: 'kode-token-period-chart kode-month-dots',
      'data-period': period,
      'data-single-row': singleMonthRow ? 'true' : undefined,
    },
      h('div', {
        className: 'kode-token-period-days',
        'data-period': period,
        role: 'group',
        'aria-label': '所选范围历史点阵',
        style: singleMonthRow ? { '--month-days': String(timeline.length) } : undefined,
      },
        ...timeline.map(bucket => {
          if (bucket.future) {
            const summary = `${bucket.key} · 尚未到达`
            return h('span', {
              key: bucket.key,
              className: 'kode-heatmap-cell',
              title: summary,
              'data-kode-hud': summary,
              role: 'img',
              'aria-label': summary,
              'data-future': 'true',
              'data-level': 'empty',
            })
          }
          const summary = `${bucket.key} · ${exact(bucket.total)} tokens`
          const layers = (bucket.layers ?? []).filter(layer => layer.value > 0).slice(0, 5)
            .map(layer => `${layer.label}：${exact(layer.value)}`).join('\n')
          const hud = layers ? `${summary}\n${layers}` : summary
          return h('span', {
            key: bucket.key,
            className: 'kode-heatmap-cell',
            title: hud,
            'data-kode-hud': hud,
            role: 'img',
            'aria-label': summary,
            'data-level': levelOf(bucket.total),
          })
        })),
      h('div', { className: 'kode-heatmap-footer' },
        h('div', { className: 'kode-token-chart-labels' },
          h('span', null, startText),
          h('span', null, endText)),
        h('div', { className: 'kode-heatmap-legend', 'aria-hidden': true },
          hasFuture && h('span', { className: 'kode-heatmap-legend-future' },
            h('i', { 'data-future': 'true', 'data-level': 'empty' }),
            '未到'),
          h('span', null, '少'),
          ...[0, 1, 2, 3, 4].map(lvl => h('i', { key: lvl, 'data-level': String(lvl) })),
          h('span', null, '多'))))
  }

  const { weeks, monthMarkers } = calendar
  const density = weeks.length <= 28 ? 'medium' : 'year'

  return h('div', { className: 'kode-token-period-chart kode-heatmap', 'data-period': period, 'data-density': density },
    h('div', { className: 'kode-heatmap-scroll' },
      h('div', {
        className: 'kode-token-period-days kode-heatmap-matrix',
        'data-period': period,
        role: 'group',
        'aria-label': '所选范围历史点阵',
        style: { '--heatmap-cols': String(weeks.length) },
      },
        h('i', { key: 'corner', className: 'kode-heatmap-corner', 'aria-hidden': true }),
        ...monthMarkers.map(marker => h('small', {
          key: `m:${marker.col}`,
          className: 'kode-heatmap-month',
          'aria-hidden': true,
          style: { gridColumn: `${marker.col + 2} / span ${marker.span}`, gridRow: '1' },
        }, marker.label)),
        ...[1, 3, 5].map(dow => h('small', {
          key: `w:${dow}`,
          className: 'kode-heatmap-dow',
          'aria-hidden': true,
          style: { gridColumn: '1', gridRow: String(dow + 2) },
        }, HEATMAP_WEEKDAYS[dow])),
        ...weeks.flatMap((week, col) => week.map((cell, dow) => {
          const posStyle = { gridColumn: String(col + 2), gridRow: String(dow + 2) }
          if (cell.outside) {
            return h('i', { key: `pad:${cell.key}`, className: 'kode-heatmap-pad', 'aria-hidden': true, style: posStyle })
          }
          const weekday = HEATMAP_WEEKDAYS[dow]
          if (cell.future) {
            const summary = `${cell.key}（${weekday}） · 尚未到达`
            return h('span', {
              key: cell.key,
              className: 'kode-heatmap-cell',
              style: posStyle,
              title: summary,
              'data-kode-hud': summary,
              role: 'img',
              'aria-label': summary,
              'data-future': 'true',
              'data-dow': String(dow),
              'data-week': String(col),
              'data-level': 'empty',
            })
          }
          const summary = `${cell.key}（${weekday}） · ${exact(cell.total)} tokens`
          const layers = (cell.layers ?? []).filter(layer => layer.value > 0).slice(0, 5)
            .map(layer => `${layer.label}：${exact(layer.value)}`).join('\n')
          const hud = layers ? `${summary}\n${layers}` : summary
          return h('span', {
            key: cell.key,
            className: 'kode-heatmap-cell',
            style: posStyle,
            title: hud,
            'data-kode-hud': hud,
            role: 'img',
            'aria-label': summary,
            'data-dow': String(dow),
            'data-week': String(col),
            'data-level': levelOf(cell.total),
          })
        })))),
    h('div', { className: 'kode-heatmap-footer' },
      h('div', { className: 'kode-token-chart-labels' },
        h('span', null, startText),
        h('span', null, endText)),
      h('div', { className: 'kode-heatmap-legend', 'aria-hidden': true },
        hasFuture && h('span', { className: 'kode-heatmap-legend-future' },
          h('i', { 'data-future': 'true', 'data-level': 'empty' }),
          '未到'),
        h('span', null, '少'),
        ...[0, 1, 2, 3, 4].map(lvl => h('i', { key: lvl, 'data-level': String(lvl) })),
        h('span', null, '多'))))
}

function renderHistoryIcon(h, name) {
  const path = name === 'refresh'
    ? 'M13.2 8a5.2 5.2 0 1 1-1.3-3.4M13.2 2.8v2.6h-2.6'
    : name === 'group'
      ? 'M2.5 4h11M2.5 8h7.5M2.5 12h5'
      : null
  if (!path) return null
  return h('svg', {
    className: 'kode-island-icon',
    'data-icon': name,
    width: 12,
    height: 12,
    viewBox: '0 0 16 16',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }, h('path', { d: path }))
}

export function IslandHistory({ react, desktopRead, end, dimension, selected, refresh, format, active,
  period = 'today', timeline = null, viewMax = 1, exact = format, chartTime = String, inline = false, renderIcon = null }) {
  const h = react.createElement
  const icon = renderIcon ?? renderHistoryIcon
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
      current?.error ? h('p', { className: 'kode-token-error', role: 'alert' }, current.error, h('button', { type: 'button', className: 'kode-token-retry-btn', onClick: () => setRetry(value => value + 1) }, icon(h, 'refresh'), '重试'))
        : !current ? h('p', { role: 'status' }, '正在读取历史用量…')
          : h(react.Fragment, null, ...(current.snapshot.warnings ?? []).map((warning, i) => h('p', { key: i, className: 'kode-token-error' }, warning)),
            days ? islandDailyCharts(h, days, format) : h('p', { role: 'status' }, '部分设备缺少所选维度的历史明细。')))
      : periodContent)
}

const DETAIL_USD = '\x24'

function formatDetailCost(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value === 0) return `${DETAIL_USD}0.00`
  if (value < 0.01) return `<${DETAIL_USD}0.01`
  if (value >= 1000) return DETAIL_USD + new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(value)
  return DETAIL_USD + value.toFixed(2)
}

function formatDetailCostExact(value) {
  if (!Number.isFinite(value) || value < 0) return '—'
  if (value > 0 && value < 0.01) return DETAIL_USD + value.toFixed(4)
  return DETAIL_USD + value.toFixed(2)
}

export function islandDetailGroups(raw, dimension, selected) {
  const chosen = selected && new Set(selected)
  const rows = raw.filter(row => !chosen || chosen.has(row[dimension] || '未知')).sort((a, b) => b.total_tokens - a.total_tokens)
  const groups = new Map()
  let total = 0, totalCost = 0
  for (const row of rows) {
    const backend = row.backend || '未知'
    if (!groups.has(backend)) groups.set(backend, { backend, models: new Set(), requests: 0, tokens: 0, cost_usd: 0, rows: [] })
    const group = groups.get(backend)
    group.models.add(row.model)
    group.requests += row.requests ?? 0
    group.tokens += row.total_tokens
    const rowCost = Number.isFinite(row.cost_usd) ? row.cost_usd : 0
    group.cost_usd += rowCost
    group.rows.push(row)
    total += row.total_tokens
    totalCost += rowCost
  }
  return { rows, groups: [...groups.values()].sort((a, b) => b.tokens - a.tokens || a.backend.localeCompare(b.backend)), total, totalCost }
}

export function IslandRawDetails({ react, snapshot, selected, dimension, backendNames, format, renderIcon = null }) {
  const h = react.createElement
  const icon = renderIcon ?? renderHistoryIcon
  const [expanded, setExpanded] = react.useState(false), [grouped, setGrouped] = react.useState(true)
  const data = react.useMemo(() => expanded ? islandDetailGroups(snapshot.rows, dimension, selected) : null, [expanded, snapshot.rows, dimension, selected])
  const sources = new Map((snapshot.devices ?? []).map(device => [device.id, device.name]))
  const percent = (n, total) => (total ? Math.round(100*n/total) : 0) + '%'
  const renderRow = (row, total) => h('tr', { key: JSON.stringify([row.backend, row.model, row.source]) },
    h('th', { scope: 'row', title: row.model }, row.model || '未知模型', h('small', null, backendNames[row.backend] ?? row.backend, ' · ', sources.get(row.source) ?? (row.source === 'local' ? '此计算机' : row.source || '未知设备'))),
    ...['input_tokens', 'output_tokens', 'cached_tokens', 'cost_usd', 'requests', 'total_tokens'].map(field =>
      h('td', { key: field, title: field === 'cost_usd' ? formatDetailCostExact(row.cost_usd) : row[field]?.toLocaleString() },
        field === 'cost_usd' ? formatDetailCost(row.cost_usd) : field === 'requests' ? (row[field] ?? 0).toLocaleString() : format(row[field]))),
    h('td', null, percent(row.total_tokens, total)))
  const table = data?.rows.length > 0 && h('div', { className: 'kode-token-table-scroll' },
    h('table', null, h('thead', null, h('tr', null, ...['模型 / 设备', '输入', '输出', '缓存', '费用', '请求', 'Token 总计', grouped ? '组内占比' : '占比'].map(label => h('th', { key: label, scope: 'col' }, label)))),
      ...(grouped ? data.groups.map(group => h('tbody', { key: group.backend },
        h('tr', { className: 'kode-token-detail-group' }, h('th', { scope: 'rowgroup', colSpan: 8 }, backendNames[group.backend] ?? group.backend,
          ` · ${group.models.size} 个模型 · ${group.requests.toLocaleString()} 次请求 · ${format(group.tokens)} tokens${group.cost_usd > 0 ? ` · ${formatDetailCost(group.cost_usd)}` : ''} · ${percent(group.tokens, data.total)}`)),
        ...group.rows.map(row => renderRow(row, group.tokens))))
        : [h('tbody', { key: 'flat' }, ...data.rows.map(row => renderRow(row, data.total)))])))
  return h('details', { className: 'kode-token-disclosure', onToggle: e => setExpanded(e.currentTarget.open) },
    h('summary', null, '用量明细'), expanded && h(react.Fragment, null,
      h('button', { type: 'button', className: 'kode-token-group-mode', 'aria-pressed': grouped, onClick: () => setGrouped(value => !value) }, icon(h, 'group'), '按 Agent 分组'),
      table || h('p', { className: 'kode-token-empty' }, '当前筛选没有用量记录。'),
      Number.isFinite(snapshot.scanned_files) && h('small', null, '已扫描 ', snapshot.scanned_files.toLocaleString(), ' 个历史文件')))
}
