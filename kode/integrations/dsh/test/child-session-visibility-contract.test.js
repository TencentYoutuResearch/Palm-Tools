import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('persisted child links survive missing activity with a recent-turn floor', async () => {
  const source = await readFile(new URL('../src/agent-client/subagents-pill.js', import.meta.url), 'utf8')
  const project = runInNewContext(
    source.slice(0, source.indexOf('  /** Children of')) + '\nvisibleSubagentEntries',
  )
  const entries = project({
    childSessions: [
      { id: 1, parent_session_id: 10, status: 'exited' },
      { id: 2, parent_session_id: 10, status: 'exited', child_archived: true },
      { id: 3, parent_session_id: 10, status: 'exited', child_last_active_at: 10 },
      { id: 4, parent_session_id: 10, status: 'exited', child_last_active_at: 30 },
    ],
    subagents: [{ id: 'untimed-cli', status: 'completed' }],
    turnFloor: 20,
  })
  assert.deepEqual(Array.from(entries, entry => entry.id), [1, 4])
})
