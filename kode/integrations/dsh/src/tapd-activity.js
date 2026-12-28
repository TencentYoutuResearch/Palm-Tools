import { isSessionClear } from './session-clear.js'

const origins = new Set(['https://tapd.woa.com', 'https://tapd.cn', 'https://www.tapd.cn'])
const ENTITY_TYPES = new Set(['bug', 'story', 'task'])
const TAPD_URL_PATTERN = /https:\/\/(?:tapd\.woa\.com|(?:www\.)?tapd\.cn)\/[^\s<>"'`()\[\]{}|\\，。；：！？、（）【】《》「」『』〈〉［］｛｝]+/gi
const TAPD_URL_TRAILING = /[,.;:!?，。；：！？)\]}）】》」』〉］｝]+$/u
const WRAPPER_TYPES = [
  ['Bug', 'bug'], ['bug', 'bug'],
  ['Story', 'story'], ['story', 'story'],
  ['Task', 'task'], ['task', 'task'],
]
const CONTAINER_TYPES = { bugs: 'bug', stories: 'story', tasks: 'task' }
const TABLE_STATUS_WORDS = new Set([
  '新建', '打开', '已打开', '规划中', '待评审', '评审中', '开发', '开发中', '待开发', '实现中',
  '处理中', '进行中', '重新打开', '重新打开中', '延期解决', '延期', '待处理', '接受/处理',
  '已解决', '已实现', '待验证', '验证中', '待测试', '测试中', '待验收', '验收中', '待发布', '待上线',
  '已上线', '上线', '已发布', '发布', '已完成', '完成', '已关闭', '关闭', '已拒绝', '拒绝',
  '挂起', '已挂起', '已取消', '取消', '未开始', '阻塞', '已阻塞', '通过', '已通过', '失败',
  'new', 'open', 'opened', 'planning', 'developing', 'in_progress', 'in progress',
  'processing', 'progressing', 'reopened', 'postponed', 'deferred', 'resolved', 'implemented',
  'verifying', 'testing', 'released', 'online', 'closed', 'rejected', 'suspended',
  'done', 'completed', 'pending', 'todo', 'doing', 'blocked',
])

export function canonicalTapdId(workspace, rawId) {
  const ws = String(workspace ?? '').trim()
  const id = String(rawId ?? '').trim()
  if (!/^\d+$/.test(ws) || !/^\d{1,20}$/.test(id)) return undefined
  if (id.length >= 11) {
    if (!id.startsWith('10' + ws) && !id.startsWith('11' + ws)) return undefined
    const suffix = id.slice(2 + ws.length)
    if (!suffix || suffix.length > 10) return undefined
    const short = suffix.replace(/^0+/, '')
    return short || undefined
  }
  const short = id.replace(/^0+/, '')
  return short || undefined
}

function trimTapdUrl(value) {
  return typeof value === 'string' ? value.trim().replace(TAPD_URL_TRAILING, '').trim() : ''
}

export function tapdReference(value) {
  const raw = trimTapdUrl(value)
  if (!raw) return
  let url
  try { url = new URL(raw) } catch { return }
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
  if (!ref) return undefined
  const id = canonicalTapdId(ref.workspace, ref.id) ?? ref.id
  return `${ref.workspace}/${ref.type}/${id}`
}

export function isTapdDismissed(dismissed, urlOrRef) {
  if (!Array.isArray(dismissed) || !dismissed.length) return false
  const ref = typeof urlOrRef === 'string' ? tapdReference(urlOrRef) : urlOrRef
  if (!ref?.workspace || !ref?.type || !ref?.id) return false
  const canonId = canonicalTapdId(ref.workspace, ref.id) ?? ref.id
  const typedCanonical = `${ref.workspace}/${ref.type}/${canonId}`
  const typedRaw = `${ref.workspace}/${ref.type}/${ref.id}`
  for (const entry of dismissed) {
    if (typeof entry !== 'string') continue
    if (entry === typedCanonical || entry === typedRaw) return true
    const parts = entry.split('/')
    if (parts.length === 2) {
      const [ws, legacyId] = parts
      if (ws === ref.workspace && (canonicalTapdId(ws, legacyId) ?? legacyId) === canonId) return true
    } else if (parts.length === 3) {
      const [ws, type, entryId] = parts
      if (ws === ref.workspace && type === ref.type && (canonicalTapdId(ws, entryId) ?? entryId) === canonId) return true
    }
  }
  return false
}

