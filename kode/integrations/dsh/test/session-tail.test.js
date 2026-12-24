import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { constants, zstdCompressSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionTailStore } from '../src/session-tail.js'

const header = id => ({ type: 'session', version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0 })
const event = (seq, text = `message ${seq}`) => ({
  type: 'user/message', seq, time: seq + 1,
  data: { id: `message-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
})
const frame = value => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`), {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
})
const frames = (id, events) => Buffer.concat([frame(header(id)), ...events.map(frame)])

async function fixture(t, id, events) {
  const root = await mkdtemp(join(tmpdir(), 'kode-tail-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'session.v4.jsonl.zstd')
  await writeFile(path, frames(id, events))
  return { path, snapshot: () => ({ header: header(id), location: { kind: 'jsonl', path } }) }
}

test('oversized zstd histories retain only a bounded contiguous tail window', async t => {
  const events = Array.from({ length: 600 }, (_, seq) => event(seq, `payload ${seq} ${'x'.repeat(4096)}`))
  const { path, snapshot } = await fixture(t, 'bounded', events)
  const store = new SessionTailStore({
    maxEvents: 8, maxBytes: 32 * 1024, maxLineBytes: 32 * 1024,
    compressedInitialBytes: 4096, compressedMaxBytes: 128 * 1024, cacheMaxBytes: 64 * 1024,
  })
  const observed = await store.read('bounded', snapshot())
  assert.equal(observed.persistedEventCount, events.length)
  assert.equal(observed.events.at(-1).seq, events.length - 1)
  assert.ok(observed.events.length > 1 && observed.events.length <= 8)
  assert.ok(observed.events[0].seq > 0, 'the read must not retain the whole history')
  assert.equal(observed.events[0].seq, observed.tailStartSeq)
  assert.equal(observed.tail.retainedBytes <= 32 * 1024, true)
  assert.equal(observed.tail.mode, 'tail')
  assert.ok(observed.tail.bytesRead <= 128 * 1024)
  for (let i = 1; i < observed.events.length; i++) {
    assert.equal(observed.events[i].seq, observed.events[i - 1].seq + 1)
  }
  assert.match(observed.events.at(-1).data.content[0].text, /payload 599/)
  assert.equal(observed.header.id, 'bounded')
})

test('appended zstd frames advance the tail incrementally and cached repeats stay free', async t => {
  const events = Array.from({ length: 40 }, (_, seq) => event(seq))
  const { path, snapshot } = await fixture(t, 'incremental', events)
  const store = new SessionTailStore({ maxEvents: 10, maxBytes: 64 * 1024, compressedMaxBytes: 64 * 1024 })
  const first = await store.read('incremental', snapshot())
  assert.deepEqual(first.events.map(row => row.seq), [30, 31, 32, 33, 34, 35, 36, 37, 38, 39])

  const appended = Buffer.concat([40, 41, 42].map(seq => frame(event(seq, `appended ${seq}`))))
  await appendFile(path, appended)
  const second = await store.read('incremental', snapshot())
  assert.equal(second.tail.mode, 'incremental')
  assert.equal(second.tail.bytesRead, appended.length)
  assert.deepEqual(second.events.map(row => row.seq), [33, 34, 35, 36, 37, 38, 39, 40, 41, 42])
  assert.equal(second.events.at(-1).data.content[0].text, 'appended 42')
  assert.equal(second.persistedEventCount, 43)

  const third = await store.read('incremental', snapshot())
  assert.equal(third.tail.mode, 'cached')
  assert.equal(third.tail.bytesRead, 0)
  assert.equal(third.events.at(-1).seq, 42)
})

test('frames split by a tiny compressed window expand until a complete frame chain is available', async t => {
  const events = Array.from({ length: 20 }, (_, seq) => event(seq))
  const { snapshot } = await fixture(t, 'split', events)
  const store = new SessionTailStore({
    maxEvents: 12, maxBytes: 32 * 1024,
    compressedInitialBytes: 32, compressedMaxBytes: 64 * 1024, cacheMaxBytes: 64 * 1024,
  })
  const observed = await store.read('split', snapshot())
  assert.deepEqual(observed.events.map(row => row.seq), Array.from({ length: 12 }, (_, index) => index + 8))
  assert.equal(observed.tailStartSeq, 8)
})

test('a torn final zstd frame keeps complete prior events and recovers on the next write', async t => {
  const events = Array.from({ length: 6 }, (_, seq) => event(seq))
  const { path, snapshot } = await fixture(t, 'torn', events)
  const tail = frame(event(6, 'torn event'))
  await appendFile(path, tail.subarray(0, Math.floor(tail.length / 2)))
  const store = new SessionTailStore({ maxEvents: 8, maxBytes: 32 * 1024, cacheMaxBytes: 64 * 1024 })
  const torn = await store.read('torn', snapshot())
  assert.equal(torn.tail.torn, true)
  assert.equal(torn.events.at(-1).seq, 5)

  await writeFile(path, frames('torn', [...events, event(6, 'recovered event')]))
  const recovered = await store.read('torn', snapshot())
  assert.equal(recovered.tail.mode, 'tail')
  assert.equal(recovered.tail.torn, false)
  assert.equal(recovered.events.at(-1).seq, 6)
  assert.equal(recovered.events.at(-1).data.content[0].text, 'recovered event')
})

test('an oversized event is dropped without retaining its bytes or losing sequence continuity', async t => {
  const events = [
    event(0, 'small beginning'),
    event(1, 'oversized ' + 'y'.repeat(4096)),
    event(2, 'small end'),
  ]
  const { snapshot } = await fixture(t, 'huge-line', events)
  const store = new SessionTailStore({
    maxEvents: 10, maxBytes: 1024, maxLineBytes: 8192,
    compressedMaxBytes: 64 * 1024, cacheMaxBytes: 32 * 1024,
  })
  const observed = await store.read('huge-line', snapshot())
  assert.deepEqual(observed.events.map(row => row.seq), [0, 2])
  assert.equal(observed.persistedEventCount, 3)
  assert.equal(observed.tailStartSeq, 0)
  assert.equal(observed.tail.retainedBytes <= 1024, true)
  assert.equal(observed.tail.oversizeSkipped, 1)
})
