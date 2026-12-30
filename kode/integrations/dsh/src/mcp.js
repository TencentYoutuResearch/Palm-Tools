#!/usr/bin/env node
/** MCP bridge for existing kode-managed CLI agents. No dsh dependency. */
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { BackendClient } from './backend-client.js'
import { eventPage, messagePage, messageTitleParameter } from './message-pages.js'
import { compactSessionCatalog, filterSessionDirectory, sessionListParameters } from './session-search.js'
const prefix = '/api/v1/messaging/'
const readToken = async file => (await readFile(file, 'utf8')).trim()
if (process.env.KODE_MANAGED_SESSION === '1') {
  throw new Error('Static Kode messaging is disabled in managed sessions. Use the session-bound kode tools.')
}
const nativeSession = process.env.KODE_MESSAGING_ADMIN_TOKEN_FILE && /^\d+$/.test(process.env.KODE_SESSION_ID ?? '')
let client = new BackendClient(process.env.KODE_MESSAGING_URL ?? 'http://127.0.0.1:47870', '')
if (process.env.KODE_MESSAGING_TOKEN_FILE) client = client.forSession(await readToken(process.env.KODE_MESSAGING_TOKEN_FILE))
else if (nativeSession) {
  const admin = client.forSession(await readToken(process.env.KODE_MESSAGING_ADMIN_TOKEN_FILE))
  let credential
  for (let attempt = 0; attempt < 20; attempt++) {
    try { credential = await admin.call(`${prefix}native/${process.env.KODE_SESSION_ID}/credential`, {}); break }
    catch (error) { if (!error.message.includes('(404)')) throw error; await new Promise(resolve => setTimeout(resolve, 200)) }
  }
  if (!credential) throw new Error('kode native session did not register')
  client = client.forSession(credential.token)
} else throw new Error('provide a session token file, or native KODE_SESSION_ID and an admin token file')
await client.call(`${prefix}self`) // Refuse a broad admin token as an agent tool credential.
const capabilities = await client.call(`${prefix}node`)
const object = (properties, optional = {}) => ({ type: 'object', additionalProperties: false, properties: { ...properties, ...optional }, required: Object.keys(properties) })
const tools = [
  { name: 'kode_sessions_list', description: 'Find local and SSH sessions by name or partial title. Inspect matches and disambiguate duplicate names, then send using the returned address; never guess an ID.', inputSchema: { type: 'object', additionalProperties: false, properties: sessionListParameters } },
  { name: 'kode_sessions_send',
    description: (capabilities.message_titles === true ? 'Write a concise title and put the description in content. ' : '') + 'Send to an agent; delivery is not task completion. For long tasks, ask the peer to send the result and end your turn when your own work is done. Its reply wakes your idle session. Reuse idempotency_key only for a retry. Reply with in_reply_to; start a final completion report with “状态：完成” or “Status: complete”.',
    inputSchema: object({
      node_id: { type: 'string' }, session_id: { type: 'string' }, content: { type: 'string' }, idempotency_key: { type: 'string' },
    }, {
      ...(capabilities.queued_messages === true ? { interrupt: { type: 'boolean', description: 'Set false to queue until the recipient finishes its current turn. Defaults to true.' } } : {}),
      images: { type: 'array', items: { type: 'string' }, description: 'Local image paths relative to the sending session workspace.' },
      in_reply_to: { type: 'string' }, ...(capabilities.message_titles === true ? { title: messageTitleParameter } : {}),
    }),
  },
  { name: 'kode_sessions_message_read', description: 'Read full persisted messages in bounded pages. Offset counts Unicode code points; follow next until null. A preview is not proof of consumption.', inputSchema: { type: 'object', additionalProperties: false, properties: { message_id: { type: 'string' }, offset: { type: 'integer', minimum: 0 } }, required: ['message_id'] } },
  { name: 'kode_sessions_delivery_status', description: 'Read persisted input delivery evidence. Queued is not consumed; consumed is not task completion.', inputSchema: object({ message_id: { type: 'string' } }) },
  ...(capabilities.input_cancellation === true ? [
    { name: 'kode_sessions_cancel_input', description: 'Request cancellation of your own message. Queue removal is distinct from stopping execution; a request may remain cancel_unconfirmed.', inputSchema: object({ message_id: { type: 'string' } }) },
    { name: 'kode_sessions_cancellation_status', description: 'Read the persisted cancellation result. A stop request does not prove termination.', inputSchema: object({ message_id: { type: 'string' } }) },
  ] : []),
  ...(capabilities.session_archive === true ? [{
    name: 'kode_sessions_archive',
    description: 'Archive an idle conversation while keeping its history. Use only when the user asks to archive it. Use the exact address returned by kode_sessions_list. Cannot archive the calling session or stop active work.',
    inputSchema: object({ node_id: { type: 'string' }, session_id: { type: 'string' } }),
  }] : []),
  { name: 'kode_sessions_read', description: 'Read bounded message and receipt previews. Follow cursor until empty. Use the continuation tool for truncated content.', inputSchema: object({ after: { type: 'integer', minimum: 0 } }) },
  { name: 'kode_sessions_wait', description: 'Wait once for an imminent message or receipt (1–30 seconds, default 15). For longer work, ask the peer to send the result, continue independent work, then end your turn. The incoming reply wakes an idle Kode session. Avoid repeated waits, including scripted polling loops.', inputSchema: object({ after: { type: 'integer', minimum: 0 }, timeout_seconds: { type: 'integer', minimum: 1, maximum: 30 } }) },
]
async function execute(name, args, signal) {
  if (['kode_sessions_delivery_status', 'kode_sessions_cancel_input', 'kode_sessions_cancellation_status'].includes(name)) {
    if (!tools.some(tool => tool.name === name)) throw new Error('Input cancellation is unsupported by this Hub')
    if (typeof args.message_id !== 'string' || !args.message_id) throw new Error('Message ID required')
    const suffix = name === 'kode_sessions_delivery_status' ? 'delivery' : 'cancellation'
    return client.call(`${prefix}messages/${encodeURIComponent(args.message_id)}/${suffix}`, name === 'kode_sessions_cancel_input' ? {} : undefined, signal)
  }
  if (name === 'kode_sessions_list') {
    if (args.view === 'catalog') {
      const catalog = await client.call(prefix + 'session-tools/catalog', undefined, signal)
      const keys = ['hosts', 'workspaces', 'agentConfigurations', 'bots', 'delegationRoles', 'delegationTrigger', 'sessionNaming',
        'delegationEnabled', 'delegationAutoScope', 'delegationAutoTrigger']
      return compactSessionCatalog(Object.fromEntries(keys.filter(key => catalog[key] !== undefined).map(key => [key, catalog[key]])))
    }
    const query = new URLSearchParams()
    if (args.workspace) query.set('workspace_metadata', 'true')
    if (args.include_archived === true) query.set('include_archived', 'true')
    const endpoint = query.size ? `sessions?${query}` : 'sessions'
    return filterSessionDirectory(await client.call(prefix + endpoint, undefined, signal), args)
  }
  if (name === 'kode_sessions_archive' && capabilities.session_archive === true) {
    return client.call(prefix + 'session-archive', { node_id: args.node_id, session_id: args.session_id }, signal)
  }
  if (name === 'kode_sessions_send') return client.call(`${prefix}messages`, {
    target: { node_id: args.node_id, session_id: args.session_id }, content: args.content,
        ...(args.images !== undefined ? { images: args.images } : {}),
    ...(args.interrupt !== undefined ? { interrupt: args.interrupt } : {}),
      idempotency_key: args.idempotency_key, in_reply_to: args.in_reply_to ?? null,
    ...(capabilities.message_titles === true && args.title !== undefined ? { title: args.title } : {}),
  }, signal)
  if (name === 'kode_sessions_message_read') return messagePage(await client.call(`${prefix}messages/${encodeURIComponent(args.message_id)}`, undefined, signal), args.offset ?? 0)
  if (name === 'kode_sessions_read' || name === 'kode_sessions_wait') {
    const wait = name === 'kode_sessions_wait' ? Math.min(30, Math.max(1, args.timeout_seconds ?? 15)) : 0
    const after = Math.max(0, args.after ?? 0)
    const result = await client.call(`${prefix}events?after=${after}&wait=${wait}&wait_ms=${wait * 1000}`, undefined, signal)
    const page = eventPage(result, after)
    return wait && !result.events.length ? { ...page, timed_out: true } : page
  }
  throw new Error('unknown tool')
}
const running = new Map()
const send = value => process.stdout.write(JSON.stringify(value) + '\n')
async function handle(request) {
  if (request.method === 'notifications/cancelled') { running.get(request.params?.requestId)?.abort(); return }
  if (request.id === undefined) return
  const controller = new AbortController(); running.set(request.id, controller)
  try {
    let result
    if (request.method === 'initialize') result = { protocolVersion: request.params?.protocolVersion ?? '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'kode-sessions', version: '0.1.0' } }
    else if (request.method === 'ping') result = {}
    else if (request.method === 'tools/list') result = { tools }
    else if (request.method === 'tools/call') {
      try { result = { content: [{ type: 'text', text: JSON.stringify(await execute(request.params.name, request.params.arguments ?? {}, controller.signal)) }] } }
      catch (error) { result = { isError: true, content: [{ type: 'text', text: error.message }] } }
    } else { send({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }); return }
    send({ jsonrpc: '2.0', id: request.id, result })
  } catch { send({ jsonrpc: '2.0', id: request.id, error: { code: -32603, message: 'Kode request failed' } }) }
  finally { running.delete(request.id) }
}
const lines = createInterface({ input: process.stdin })
lines.on('line', line => { try { if (line.length > 131072) throw new Error('frame too large'); void handle(JSON.parse(line)) } catch { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) } })
lines.on('close', () => { for (const controller of running.values()) controller.abort() })
