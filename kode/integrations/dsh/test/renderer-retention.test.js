import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const retain = vm.runInNewContext(source.slice(source.indexOf('  const historySizes'), source.indexOf('  const filePreviewTab')) + '\nretainConversation')

test('history drops superseded snapshots, retaining committed text and other sessions of work', () => {
  const rows = Array.from({ length: 1000 }, (_, seq) => ({ seq, type: 'message', payload: { id: seq % 2, streaming: true } }))
  rows.push({ seq: 1000, type: 'message', payload: { id: 0, streaming: false, text: 'done' } })
  assert.deepEqual(Array.from(retain(rows), row => row.seq), [999, 1000])
  assert.equal(rows.length, 1001)
})

test('tool history is limited by both count and memory while retaining the newest event', () => {
  const rows = Array.from({ length: 2000 }, (_, seq) => ({ seq, type: 'tool_use', payload: { output: 'x'.repeat(512) } }))
  assert.equal(retain(rows).length, 1200)
  assert.equal(retain(rows, 1200, 2500).length, 2)
  assert.equal(retain(rows, 1200, 1)[0], rows.at(-1))
})
