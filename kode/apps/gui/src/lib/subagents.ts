/**
 * Child agents of a session: sessions it started (helpers, board tasks, watch
 * runs — each a full session with `parent_session_id`) and children its Agent
 * runs in-process (`subagents`: Claude Task/Agent, Codex collab agents, ACP
 * subagents). Pure helpers shared by the device pill and its tests.
 */

export type SubagentStatus = 'working' | 'completed' | 'failed' | 'waiting'
export type SubagentRecord = {
  id: string
  title: string
  status: SubagentStatus
  kind?: string
  model?: string
  started_at?: number
  updated_at?: number
  prompt?: string
  output?: string
  child_session_id?: number | null
}
export type ChildSession = {
  id: number
  title: string | null
  status: string
  attention?: unknown
  started_at?: number
  updated_at?: number
  parent_session_id?: number | null
  child_kind?: string | null
}
export type SubagentEntry = {
  key: string
  type: 'session' | 'subagent'
  title: string
  kind: string
  status: SubagentStatus
  model?: string
  startedAt?: number
  updatedAt?: number
  prompt?: string
  output?: string
  childSessionId?: number
}

const STATUSES: SubagentStatus[] = ['working', 'completed', 'failed', 'waiting']
export const isActiveEntry = (entry: { status: SubagentStatus }) => entry.status === 'working' || entry.status === 'waiting'

export function childSessionsOf<T extends ChildSession>(parent: { id: number }, sessions: T[]): T[] {
  return sessions.filter((row) => row.parent_session_id != null && row.parent_session_id === parent.id && row.id !== parent.id)
}

function sessionStatus(row: ChildSession): SubagentStatus {
  if (row.status === 'busy' || row.status === 'starting' || row.status === 'running' || row.status === 'working') return 'working'
  if (row.attention || row.status === 'waiting' || row.status === 'awaiting') return 'waiting'
  if (row.status === 'failed' || row.status === 'error') return 'failed'
  return 'completed'
}

/** Direct child sessions plus CLI subagents, without duplicates; running first. */
export function subagentEntries(childSessions: ChildSession[], subagents: SubagentRecord[] = []): SubagentEntry[] {
  const sessionIds = new Set(childSessions.map((row) => row.id))
  const rows: SubagentEntry[] = [
    ...childSessions.map((row): SubagentEntry => ({
      key: `session:${row.id}`,
      type: 'session',
      title: row.title?.trim() || `#${row.id}`,
      kind: row.child_kind || 'helper',
      status: sessionStatus(row),
      startedAt: row.started_at,
      updatedAt: row.updated_at,
      childSessionId: row.id,
    })),
    ...subagents
      .filter((child) => child?.id && !(child.child_session_id != null && sessionIds.has(child.child_session_id)))
      .map((child): SubagentEntry => ({
        key: `agent:${child.id}`,
        type: child.child_session_id != null ? 'session' : 'subagent',
        title: child.title || 'Agent',
        kind: child.kind || 'agent',
        status: STATUSES.includes(child.status) ? child.status : 'working',
        model: child.model,
        startedAt: child.started_at,
        updatedAt: child.updated_at,
        prompt: child.prompt,
        output: child.output,
        childSessionId: child.child_session_id ?? undefined,
      })),
  ]
  return [...rows.filter(isActiveEntry), ...rows.filter((entry) => !isActiveEntry(entry))]
}

export function formatSubagentElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${seconds}s` : `${seconds}s`
}

export function entryElapsed(entry: SubagentEntry, now: number): string {
  if (!Number.isFinite(entry.startedAt)) return ''
  const end = isActiveEntry(entry) ? now : Number.isFinite(entry.updatedAt) ? entry.updatedAt! : now
  return formatSubagentElapsed(end - entry.startedAt!)
}

type ToolEvent = { type: string; ts: number; payload: Record<string, any> }

/**
 * In-process subagents from a session's own `tool_use` events, for sessions
 * whose DTO does not carry `subagents` (local ACP sessions). The bridge
 * annotates each `Task` / `Agent` start with `subagent`.
 */
export function subagentsFromEvents(events: ToolEvent[]): SubagentRecord[] {
  const records = new Map<string, SubagentRecord>()
  for (const event of events) {
    if (event.type !== 'tool_use') continue
    const p = event.payload ?? {}
    const id = typeof p.id === 'string' ? p.id : ''
    if (!id) continue
    const meta = p.subagent && typeof p.subagent === 'object' ? p.subagent : null
    let record = records.get(id)
    if (!record) {
      if (!meta) continue
      record = { id, title: meta.title || meta.summary || 'Agent', status: 'working', kind: meta.kind || 'agent', started_at: event.ts, updated_at: event.ts }
      records.set(id, record)
    }
    if (meta?.model) record.model = meta.model
    if (meta?.prompt) record.prompt = meta.prompt
    const output = typeof p.output_preview === 'string' ? p.output_preview : typeof p.output === 'string' ? p.output : ''
    const launched = /Async agent launched|async_launched/.test(output)
    if (output.trim() && !launched) record.output = output
    if (meta?.status) record.status = meta.status === 'failed' ? 'failed' : meta.status === 'working' ? 'working' : 'completed'
    else if (p.status === 'error') record.status = 'failed'
    else if (p.status === 'ok' && !launched) record.status = 'completed'
    record.updated_at = event.ts
  }
  return [...records.values()]
}

/** A Kode report (watch result, task update, child conclusion) on a user message. */
export function reportOf(payload: Record<string, any>): { title: string; body: string; kind: string } | null {
  const report = payload?.role === 'user' ? payload.report : null
  if (!report || typeof report !== 'object') return null
  return { title: String(report.title ?? ''), body: String(report.body ?? ''), kind: String(report.kind ?? 'system') }
}
