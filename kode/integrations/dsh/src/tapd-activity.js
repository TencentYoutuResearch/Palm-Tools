import { isSessionClear } from './session-clear.js'

const origins = new Set(['https://tapd.woa.com', 'https://tapd.cn', 'https://www.tapd.cn'])

export function tapdReference(value) {
  let url
  try { url = new URL(value) } catch { return }
  if (!origins.has(url.origin) || url.username || url.password) return
  const detail = /^\/(?:tapd_fe\/)?(\d+)\/(bug|story|task|prong\/stories)\/(?:detail\/|view\/)?(\d+)\/?$/.exec(url.pathname)
  const legacy = /^\/(\d+)\/(bug|story|task)_view\/?$/.exec(url.pathname)
  const bugtrace = /^\/(\d+)\/bugtrace\/bugs\/view\/?$/.exec(url.pathname)
  const workspace = detail?.[1] ?? legacy?.[1] ?? bugtrace?.[1]
  const kind = detail?.[2] ?? legacy?.[2] ?? (bugtrace && 'bug')
  const type = kind === 'prong/stories' ? 'story' : kind
  const param = bugtrace ? 'bug_id' : 'id'
  const id = detail?.[3] ?? url.searchParams.get(param)
  if (!workspace || !/^\d{1,20}$/.test(id ?? '')) return
  return { workspace, type, id, url: url.origin + url.pathname + (detail ? '' : '?' + param + '=' + id) }
}

export const tapdKey = url => {
  const ref = tapdReference(url)
  return ref && ref.workspace + '/' + ref.id
}

function useful(value) {
  if (typeof value !== 'string') return
  const title = value.trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim()
  if (!title || /^(?:TAPD\s*#?\s*\d*|[\d#\s:：-]+|原单|需求单?|缺陷单?|任务单?|Bug|工单|链接|详情)$/i.test(title)) return
  return title.slice(0, 160)
}

export function tapdRowMetadata(row) {
  const title = useful(row?.title ?? row?.name)
  const rawStatus = row?.v_status || row?.status_label || row?.status_name || row?.status
  const status = typeof rawStatus === 'string' && rawStatus.trim().slice(0, 128)
  return { ...(title && { title }), ...(status && { status }) }
}

function parse(value) {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) } catch { return undefined }
}

export function* tapdRows(value, depth = 0) {
  if (depth > 8) return
  const payload = parse(value)
  if (!payload || payload.isError || typeof payload !== 'object') return
  if (Array.isArray(payload)) {
    for (const entry of payload) yield* tapdRows(entry, depth + 1)
    return
  }
  const row = payload.Bug ?? payload.Story ?? payload.Task ?? payload.bug ?? payload.story ?? payload.task ?? payload
  if (row.id != null || row.detail_link) yield row
  else for (const key of ['structuredContent', 'data', 'result', 'payload', 'output', 'content', 'text', 'bugs', 'stories', 'tasks', 'items']) {
    if (payload[key] != null) yield* tapdRows(payload[key], depth + 1)
  }
}

