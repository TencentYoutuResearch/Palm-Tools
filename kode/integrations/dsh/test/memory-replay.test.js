import test from 'node:test'
import assert from 'node:assert/strict'
import { replay } from '../scripts/replay-memory-recall.mjs'

test('replay separates bootstrap coverage, thread deduplication and follow-up injection', async () => {
  const hit = { id: 'one', snippet: 'private', score: 0.9, confidence: 0.9, kind: 'gotcha' }
  const initial = { text: 'bridge timeout', bootstrap: [hit], hits: [hit] }
  const result = await replay([
    { group: 'direct', turns: [initial] },
    { group: 'follow', turns: [initial, { text: 'terminal theme', hits: [hit] }] },
    { group: 'follow', turns: [initial, { text: 'session model', hits: [{ ...hit, id: 'two' }] }] },
    { group: 'negative', turns: [{ text: '收到' }] },
  ])
  assert.equal(result.direct.covered, 1)
  assert.deepEqual(result.direct.reasons, { dedup_bootstrap: 1 })
  assert.equal(result.follow.first, 0)
  assert.equal(result.follow.injected, 1)
  assert.deepEqual(result.follow.reasons, { dedup_seen: 1, injected: 1 })
  assert.deepEqual(result.negative.reasons, { no_task: 1 })
  assert.doesNotMatch(JSON.stringify(result), /private|timeout|theme/)
})
