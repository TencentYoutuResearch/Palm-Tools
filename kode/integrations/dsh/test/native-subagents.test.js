import test from 'node:test'
import assert from 'node:assert/strict'
import { acpSubagents, codexSubagents, foldNativeSubagent, nativeSubagentRecord, nativeSubagentsProjection, subagentStatus } from '../src/native-subagents.js'

test('native child statuses follow execution evidence and tolerate new states', () => {
  assert.equal(subagentStatus('idle'), 'idle')
  assert.equal(subagentStatus('pendingInit'), 'running')
  assert.equal(subagentStatus('completed'), 'completed')
  assert.equal(subagentStatus('errored'), 'failed')
  assert.equal(subagentStatus('notFound'), 'disconnected')
  assert.equal(subagentStatus('future-status'), 'unknown')
})
test('Claude AIR, ACP draft, CodeBuddy teams and Codex preserve distinct child identities', () => {
  assert.equal(acpSubagents({ sessionUpdate: 'subagent_spawned', subagentSessionId: 'claude-child', name: 'Verifier' })[0].status, 'running')
  assert.equal(acpSubagents({ sessionUpdate: 'subagent_update', sessionId: 'draft-child', state: { state: 'completed' } })[0].status, 'completed')
  assert.equal(acpSubagents({ _meta: { 'codebuddy.ai/teamUpdate': { members: [{ sessionId: 'buddy-child', name: 'Reviewer', status: 'idle' }] } } })[0].status, 'idle')
  const [child] = codexSubagents({ type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiverThreadIds: ['codex-child'], agentsStates: { 'codex-child': { status: 'running' } } })
  assert.equal(child.status, 'running', 'a successful spawn does not mean the child completed')
  assert.equal(codexSubagents({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', receiverThreadIds: ['codex-child'] })[0].status, 'cancelled')
  assert.equal(codexSubagents({ type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', agentsStates: { 'codex-child': { status: 'idle' } } })[0].status, 'cancelled')
  assert.deepEqual(codexSubagents({ type: 'commandExecution' }), [])
})
test('child projection bounds output, retains running state across deltas, and restores from persisted observations', () => {
  let state = foldNativeSubagent({}, { id: 'child', name: 'Reviewer', status: 'running', delta: 'first' })
  state = foldNativeSubagent(state, { id: 'child', delta: ' second' })
  assert.equal(state.child.output, 'first second')
  assert.equal(state.child.status, 'running')
  state = foldNativeSubagent(state, { id: 'child', text: 'x'.repeat(40000), status: 'completed' })
  assert.equal(state.child.output.length, 32768)
  assert.equal(state.child.status, 'completed')
  assert.deepEqual(nativeSubagentRecord({ id: 'child', delta: 'text', unrecognized: 'ignored' }), { id: 'child', delta: 'text' })
  assert.equal(nativeSubagentRecord({ id: '' }), undefined)
})

test('only live parent connections project active child status after a restart or history replay', () => {
  const records = [
    { id: 'old', status: 'running', delta: 'Retained output' },
    nativeSubagentRecord({ id: 'replayed', status: 'running', replay: true }),
    nativeSubagentRecord({ id: 'live', status: 'awaiting' }),
  ]
  const state = records.reduce(foldNativeSubagent, {})
  const view = nativeSubagentsProjection.wire.view(state)
  assert.equal(view.old.status, 'disconnected')
  assert.equal(view.old.output, 'Retained output')
  assert.equal(view.replayed.status, 'disconnected')
  assert.equal(view.live.status, 'awaiting')
  const stopped = foldNativeSubagent(state, nativeSubagentRecord({ id: 'live', status: 'cancelled' }))
  assert.equal(nativeSubagentsProjection.wire.view(stopped).live.status, 'cancelled')
})

test('replayed and stopped child observations survive the session summary JSON round trip', () => {
  const records = [
    { id: 'historical', status: 'running' },
    nativeSubagentRecord({ id: 'live', status: 'running' }),
    nativeSubagentRecord({ id: 'live', status: 'completed' }),
  ]
  const state = records.reduce(foldNativeSubagent, nativeSubagentsProjection.init())
  const summary = { projections: { values: { kodeNativeSubagents: nativeSubagentsProjection.wire.view(state) } } }
  assert.deepEqual(JSON.parse(JSON.stringify(summary)), summary)
})

test('Claude Task and Agent calls become standard child records with prompt, model and output', async () => {
  const { acpTaskSubagents, sessionSubagents, subagentToolMeta } = await import('../src/native-subagents.js')
  assert.deepEqual(subagentToolMeta('Task', '{"description":"Trace audio","prompt":"Find the delay","subagent_type":"Explore","model":"haiku"}'),
    { title: 'Trace audio', kind: 'Explore', model: 'haiku', prompt: 'Find the delay' })
  assert.equal(subagentToolMeta('Read', {}), undefined)
  const calls = new Set()
  const [started] = acpTaskSubagents({ sessionUpdate: 'tool_call', toolCallId: 'tu-1', _meta: { claudeCode: { toolName: 'Task' } }, rawInput: { description: 'Audit', prompt: 'Audit it' } }, calls)
  assert.deepEqual(started, { id: 'tu-1', name: 'Audit', task: 'Audit it', model: undefined, status: 'running' })
  const [done] = acpTaskSubagents({ sessionUpdate: 'tool_call_update', toolCallId: 'tu-1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'All good' } }] }, calls)
  assert.equal(done.status, 'completed')
  assert.equal(done.text, 'All good')
  assert.deepEqual(acpTaskSubagents({ sessionUpdate: 'tool_call', toolCallId: 'other', _meta: { claudeCode: { toolName: 'Bash' } } }, calls), [])
  const [background] = acpTaskSubagents({ sessionUpdate: 'tool_call_update', toolCallId: 'tu-1', status: 'completed', rawOutput: 'Async agent launched successfully' }, calls)
  assert.equal(background.status, 'running', 'a background launch is still working')

  const events = [
    { seq: 1, time: 1000, type: 'tool/call', data: { callId: 'call-a', name: 'Agent', arguments: '{"description":"Trace rewards","prompt":"Why?","model":"sonnet"}' } },
    { seq: 2, time: 4000, type: 'tool/result', data: { message: { toolCallId: 'call-a', content: [{ type: 'text', text: 'Because.' }] } } },
    { seq: 3, time: 5000, type: 'plugin:kode/subagent-update', data: { id: 'codex-child', name: 'Reviewer', task: 'Review', status: 'completed', text: 'LGTM', at: 5000 } },
    { seq: 4, time: 6000, type: 'tool/call', data: { callId: 'call-b', name: 'Task', arguments: '{"description":"Still going"}' } },
  ]
  const records = sessionSubagents(events, { live: true })
  assert.deepEqual(records.map(row => [row.id, row.title, row.status]), [['call-a', 'Trace rewards', 'completed'], ['codex-child', 'Reviewer', 'completed'], ['call-b', 'Still going', 'working']])
  assert.deepEqual({ model: records[0].model, prompt: records[0].prompt, output: records[0].output, started: records[0].started_at, updated: records[0].updated_at }, { model: 'sonnet', prompt: 'Why?', output: 'Because.', started: 1000, updated: 4000 })
  assert.equal(sessionSubagents(events)[2].status, 'failed', 'an unfinished call of a stopped session is not shown as running')
})

test('child projection anchors each child at the turn/start seq of its first observation', async () => {
  const { nativeSubagentsProjection, standardSubagent } = await import('../src/native-subagents.js')
  assert.equal(nativeSubagentsProjection.stateVersion, 3)
  let state = nativeSubagentsProjection.apply({}, { type: 'plugin:kode/subagent-update', seq: 12, data: { id: 'a', status: 'running', at: 1000 } })
  state = nativeSubagentsProjection.apply(state, { type: 'plugin:kode/subagent-update', seq: 40, data: { id: 'a', status: 'completed', at: 2000 } })
  assert.equal(state.a.startSeq, 12, 'the first observation names the owning turn')
  assert.equal(state.a.seq, 40)
  assert.equal(state.a.startedAt, 1000)
  assert.equal(state.a.updatedAt, 2000)
  assert.equal(standardSubagent(state.a).start_seq, 12)
  assert.equal(standardSubagent({ id: 'legacy', status: 'idle', output: '' }).start_seq, undefined)
})