function scanLinks(links, message, dismissed) {
  let rows
  for (const block of message?.content ?? []) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue
    let previous = ''
    for (const line of block.text.split('\n')) {
      const devices = [...new Set(Array.from(line.matchAll(/(?:设备(?:\s*SN)?|\bSN)\s*[：:=]\s*([a-z0-9][a-z0-9_.:-]{1,127})/gi), m => m[1]))]
      for (const match of line.matchAll(/https:\/\/(?:tapd\.woa\.com|(?:www\.)?tapd\.cn)\/[^\s<>"'`\])|]+/gi)) {
        const ref = tapdReference(match[0].replace(/[,.;，。；]+$/u, ''))
        if (!ref || dismissed.includes(tapdKey(ref.url))) continue
        const label = /\[([^\]\n]+)\]\($/.exec(line.slice(0, match.index))?.[1]
        const copied = line.trim() === match[0] && /^\s*【(.+)】\s*$/.exec(previous)?.[1]
        const cell = line.split('|').map(value => /^#?(\d{6,})\s+([^|]+)$/.exec(value.trim().replace(/\*\*/g, '')))
          .find(value => value && ref.id.endsWith(value[1]) && !value[2].includes('://'))
        const title = useful(label) ?? useful(copied) ?? useful(cell?.[2])
        rows ??= new Map(links.map(row => [row.url, row]))
        const prior = rows.get(ref.url)
        rows.set(ref.url, { url: ref.url, ...prior, ...(title && { title }),
          devices: [...new Set([...(prior?.devices ?? []), ...(devices.length === 1 ? devices : [])])] })
      }
      previous = line
    }
  }
  return rows ? [...rows.values()].slice(-100) : links
}

const tapdServer = value => typeof value === 'string' && /(?:^|_)tapd_taihu$/.test(value)

function toolPayload(value, name) {
  if (value?.status === 'failed' || value?.status === 'inProgress') return {}
  if (tapdServer(value?.server)) {
    return { args: parse(value.arguments)?.tool_args, payload: value.result }
  }
  const input = parse(value?.input)
  if (value?.title === 'MCP Tool proxy_execute_tool' && input?.ToolName === 'proxy_execute_tool' && tapdServer(input.ServerName)) {
    return { args: parse(input.Arguments)?.tool_args, payload: value.aggregatedOutput }
  }
  if (value?.type === 'mcpToolCall' || value?.title === 'MCP Tool proxy_execute_tool') return {}
  if (name === 'tapd_execute' || value?.name === 'tapd_execute' || value?.tool === 'tapd_execute') {
    return { args: parse(value?.arguments ?? input)?.tool_args, payload: value?.result ?? value }
  }
  return { payload: value }
}

export const initialTapd = () => ({ dismissed: [], links: [], names: {}, statuses: {} })

export function reduceTapd(state, event) {
  if (isSessionClear(event)) return initialTapd()
  const data = event.data ?? {}
  if (['plugin:kode/tapd-dismiss', 'plugin:palm-device/tapd-dismiss'].includes(event.type)) {
    const key = tapdKey(data.url)
    if (!key || state.dismissed.includes(key)) return state
    return { ...state, dismissed: [...state.dismissed, key], links: state.links.filter(row => tapdKey(row.url) !== key) }
  }
  if (event.type === 'tool/call' && data.name === 'tapd_execute' && typeof data.callId === 'string') {
    const workspace = String(parse(parse(data.arguments)?.tool_args)?.workspace_id ?? '')
    if (!/^\d+$/.test(workspace)) return state
    return { ...state, pending: [...(state.pending ?? []), { callId: data.callId, workspace }].slice(-100) }
  }
  const message = event.type === 'user/message' && ['user', 'human', 'agent-message'].includes(data.source?.kind) ? data
    : ['assistant/message', 'agent-message'].includes(event.type) ? data.message ?? data : undefined
  const links = scanLinks(state.links, message, state.dismissed)
  if (event.type !== 'tool/result') return links === state.links ? state : { ...state, links }
  const callId = data.message?.source?.callId ?? data.message?.toolCallId
  const pending = state.pending?.find(call => call.callId === callId)
  if (pending) {
    const { pending: calls, ...rest } = state
    const remaining = calls.filter(call => call.callId !== callId)
    state = remaining.length ? { ...rest, pending: remaining } : rest
  }
  if (data.message?.isError || data.isError) return state

  let names, statuses
  for (const block of data.message?.content ?? data.content ?? []) {
    const value = parse(block.text)
    const { args, payload } = toolPayload(value, data.message?.name ?? data.name)
    const explicitWorkspace = parse(args)?.workspace_id ?? pending?.workspace
    for (const row of tapdRows(payload)) {
      const workspace = explicitWorkspace ?? ((data.name === 'tapd_execute' || data.message?.name === 'tapd_execute') && row.workspace_id)
      const id = String(row.id ?? '')
      const key = tapdKey(row.detail_link) ?? (/^\d+$/.test(workspace ?? '') && /^\d+$/.test(id) && workspace + '/' + id)
      if (!key) continue
      const { title, status } = tapdRowMetadata(row)
      if (title) {
        names ??= new Map(Object.entries(state.names))
        names.delete(key)
        names.set(key, title)
      }
      if (status) {
        statuses ??= new Map(Object.entries(state.statuses))
        statuses.delete(key)
        statuses.set(key, status)
      }
    }
  }
  return names || statuses ? { ...state, ...(names && { names: Object.fromEntries([...names].slice(-500)) }),
    ...(statuses && { statuses: Object.fromEntries([...statuses].slice(-500)) }) } : state
}

function metadataValue(values, key) {
  if (values[key]) return values[key]
  const [workspace, id] = key.split('/')
  const matches = Object.keys(values).filter(candidate => candidate.startsWith(workspace + '/') && candidate.split('/')[1].endsWith(id))
  if (matches.length === 1) return values[matches[0]]
}

export function tapdView({ links, names, statuses }) {
  return links.map(row => {
    const key = tapdKey(row.url)
    const title = metadataValue(names, key)
    const status = metadataValue(statuses, key)
    return { ...row, ...(title && { title }), ...(status && { status }) }
  })
}
