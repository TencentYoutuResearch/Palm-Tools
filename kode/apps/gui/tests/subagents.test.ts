import assert from 'node:assert/strict'
import test from 'node:test'

import type { ChildSession } from '../src/lib/subagents.ts'
import {
  childSessionsOf,
  entryElapsed,
  formatSubagentElapsed,
  reportOf,
  subagentEntries,
  subagentsFromEvents,
  visibleChildSessions,
} from '../src/lib/subagents.ts'

test('direct child sessions and CLI subagents preserve distinct types without duplicates, running first', () => {
  const parent = { id: 1, title: 'Main', status: 'busy' }
  const sessions = [
    parent,
    { id: 2, title: 'Helper', status: 'idle', parent_session_id: 1, child_kind: 'helper' },
    { id: 3, title: 'Watch run', status: 'running', parent_session_id: 1, child_kind: 'watch' },
    { id: 4, title: 'Grandchild', status: 'busy', parent_session_id: 3, child_kind: 'subtask' },
    { id: 5, title: 'Needs approval', status: 'idle', attention: { kind: 'approval' }, parent_session_id: 1, child_kind: 'subtask' },
  ]
  const children = childSessionsOf(parent, sessions)
  assert.deepEqual(children.map((row) => row.id), [2, 3, 5])
  const entries = subagentEntries(children, [
    { id: 'tu_1', title: 'Trace rewards', status: 'working', kind: 'Explore', started_at: 1000 },
    { id: 'dup', title: 'Same as helper', status: 'completed', child_session_id: 2 },
  ])
  assert.deepEqual(entries.map((row) => [row.key, row.type, row.status]), [
    ['session:3', 'session', 'working'],
    ['session:5', 'session', 'waiting'],
    ['agent:tu_1', 'subagent', 'working'],
    ['session:2', 'session', 'completed'],
  ])
  assert.equal(entries[0].kind, 'watch')
  // The grandchild belongs to the watch run's own pill.
  assert.deepEqual(childSessionsOf(sessions[2], sessions).map((row) => row.id), [4])
})

test('elapsed time ticks for running entries and freezes for finished ones', () => {
  assert.equal(formatSubagentElapsed(306_000), '5m 6s')
  assert.equal(formatSubagentElapsed(3_700_000), '1h 1m')
  const [running] = subagentEntries([], [{ id: 'a', title: 'A', status: 'working', started_at: 1_000 }])
  assert.equal(entryElapsed(running, 43_000), '42s')
  const [done] = subagentEntries([], [{ id: 'b', title: 'B', status: 'completed', started_at: 1_000, updated_at: 6_000 }])
  assert.equal(entryElapsed(done, 99_000), '5s')
  const [unknown] = subagentEntries([{ id: 3, title: 'C', status: 'idle', parent_session_id: 1 }])
  assert.equal(entryElapsed(unknown, 99_000), '—', 'no real activity is not a zero-second duration')
  const [finished] = subagentEntries([{ id: 4, title: 'D', status: 'idle', parent_session_id: 1, child_started_at: 1_000 }])
  assert.equal(entryElapsed(finished, 99_000), '—', 'a start without a last activity cannot be timed')
  const [measured] = subagentEntries([{ id: 5, title: 'E', status: 'idle', parent_session_id: 1, child_started_at: 1_000, child_last_active_at: 6_000 }])
  assert.equal(entryElapsed(measured, 99_000), '5s')
})

test('visible child sessions share the archive filter, turn floor and running exemption', () => {
  const children: ChildSession[] = [
    { id: 2, title: 'Old', status: 'idle', parent_session_id: 1, child_started_at: 900, child_last_active_at: 1500, child_recent_floor: 2000 },
    { id: 3, title: 'Prev', status: 'idle', parent_session_id: 1, child_started_at: 2100, child_last_active_at: 2500, child_recent_floor: 2000 },
    { id: 4, title: 'Archived', status: 'idle', parent_session_id: 1, child_started_at: 3300, child_recent_floor: 2000, child_archived: true },
    { id: 5, title: 'Running', status: 'busy', parent_session_id: 1, child_started_at: 800, child_recent_floor: 2000 },
    { id: 6, title: 'No activity', status: 'idle', parent_session_id: 1, child_recent_floor: 2000 },
  ]
  assert.deepEqual(visibleChildSessions(children).map((row) => row.id), [3, 5, 6], 'archived and older children stay out of the dock')
  assert.deepEqual(visibleChildSessions(children.map((row) => ({ ...row, child_recent_floor: undefined }))).map((row) => row.id), [2, 3, 5, 6], 'no turn boundary is conservative')
})

test('local sessions derive subagents from annotated Task calls', () => {
  const records = subagentsFromEvents([
    { type: 'tool_use', ts: 10, payload: { id: 'tu', tool: 'Task', status: 'running', subagent: { title: 'Audit', kind: 'agent', prompt: 'Audit it', model: 'haiku' } } },
    { type: 'tool_use', ts: 11, payload: { id: 'other', tool: 'Read', status: 'running' } },
    { type: 'tool_use', ts: 20, payload: { id: 'tu', output_preview: 'Async agent launched', status: 'ok' } },
  ])
  assert.deepEqual(records.map((row) => [row.id, row.status, row.prompt, row.model]), [['tu', 'working', 'Audit it', 'haiku']])
  const finished = subagentsFromEvents([
    { type: 'tool_use', ts: 10, payload: { id: 'tu', tool: 'Task', status: 'running', subagent: { title: 'Audit' } } },
    { type: 'tool_use', ts: 30, payload: { id: 'tu', output_preview: 'Done\n\nNo issues', status: 'ok', subagent: { status: 'completed' } } },
  ])
  assert.equal(finished[0].status, 'completed')
  assert.equal(finished[0].output, 'Done\n\nNo issues')
})

test('Kode reports are recognised only on user messages', () => {
  assert.deepEqual(reportOf({ role: 'user', report: { kind: 'watch', title: '关注 · X', body: '结论' } }), { kind: 'watch', title: '关注 · X', body: '结论' })
  assert.equal(reportOf({ role: 'assistant', report: { title: 'x' } }), null)
  assert.equal(reportOf({ role: 'user', text: 'hi' }), null)
})
