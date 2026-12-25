/**
 * The Codex app-server reply to a disabled MCP entry for a server that the
 * loaded configuration does not define. Codex checks a server's transport
 * before its enabled flag. codex-session-cli-contract.test.js compares this
 * text with the real CLI, so the fixture cannot drift from it unnoticed.
 */
export const INVALID_MAILBOX_TRANSPORT = 'failed to load configuration: invalid transport\nin `mcp_servers.kode_sessions`\n'
export const INVALID_MAILBOX_TRANSPORT_CODE = -32600
