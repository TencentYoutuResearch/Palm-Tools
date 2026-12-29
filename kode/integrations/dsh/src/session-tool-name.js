// Shared between DSH projection (`session-panel-data.js`) and inlined classic-script
// client (`session-panel.js`). Keep this function self-contained for `.toString()` injection.
export function resolveKodeSessionTool(toolName, fields) {
  if (typeof toolName !== 'string') return null
  const SESSION_TOOL_RE = /^(?:kode_)?sessions_(list|create|send|read|wait)$/
  const MCP_QUALIFIED_RE = /^mcp__([^_].*?)__(.+)$/
  const TITLE_TOOL_RE = /\b(?:kode_)?sessions_(list|create|send|read|wait)\b/
  const isKodeServer = server => server === 'kode'
  const parseObj = value => {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
    if (typeof value !== 'string') return null
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    } catch { return null }
  }
  const parseToolName = value => {
    if (typeof value !== 'string') return { server: null, action: null }
    const trimmed = value.trim()
    if (!trimmed) return { server: null, action: null }
    const mcpMatch = MCP_QUALIFIED_RE.exec(trimmed)
    if (mcpMatch) {
      const [, server, innerTool] = mcpMatch
      return {
        server,
        action: isKodeServer(server) ? (SESSION_TOOL_RE.exec(innerTool)?.[1] ?? null) : null,
      }
    }
    if (trimmed.startsWith('mcp__')) return { server: '', action: null }
    return { server: null, action: SESSION_TOOL_RE.exec(trimmed)?.[1] ?? null }
  }
  const parseTitle = title => {
    if (typeof title !== 'string' || !title.trim()) return null
    for (const token of title.trim().split(/\s+/)) {
      const cleanToken = token.replace(/^[^A-Za-z0-9_]+|[^A-Za-z0-9_]+$/g, '')
      if (cleanToken.startsWith('mcp__')) {
        const parsed = parseToolName(cleanToken)
        if (!isKodeServer(parsed.server)) return null
        if (parsed.action) return parsed.action
      }
    }
    return TITLE_TOOL_RE.exec(title)?.[1] ?? null
  }
  const root = typeof fields === 'function' ? null : parseObj(fields)
  const read = key => (typeof fields === 'function' ? fields(key) : root?.[key])
  const readText = key => {
    const val = read(key)
    return typeof val === 'string' ? val : undefined
  }
  const rawInput = parseObj(read('input') ?? read('rawInput'))
  const serverName = [
    readText('server'),
    readText('ServerName'),
    typeof rawInput?.ServerName === 'string' ? rawInput.ServerName : undefined,
    typeof rawInput?.server === 'string' ? rawInput.server : undefined,
  ].find(val => typeof val === 'string' && val.trim())
  const hasNonKodeServer = typeof serverName === 'string' && !isKodeServer(serverName.trim())

  const direct = parseToolName(toolName)
  if (direct.server !== null) {
    return isKodeServer(direct.server) && direct.action && !hasNonKodeServer ? direct.action : null
  }
  if (direct.action) {
    return hasNonKodeServer ? null : direct.action
  }
  if (toolName !== 'kode_native_mcpToolCall' && toolName !== 'kode_native_commandExecution') return null
  if (hasNonKodeServer) return null
  const candidateValues = [
    readText('tool'),
    readText('name'),
    readText('ToolName'),
    rawInput?.ToolName,
    rawInput?.tool,
    rawInput?.name,
  ].filter(val => typeof val === 'string' && val.trim())
  let matched = null
  for (const val of candidateValues) {
    const parsed = parseToolName(val)
    if (parsed.server !== null && !isKodeServer(parsed.server)) return null
    if (!matched && parsed.action) matched = parsed.action
  }
  if (!matched && candidateValues.every(val => val.trim() === 'call_mcp_tool')) {
    matched = parseTitle(readText('title'))
  }
  return matched
}

// ACP represents some MCP invocations as commandExecution items. Require an
// MCP envelope and reject explicit shell commands or another server's tools.
export function kodeMcpCommandTool(item) {
  let input = item.input ?? item.rawInput
  if (typeof input === 'string') {
    try { input = JSON.parse(input) } catch { return null }
  }
  if ([item.command, input?.command, input?.cmd].some(value => typeof value === 'string')) return null
  const servers = [item.server, item.ServerName, input?.server, input?.ServerName].filter(Boolean)
  if (servers.some(server => server !== 'kode')) return null
  const titleTool = /^MCP Tool (kode_[a-z0-9_]+)$/.exec(item.title)?.[1]
  const names = [item.tool, item.name, item.ToolName, input?.tool, input?.name, input?.ToolName].filter(Boolean)
  if (titleTool && names.length) {
    const qualified = 'mcp__kode__' + titleTool
    if ((servers.length || names.includes(qualified)) &&
        names.every(name => name === titleTool || name === 'call_mcp_tool' || name === qualified)) return titleTool
  }
  if (!servers.length || !names.includes('call_mcp_tool')) return null
  const tools = names.filter(name => name !== 'call_mcp_tool').map(name => String(name).replace(/^mcp__kode__/, ''))
  const tool = tools[0]
  return /^kode_[a-z0-9_]+$/.test(tool) && tools.every(name => name === tool) ? tool : null
}

// Full JSON arguments are required. Missing arguments are ambiguous, while an
// explicitly supplied empty object is a valid invocation.
export function kodeToolFingerprint(name, args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return null }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return null
  const normalize = value => Array.isArray(value) ? value.map(normalize)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])]))
      : value
  return JSON.stringify([name, normalize(args)])
}

export function kodeMcpCommandFingerprint(item) {
  const name = kodeMcpCommandTool(item)
  if (!name) return null
  let input = item.input ?? item.rawInput
  if (typeof input === 'string') input = JSON.parse(input)
  return kodeToolFingerprint(name, input?.arguments ?? input?.Arguments ?? input?.args ?? item.arguments ?? item.Arguments ?? item.args)
}
