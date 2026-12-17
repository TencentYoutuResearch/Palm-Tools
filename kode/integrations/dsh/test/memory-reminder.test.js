import test from 'node:test'
import assert from 'node:assert/strict'
import { requestsMemory, compactBoundary, appendMemoryReminder, missedProposal } from '../src/memory-prompt.js'

test('compact boundaries arm a single private reminder even with an explicit request', () => {
  for (const event of [{ method: 'compact_boundary' }, { method: 'thread/compacted' },
    { method: 'item/completed', params: { item: { type: 'contextCompaction' } } },
    { method: 'item/completed', params: { item: { kind: 'think', title: 'Compact conversation' } } }])
    assert.ok(compactBoundary(event))
  const input = []
  appendMemoryReminder(input, false, false)
  appendMemoryReminder(input, false, true)
  assert.equal(input.length, 1)
  assert.deepEqual(input[0].annotations.audience, ['assistant'])
  assert.match(input[0].text, /memory_search.*memory_propose.*MEMORY.md/)
})

test('guard only follows explicit human requests missing a proposal in this turn', () => {
  const request = (text, kind = 'human') => requestsMemory([{ source: { kind }, content: [{ type: 'text', text }] }])
  for (const text of ['记住', '以后都', '这是规范', 'Remember this']) assert.ok(request(text))
  assert.equal(request('remember', 'agent-message'), false)
  assert.equal(missedProposal(request('continue'), []), false)
  assert.ok(missedProposal(request('记住'), []))
  for (const data of [{ name: 'memory_propose' }, { name: 'mcp__kode__memory_propose' },
    { name: 'kode_native_mcpToolCall', arguments: '{"tool":"memory_propose"}' }])
    assert.equal(missedProposal(true, [{ type: 'tool/call', data }]), false)
})
