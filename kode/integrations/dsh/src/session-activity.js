import { z } from 'zod'
import { isSessionClear } from './session-clear.js'

const activityKinds = new Set([
  'user/message', 'assistant/message', 'turn/start', 'turn/end', 'tool/call', 'tool/result',
  'request/header', 'plugin:kode/subagent-update',
])

export const emptySessionActivity = () => ({ startedAt: 0, lastActiveAt: 0, turns: [] })

// Receipt and directory modification times change when a cold log is replayed.
export function foldSessionActivity(state, event) {
  if (isSessionClear(event)) return emptySessionActivity()
  if (!activityKinds.has(event.type)) return state
  const at = event.type === 'plugin:kode/subagent-update' ? event.data?.at : event.time ?? event.ts
  if (!Number.isSafeInteger(at) || at <= 0) return state
  const source = event.data?.source?.kind
  const human = event.type === 'user/message' && (source == null || source === 'user')
  return {
    startedAt: state.startedAt ? Math.min(state.startedAt, at) : at,
    lastActiveAt: Math.max(state.lastActiveAt, at),
    turns: human ? [...state.turns.slice(-1), at] : state.turns,
  }
}

export const sessionActivityView = state => ({
  started_at: state.startedAt,
  last_active_at: state.lastActiveAt,
  recent_turn_floor: state.turns[0] ?? 0,
})

const schema = z.object({ startedAt: z.number(), lastActiveAt: z.number(), turns: z.array(z.number()) })
const viewSchema = z.object({ started_at: z.number(), last_active_at: z.number(), recent_turn_floor: z.number() })
export const sessionActivityProjection = {
  key: 'kodeSessionActivity',
  stateVersion: 1,
  stateSchema: schema,
  init: emptySessionActivity,
  apply: foldSessionActivity,
  wire: { viewSchema, view: sessionActivityView },
}
