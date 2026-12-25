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
