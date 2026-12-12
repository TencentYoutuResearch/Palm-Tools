import { isSessionClear } from './session-clear.js'
/** Read-only observations of children owned by native Agents. */
import { randomUUID } from 'node:crypto'
import { z } from 'zod'

// A replayed observation cannot establish that its original connection is still live.
const activityEpoch = randomUUID()
export const isActiveSubagent = status => status === 'running' || status === 'awaiting'

export function subagentStatus(value) {
  const status = typeof value === 'string' ? value : value?.state ?? value?.status
  if (['running', 'pendingInit', 'pending_init', 'in_progress', 'inProgress', 'working'].includes(status)) return 'running'
  if (['awaiting', 'waitingForApproval', 'waitingForInput'].includes(status)) return 'awaiting'
  if (['completed', 'done'].includes(status)) return 'completed'
  if (['failed', 'errored', 'error'].includes(status)) return 'failed'
  if (['cancelled', 'killed', 'stopped', 'interrupted', 'shutdown'].includes(status)) return 'cancelled'
  if (status === 'idle') return 'idle'
  if (['notFound', 'disconnected'].includes(status)) return 'disconnected'
  return 'unknown'
}
export function acpSubagents(update) {
  if (update.sessionUpdate === 'subagent_spawned') return [{ id: update.subagentSessionId, name: update.name, task: update.task ?? update.prompt, status: 'running' }]
  if (update.sessionUpdate === 'subagent_state_update') return [{ id: update.subagentSessionId, status: subagentStatus(update.state) }]
  if (update.sessionUpdate === 'subagent_update') return [{ id: update.sessionId, name: update.title, task: update.description, ...(update.state ? { status: subagentStatus(update.state) } : {}) }]
  const team = update._meta?.['codebuddy.ai/teamUpdate']
  return (Array.isArray(team?.members) ? team.members : []).map(member => ({ id: member.sessionId ?? member.taskId ?? `member:${member.name}`, member: member.name, name: member.name, task: member.description, status: subagentStatus(member.status), model: member.model }))
}
export function codexSubagents(item) {
  if (item?.type !== 'collabAgentToolCall') return []
  return [...new Set([...(item.receiverThreadIds ?? []), ...Object.keys(item.agentsStates ?? {})])].map(id => {
    const state = item.agentsStates?.[id]
    const status = state ? subagentStatus(state.status) : undefined
    const stopped = item.tool === 'closeAgent' && item.status === 'completed' && !['completed', 'failed', 'cancelled', 'disconnected'].includes(status)
    return { id, ...(item.tool === 'spawnAgent' ? { task: item.prompt, model: item.model } : {}),
      ...(stopped ? { status: 'cancelled' } : status ? { status } : item.tool === 'spawnAgent' ? { status: 'running' } : {}),
      ...(state ? { text: state.message } : {}) }
  })
}
// Claude Code / tclaude / Cursor run in-process children through these tools.
export const isSubagentTool = name => typeof name === 'string' && ['Task', 'Agent', 'task', 'agent', 'invoke_subagent'].includes(name.split('__').at(-1))
/** Launch metadata of a `Task` / `Agent` call: `{title, kind, model?, prompt?}`. */
export function subagentToolMeta(name, input) {
  if (!isSubagentTool(name)) return
  let args = input
  if (typeof args === 'string') { try { args = JSON.parse(args) } catch { args = {} } }
  const text = key => typeof args?.[key] === 'string' && args[key].trim() ? args[key].trim() : undefined
  const prompt = text('prompt')
  return { title: (text('description') ?? text('name') ?? prompt?.split('\n')[0] ?? 'Subagent').slice(0, 200), kind: text('subagent_type') ?? 'agent',
    ...(text('model') ? { model: text('model') } : {}), ...(prompt ? { prompt: prompt.slice(0, 4096) } : {}) }
}
const asyncLaunch = text => /Async agent launched|async_launched/.test(text)
/** ACP `Task` / `Agent` tool calls (claude-agent-acp without AIR) as children; `calls` remembers their ids. */
export function acpTaskSubagents(update, calls) {
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate) || typeof update.toolCallId !== 'string') return []
  const name = update._meta?.claudeCode?.toolName ?? update.title
  if (!calls.has(update.toolCallId) && !isSubagentTool(name)) return []
  calls.add(update.toolCallId)
  const meta = update.rawInput ? subagentToolMeta('Task', update.rawInput) : undefined
  const text = (update.content ?? []).map(part => part?.content?.type === 'text' ? part.content.text : '').filter(Boolean).join('\n')
    || (typeof update.rawOutput === 'string' ? update.rawOutput : '')
  const status = update.status === 'failed' ? 'failed' : update.status === 'completed' ? (asyncLaunch(text) ? 'running' : 'completed') : update.sessionUpdate === 'tool_call' ? 'running' : undefined
  return [{ id: update.toolCallId, ...(meta ? { name: meta.title, task: meta.prompt, model: meta.model } : {}), ...(status ? { status } : {}), ...(text && !asyncLaunch(text) ? { text } : {}) }]
}
export function nativeSubagentRecord(update) {
  if (typeof update.id !== 'string' || !update.id || update.id.length > 512) return
  const record = { id: update.id }
  const limits = { name: 200, task: 4096, model: 200, status: 32, text: 32768, delta: 32768 }
  for (const [key, limit] of Object.entries(limits)) {
    if (typeof update[key] === 'string') record[key] = update[key].slice(0, limit)
  }
  if (isActiveSubagent(record.status)) {
    if (update.replay) record.status = 'disconnected'
    else record.activityEpoch = activityEpoch
  }
  return record
}
const childSchema = z.object({ id: z.string(), name: z.string().optional(), task: z.string().optional(), model: z.string().optional(), status: z.string(), output: z.string(), activityEpoch: z.string().optional(), startedAt: z.number().optional(), updatedAt: z.number().optional(), startSeq: z.number().optional(), seq: z.number().optional() })
const stateSchema = z.record(z.string(), childSchema)
export function foldNativeSubagent(state, update) {
  const previous = state[update.id] ?? { id: update.id, status: 'unknown', output: '' }
  const next = { ...previous }
  for (const [key, limit] of [['name', 200], ['task', 4096], ['model', 200], ['status', 32]]) {
    if (typeof update[key] === 'string' && update[key]) next[key] = update[key].slice(0, limit)
  }
  if (typeof update.status === 'string' && update.status) {
    // The Host forwards this state as lossless JSON. Omit absent epochs.
    if (isActiveSubagent(next.status) && typeof update.activityEpoch === 'string') next.activityEpoch = update.activityEpoch
    else delete next.activityEpoch
  }
  if (Number.isFinite(update.at)) { next.startedAt ??= update.at; next.updatedAt = update.at }
  if (Number.isFinite(update.seq)) { next.startSeq ??= update.seq; next.seq = update.seq }
  if (typeof update.text === 'string') next.output = update.text.slice(-32768)
  if (typeof update.delta === 'string') next.output = (next.output + update.delta).slice(-32768)
  const entries = Object.entries({ ...state, [update.id]: next }).slice(-256)
  return Object.fromEntries(entries)
}
export const nativeSubagentsProjection = {
  key: 'kodeNativeSubagents', stateVersion: 3, stateSchema, init: () => ({}),
  apply: (state, event) => isSessionClear(event) ? {} : event.type === 'plugin:kode/subagent-update'
    ? foldNativeSubagent(state, { ...event.data, seq: event.seq }) : state,
  wire: { viewSchema: stateSchema, view: state => Object.fromEntries(Object.entries(state).map(([id, child]) =>
    [id, isActiveSubagent(child.status) && child.activityEpoch !== activityEpoch ? { ...child, status: 'disconnected' } : child])) },
}