function useful(value) {
  if (typeof value !== 'string') return
  const title = value.trim().replace(/^[`*_~]+|[`*_~]+$/g, '').trim()
  if (!title || /^(?:https?:\/\/\S+|TAPD\s*#?\s*\d*|[\d#\s:：-]+|原单|需求单?|缺陷单?|任务单?|Bug|Story|Task|工单|查看(?:详情)?|点击查看|打开(?:链接)?|链接|详情|open|view|link|details?)$/i.test(title)) return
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

export function* tapdEntries(value, inheritedType = undefined, depth = 0) {
  if (depth > 8) return
  const payload = parse(value)
  if (!payload || payload.isError || typeof payload !== 'object') return
  if (Array.isArray(payload)) {
    for (const entry of payload) yield* tapdEntries(entry, inheritedType, depth + 1)
    return
  }
  let wrapperType
  let row = payload
  for (const [key, entityType] of WRAPPER_TYPES) {
    if (payload[key] && typeof payload[key] === 'object') {
      row = payload[key]
      wrapperType = entityType
      break
    }
  }
  const type = wrapperType ?? inheritedType
  if (row.id != null || row.detail_link) yield { row, ...(type && { type }) }
  else for (const key of ['structuredContent', 'data', 'result', 'payload', 'output', 'content', 'text', 'bugs', 'stories', 'tasks', 'items']) {
    if (payload[key] != null) yield* tapdEntries(payload[key], CONTAINER_TYPES[key] ?? type, depth + 1)
  }
}

export function* tapdRows(value) {
  for (const { row } of tapdEntries(value)) yield row
}

function tableTitleCandidate(rawCell) {
  if (typeof rawCell !== 'string' || /https?:\/\/|\]\(/i.test(rawCell)) return undefined
  const cleaned = rawCell.replace(/\*\*|~~|`/g, '').replace(/^[`*_~\s]+|[`*_~\s]+$/g, '').trim()
  if (!cleaned || /^[-\s:]+$/.test(cleaned)) return undefined
  const title = useful(cleaned)
  if (!title || title.length > 30) return undefined
  const bare = title.replace(/^[\s✅🟢🟡🔴🔵⚪🟠🟣⚫✓✔✗✘•·▪▫🔄⏳🚧📌-]+/u, '').trim()
  if (!bare) return undefined
  if (TABLE_STATUS_WORDS.has(bare.toLowerCase()) || /^status_\d+$/i.test(bare)) return undefined
  if (/^(?:[PS]\d(?:\s*[-/]\s*\S+)?|高|中|低|紧急|严重|一般|轻微|提示|致命|blocker|critical|major|minor|normal|trivial|high|medium|low)$/i.test(bare)) return undefined
  if (/^(?:\d{2,4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?|v?\d+(?:\.\d+){1,4})$/i.test(bare)) return undefined
  if (/^(?:[-—/\\]+|n\/a|none|null|tbd|无|暂无|待定|未分配|@[a-z0-9_.-]+|[a-z][a-z0-9_.-]{1,24}(?:\s*\([^)]{1,16}\))?(?:\s*[,;、/]\s*[a-z][a-z0-9_.-]{1,24}(?:\s*\([^)]{1,16}\))?)*)$/i.test(bare)) return undefined
  if (/^(?:设备(?:\s*SN)?|\bSN)\s*[：:=]/i.test(bare)) return undefined
  if (/^(?:(?:TAPD\s*#?|#)\d{1,20}|\d{6,20})\s+/i.test(bare)) return undefined
  if (/[，。；！？;!?…⋯]|\.{2,}|,\s|\.\s/u.test(title)) return undefined
  if (/^(?:含\s|详见|备注[:：\s]|进展[:：\s]|说明[:：\s]|结论[:：\s])/u.test(title)) return undefined
  if ((title.match(/[,.:：;；、/()（）【】\[\]]/g)?.length ?? 0) >= 3) return undefined
  return title
}

function extractTableCellTitle(line, ref, lineRefs) {
  if (!line.includes('|')) return undefined
  const targetCanon = canonicalTapdId(ref.workspace, ref.id)
  const rawParts = line.split('|')
  for (const part of rawParts) {
    const inline = /^(?:(?:TAPD\s*#?|#)(\d{1,20})|(\d{6,20}))\s+([^|]+)$/i.exec(part.trim().replace(/\*\*/g, ''))
    const inlineId = inline?.[1] ?? inline?.[2]
    if (inline && !inline[3].includes('://') && targetCanon && canonicalTapdId(ref.workspace, inlineId) === targetCanon) {
      const found = useful(inline[3])
      if (found) return found
    }
  }
  const trimmedLine = line.trim()
  let cells = rawParts.map(c => c.trim())
  if (trimmedLine.startsWith('|')) cells = cells.slice(1)
  if (trimmedLine.endsWith('|')) cells = cells.slice(0, -1)
  if (cells.length < 2) return undefined
  const idCells = cells
    .map(c => /^(?:TAPD\s*#?\s*(\d{1,20})|#(\d{1,20})(?:$|\s+\S)|(\d{1,20})$|(\d{6,20})\s+\S)/i.exec(c.replace(/^[`*_~\s]+|[`*_~\s]+$/g, '')))
    .filter(Boolean)
    .map(m => m[1] ?? m[2] ?? m[3] ?? m[4])
  if (idCells.length > 0) {
    if (!targetCanon || !idCells.some(id => canonicalTapdId(ref.workspace, id) === targetCanon)) return undefined
  } else {
    const distinctKeys = new Set(lineRefs.map(r => `${r.workspace}/${r.type}/${canonicalTapdId(r.workspace, r.id) ?? r.id}`))
    if (distinctKeys.size > 1) return undefined
  }
  for (const cell of cells) {
    const candidate = tableTitleCandidate(cell)
    if (candidate) return candidate
  }
  return undefined
}

function scanLinks(links, message, dismissed) {
  let rows
  const blocks = Array.isArray(message?.content) ? message.content : []
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue
    const texts = block.type === 'text' && typeof block.text === 'string'
      ? [block.text]
      : block.type === 'tool-call' || block.type === 'tool_call'
        ? textValues(block.arguments ?? block.input)
        : []
    for (const text of texts) {
      let previous = ''
      for (const line of text.split('\n')) {
        const devices = [...new Set(Array.from(line.matchAll(/(?:设备(?:\s*SN)?|\bSN)\s*[：:=]\s*([a-z0-9][a-z0-9_.:-]{1,127})/gi), m => m[1]))]
        const matches = [...line.matchAll(TAPD_URL_PATTERN)]
        const lineRefs = matches.map(m => tapdReference(m[0])).filter(Boolean)
        for (const match of matches) {
          const ref = tapdReference(match[0])
          if (!ref || isTapdDismissed(dismissed, ref)) continue
          const label = /\[([^\]\n]+)\]\($/.exec(line.slice(0, match.index))?.[1]
          const copied = line.trim() === match[0] && /^\s*【(.+)】\s*$/.exec(previous)?.[1]
          const title = useful(label) ?? useful(copied) ?? extractTableCellTitle(line, ref, lineRefs)
          rows ??= new Map(links.map(row => [tapdKey(row.url) ?? row.url, row]))
          const key = tapdKey(ref.url) ?? ref.url
          const prior = rows.get(key)
          rows.set(key, { url: prior?.url ?? ref.url, ...prior, ...(title && { title }),
            devices: [...new Set([...(prior?.devices ?? []), ...(devices.length === 1 ? devices : [])])] })
        }
        previous = line
      }
    }
  }
  return rows ? [...rows.values()].slice(-100) : links
}

const tapdServer = value => typeof value === 'string' && /(?:^|_)(?:tapd_taihu|tapd_mcp_http)$/i.test(value)

function textValues(value, depth = 0, output = []) {
  if (output.length >= 200 || depth > 6) return output
  if (typeof value === 'string') {
    const parsed = parse(value)
    if (parsed && typeof parsed === 'object') {
      const nested = textValues(parsed, depth + 1)
      if (nested.length) {
        output.push(...nested.slice(0, 200 - output.length))
        return output
      }
    }
    if (value.trim()) output.push(value.slice(0, 65536))
    return output
  }
  if (Array.isArray(value)) {
    for (const item of value) textValues(item, depth + 1, output)
    return output
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) textValues(item, depth + 1, output)
  }
  return output
}

function toolEntityType(toolName) {
  if (typeof toolName !== 'string') return undefined
  const trimmed = toolName.trim()
  if (/^(?:stories|story)(?:_(?:get|create|update|detail|info|list))?$/i.test(trimmed)) return 'story'
  if (/^(?:bugs|bug)(?:_(?:get|create|update|detail|info|list))?$/i.test(trimmed)) return 'bug'
  if (/^(?:tasks|task)(?:_(?:get|create|update|detail|info|list))?$/i.test(trimmed)) return 'task'
  return undefined
}

function parseWorkspace(value) {
  const ws = String(value ?? '').trim()
  return /^\d+$/.test(ws) ? ws : undefined
}

function inferWorkspaceFromLongId(rawId, links) {
  const id = String(rawId ?? '').trim()
  if (!/^\d{11,20}$/.test(id) || (!id.startsWith('10') && !id.startsWith('11'))) return undefined
  const workspaces = [...new Set((links ?? []).map(row => tapdReference(row.url)?.workspace).filter(Boolean))]
  const matched = workspaces.filter(ws => canonicalTapdId(ws, id) !== undefined)
  return matched.length === 1 ? matched[0] : undefined
}

function toolPayload(value, name) {
  if (value?.status === 'failed' || value?.status === 'inProgress') return {}
  if (tapdServer(value?.server)) {
    const parsedArgs = parse(value.arguments) ?? {}
    const args = parse(parsedArgs.tool_args) ?? parsedArgs.tool_args ?? parsedArgs
    return {
      args,
      toolName: parsedArgs.tool_name ?? parsedArgs.name,
      payload: value.result ?? value.structuredContent ?? value,
      knownTapd: true,
    }
  }
  const input = parse(value?.input)
  if (value?.title === 'MCP Tool proxy_execute_tool' && input?.ToolName === 'proxy_execute_tool' && tapdServer(input.ServerName)) {
    const parsedArgs = parse(input.Arguments) ?? {}
    return {
      args: parse(parsedArgs.tool_args) ?? parsedArgs.tool_args ?? parsedArgs,
      toolName: parsedArgs.tool_name ?? parsedArgs.name,
      payload: value.aggregatedOutput,
      knownTapd: true,
    }
  }
  if (value?.type === 'mcpToolCall' || value?.title === 'MCP Tool proxy_execute_tool') return {}
  if (name === 'tapd_execute' || value?.name === 'tapd_execute' || value?.tool === 'tapd_execute') {
    const parsedArgs = parse(value?.arguments ?? input) ?? {}
    return {
      args: parse(parsedArgs.tool_args) ?? parsedArgs.tool_args ?? parsedArgs,
      toolName: parsedArgs.tool_name ?? parsedArgs.name,
      payload: value?.result ?? value,
      knownTapd: true,
    }
  }
  return { payload: value }
}

export const initialTapd = () => ({ dismissed: [], links: [], names: {}, statuses: {} })

export function reduceTapd(state, event) {
  if (isSessionClear(event)) return initialTapd()
  const data = event.data ?? {}
  if (['plugin:kode/tapd-dismiss', 'plugin:palm-device/tapd-dismiss'].includes(event.type)) {
    let key = tapdKey(data.url)
    if (!key && typeof data.key === 'string') {
      const typed = /^(\d+)\/(bug|story|task)\/(\d{1,20})$/.exec(data.key.trim())
      const legacy = !typed && event.type === 'plugin:palm-device/tapd-dismiss'
        ? /^(\d+)\/(\d{1,20})$/.exec(data.key.trim())
        : null
      if (typed) key = `${typed[1]}/${typed[2]}/${canonicalTapdId(typed[1], typed[3]) ?? typed[3]}`
      else if (legacy) key = `${legacy[1]}/${canonicalTapdId(legacy[1], legacy[2]) ?? legacy[2]}`
    }
    if (!key || state.dismissed.includes(key)) return state
    const dismissed = [...state.dismissed, key]
    return { ...state, dismissed, links: state.links.filter(row => !isTapdDismissed(dismissed, row.url)) }
  }
  if (event.type === 'tool/call') {
    const links = scanLinks(state.links, { content: [{ type: 'tool-call', arguments: data.arguments }] }, state.dismissed)
    let next = links === state.links ? state : { ...state, links }
    if (data.name === 'tapd_execute' && typeof data.callId === 'string') {
      const parsedArgs = parse(data.arguments)
      const workspace = parseWorkspace(parse(parsedArgs?.tool_args)?.workspace_id)
      const type = toolEntityType(parsedArgs?.tool_name)
      const entry = { callId: data.callId, ...(workspace && { workspace }), ...(type && { type }) }
      next = { ...next, pending: [...(next.pending ?? []), entry].slice(-100) }
    }
    return next
  }
  const message = event.type === 'user/message' && ['user', 'human', 'agent-message'].includes(data.source?.kind) ? data
    : ['assistant/message', 'agent-message'].includes(event.type) ? data.message ?? data : undefined
  const links = scanLinks(state.links, message, state.dismissed)
  if (event.type !== 'tool/result') return links === state.links ? state : { ...state, links }
  const callId = data.message?.source?.callId ?? data.message?.toolCallId
  const pending = callId ? state.pending?.find(call => call.callId === callId) : undefined
  if (pending) {
    const { pending: calls, ...rest } = state
    const remaining = calls.filter(call => call.callId !== callId)
    state = remaining.length ? { ...rest, pending: remaining } : rest
  }
  if (data.message?.isError || data.isError) return state

  let names, statuses
  const rawContent = data.message?.content ?? data.content
  const blocks = Array.isArray(rawContent) ? rawContent : []
  const isTapdExecute = Boolean(pending) || data.name === 'tapd_execute' || data.message?.name === 'tapd_execute'
  let linkMap, linksChanged = false
  const ensureLink = ref => {
    if (!ref || isTapdDismissed(state.dismissed, ref)) return
    const key = tapdKey(ref.url) ?? ref.url
    linkMap ??= new Map(links.map(row => [tapdKey(row.url) ?? row.url, row]))
    if (linkMap.has(key)) return
    linkMap.set(key, { url: ref.url, devices: [] })
    linksChanged = true
  }
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || typeof block.text !== 'string') continue
    const value = parse(block.text)
    const { args, toolName, payload, knownTapd } = toolPayload(value, isTapdExecute ? 'tapd_execute' : (data.message?.name ?? data.name))
    const parsedPayload = parse(payload)
    const fallbackType = toolEntityType(toolName) ?? pending?.type
    const pendingWorkspace = parseWorkspace(parse(args)?.workspace_id)
      ?? pending?.workspace
      ?? (knownTapd ? parseWorkspace(parsedPayload?.workspace_id) : undefined)
    for (const { row, type: entryType } of tapdEntries(payload)) {
      const detailRef = typeof row.detail_link === 'string' ? tapdReference(row.detail_link) : undefined
      const allowRowMetadata = Boolean(detailRef || knownTapd || entryType)
      if (!allowRowMetadata) continue
      const workspace = parseWorkspace(row.workspace_id)
        ?? detailRef?.workspace
        ?? pendingWorkspace
        ?? inferWorkspaceFromLongId(row.id, state.links)
      const type = entryType ?? detailRef?.type ?? fallbackType
      const rawId = String(row.id ?? detailRef?.id ?? '').trim()
      const canonId = workspace ? canonicalTapdId(workspace, rawId) : undefined
      const key = workspace && ENTITY_TYPES.has(type) && canonId ? `${workspace}/${type}/${canonId}` : undefined
      if (!key) continue
      const generated = workspace && ENTITY_TYPES.has(type) && /^\d+$/.test(rawId)
        ? tapdReference(`https://tapd.woa.com/tapd_fe/${workspace}/${type}/detail/${rawId}`)
        : undefined
      const linkRef = detailRef?.workspace === workspace && detailRef?.type === type
        ? detailRef
        : generated
      ensureLink(linkRef)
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
  return names || statuses || linksChanged
    ? {
        ...state,
        ...(linksChanged && { links: [...linkMap.values()].slice(-100) }),
        ...(names && { names: Object.fromEntries([...names].slice(-500)) }),
        ...(statuses && { statuses: Object.fromEntries([...statuses].slice(-500)) }),
      }
    : state
}

function metadataValue(values, ref) {
  if (!values || !ref) return undefined
  const canonId = canonicalTapdId(ref.workspace, ref.id)
  if (canonId) {
    const canonicalKey = `${ref.workspace}/${ref.type}/${canonId}`
    if (Object.hasOwn(values, canonicalKey)) return values[canonicalKey]
  }
  const rawKey = `${ref.workspace}/${ref.type}/${ref.id}`
  if (Object.hasOwn(values, rawKey)) return values[rawKey]
  if (!canonId) return undefined
  const prefix = `${ref.workspace}/${ref.type}/`
  const matches = Object.keys(values).filter(candidate => {
    if (!candidate.startsWith(prefix)) return false
    return canonicalTapdId(ref.workspace, candidate.slice(prefix.length)) === canonId
  })
  if (matches.length === 1) return values[matches[0]]
}

export function tapdView({ links, names, statuses }) {
  return links.map(row => {
    const ref = tapdReference(row.url)
    const title = metadataValue(names, ref)
    const status = metadataValue(statuses, ref)
    return { ...row, ...(title && { title }), ...(status && { status }) }
  })
}
