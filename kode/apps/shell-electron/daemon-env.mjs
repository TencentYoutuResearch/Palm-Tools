// The launcher can itself be an agent session or a noninteractive CI process.
// Keep user configuration, but do not transfer its terminal capability, CI
// flags (which cause supports-color/Chalk/Claude Code to emit monochrome text),
// or nested-session markers to Kode's independently owned engine and extensions.
const nestedAgentMarkers = [
  'CI', 'AI_AGENT', 'CODEX_CI', 'CODEX_SESSION_ID', 'CODEX_THREAD_ID',
  'CODEX_TOOL_CALL_ID', 'CODEX_MANAGED_BY_NPM', 'CODEX_MANAGED_PACKAGE_ROOT',
  'CODEX_VERSION', 'CODEX_APPLY_PATCH_PRESERVE_LINE_ENDINGS',
  'CLAUDE_CODE_CHILD_SESSION', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
]

export function daemonEnvironment(inherited, platform = process.platform) {
  const env = { ...inherited }
  for (const key of Object.keys(env)) {
    const name = platform === 'win32' ? key.toUpperCase() : key
    const value = String(env[key]).toLowerCase()
    if (name === 'NO_COLOR' || nestedAgentMarkers.includes(name)
      || name.toUpperCase().startsWith('ANTIGRAVITY_')
      || (name === 'FORCE_COLOR' && ['', '0', 'false'].includes(value))
      || (name === 'TERM' && ['', 'dumb'].includes(value))
      || (name === 'KODE_WORKBENCH_CONNECTION' && value === '')
      || (name === 'COLORTERM' && value === '')) delete env[key]
  }
  return env
}