const standardStatus = { running: 'working', unknown: 'working', awaiting: 'waiting', idle: 'waiting', completed: 'completed', failed: 'failed', cancelled: 'failed', disconnected: 'failed' }
/** A child as every Kode client reads it:
 *  `{id, title, status: working|completed|failed|waiting, kind, model, started_at, updated_at, prompt, output}`. */
export function standardSubagent(child, kind = 'agent') {
  return { id: child.id, title: child.name || child.task?.split('\n')[0]?.slice(0, 120) || 'Subagent', status: standardStatus[child.status] ?? 'working', kind,
    ...(child.model ? { model: child.model } : {}), ...(child.startedAt ? { started_at: child.startedAt } : {}), ...(child.updatedAt ? { updated_at: child.updatedAt } : {}),
    ...(Number.isFinite(child.startSeq) ? { start_seq: child.startSeq } : {}), ...(Number.isFinite(child.seq) ? { seq: child.seq } : {}),
    ...(child.task ? { prompt: child.task } : {}), ...(child.output ? { output: child.output.slice(-8192) } : {}) }
}
/** The children of one dsh session, from its log: native observations plus `Task` / `Agent` calls. */
export function sessionSubagents(events, { live = false } = {}) {
  let state = {}
  const calls = new Map()
  for (const event of events ?? []) {
    const at = Number.isFinite(event.time) ? event.time : Number.isFinite(event.ts) ? event.ts : undefined
    if (isSessionClear(event)) { state = {}; calls.clear() }
    else if (event.type === 'plugin:kode/subagent-update' && event.data?.id) state = foldNativeSubagent(state, { at, seq: event.seq, ...event.data })
    else if (event.type === 'tool/call' && isSubagentTool(event.data?.name)) {
      const meta = subagentToolMeta(event.data.name, event.data.arguments)
      calls.set(event.data.callId, meta.kind)
      // Only a turn still running can own an unfinished call.
      state = foldNativeSubagent(state, { id: event.data.callId, name: meta.title, task: meta.prompt, model: meta.model, status: 'running', at, seq: event.seq, ...(live ? { activityEpoch } : {}) })
    } else if (event.type === 'tool/result') {
      const id = event.data?.message?.toolCallId ?? event.data?.message?.source?.callId
      if (!calls.has(id)) continue
      const text = (event.data.message?.content ?? []).filter(part => part.type === 'text').map(part => part.text).join('\n')
      const failed = event.data.message?.isError || event.data.isError
      state = foldNativeSubagent(state, { id, status: failed ? 'failed' : asyncLaunch(text) ? 'running' : 'completed', ...(asyncLaunch(text) ? {} : { text }), at, seq: event.seq })
    }
  }
  const view = nativeSubagentsProjection.wire.view(state)
  return Object.values(view).slice(-64).map(child => standardSubagent(child, calls.get(child.id) ?? 'agent'))
}
