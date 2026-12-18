import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { memoryEvent, requestsMemory } from '../src/memory-prompt.js'

test('DSH and Codex guard triggers stay in sync', async () => {
  const rust = await readFile(new URL('../../../crates/kode-memory/src/codex_hook.rs', import.meta.url), 'utf8')
  const markers = rust.split('const MEMORY_TRIGGER_MARKERS:')[1].split('= &[')[1].split('];')[0]
  const words = Array.from(markers.matchAll(/"([^"]+)"/g), match => match[1])
  assert.ok(words.length >= 13)
  for (const text of words) {
    assert.equal(requestsMemory([{ source: { kind: 'user' }, content: [{ type: 'text', text }] }]), true, text)
  }
})

test('runtime metrics append independent records to the configured vault', async t => {
  const root = await mkdtemp(join(tmpdir(), 'memory-events-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, '.kode'))
  for (const kind of ['guard_eval', 'auto_recall', 'propose_skip']) {
    await memoryEvent(kind, 'fixture', { trigger: true }, root)
  }
  const lines = await readFile(join(root, '.kode', 'metrics.jsonl'), 'utf8')
  assert.deepEqual(lines.trim().split('\n').map(line => JSON.parse(line).kind), ['guard_eval', 'auto_recall', 'propose_skip'])
})
