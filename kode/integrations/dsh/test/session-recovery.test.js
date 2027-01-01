import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { createTestSession } from './session-fixture.js'
import { encodeHistoryArtifact } from '../src/native-history.js'
import { installSessionRecovery, recoveryLocation } from '../src/session-recovery.js'

const id = 'session-recovery-test'
const path = '/tmp/home/sessions/workspace/' + id + '/session.v4.jsonl.zstd'
const corrupt = (message = 'system/message requires a protected first surface head', file = path) =>
  Object.assign(new Error(message + ' (raw log: ' + file + ')'), { name: 'SessionPersistenceCorruptionError' })
const context = open => ({ sessionPersistence: { open }, logger: { warn() {} } })

test('recovery refuses unrelated failures, unsupported formats and mismatched artifact identities', () => {
  assert.equal(recoveryLocation(new Error('network failure'), id), undefined)
  assert.equal(recoveryLocation(corrupt('unsupported event'), id), undefined)
  assert.equal(recoveryLocation(corrupt(undefined, path.replace(id, 'other-session')), id), undefined)
  assert.equal(recoveryLocation(corrupt(undefined, path.replace('session.v4', 'session.v3')), id), undefined)
  assert.deepEqual(recoveryLocation(corrupt(), id), { path, home: '/tmp/home' })
})

test('concurrent history and resume opens share one repair and retain their access/options', async () => {
  let repaired = false, repairs = 0
  const calls = [], options = { signal: new AbortController().signal }
  const original = async (key, access, opts) => {
    calls.push({ key, access, opts })
    if (!repaired) throw corrupt()
    return access
  }
  const ctx = context(original)
  const release = installSessionRecovery(ctx, { repair: async () => {
    repairs++; await new Promise(resolve => setImmediate(resolve)); repaired = true
    return { applied: true, backup: '/backup' }
  } })
  try {
    assert.deepEqual(await Promise.all([ctx.sessionPersistence.open(id, 'read', options), ctx.sessionPersistence.open(id, 'write', options)]), ['read', 'write'])
    assert.equal(repairs, 1)
    assert.equal(calls.length, 4)
    assert.ok(calls.every(row => row.key === id && row.opts === options))
  } finally { release() }
  assert.equal(ctx.sessionPersistence.open, original)
})

test('failed or ineffective repairs preserve the error and never loop', async () => {
  for (const fails of [true, false]) {
    const original = corrupt(); let opens = 0, repairs = 0
    const ctx = context(async () => { opens++; throw original })
    const release = installSessionRecovery(ctx, { repair: async () => {
      repairs++; if (fails) throw new Error('writer locked'); return { applied: false }
    } })
    try { await assert.rejects(ctx.sessionPersistence.open(id, 'read'), error => error === original) }
    finally { release() }
    assert.equal(opens, fails ? 1 : 2)
    assert.equal(repairs, 1)
  }
})

test('released persistence automatically repairs on history load, then resumes the repaired artifact', { skip: !process.env.KODE_TEST_DSH_NODE_MODULES }, async () => {
  const Jsonl = await import(pathToFileURL(join(process.env.KODE_TEST_DSH_NODE_MODULES, '@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')))
  const home = await mkdtemp(join(tmpdir(), 'kode-auto-recovery-')), root = join(home, 'sessions')
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(Jsonl, { root })
  let release
  try {
    const session = createTestSession(id, [], { ...createTestSession(id).header, cwd: '/tmp' })
    session.append('turn/start', { turn: 1 })
    session.append('request/header', { header: { config: { provider: 'kode-agent-test', model: 'test' } }, reason: 'initial' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', { id: 'input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep this input' }] }, { surfaceOp: 'append' })
    appendPluginRecord(session, 'plugin:kode/native-event', { event: { method: 'turn/completed' } })
    session.append('system/message', { turn: 1, step: 1, message: { id: 'later', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'text', text: 'Keep this prompt' }] } }, { surfaceOp: 'append' })
    const handle = await ctx.sessionPersistence.create(session.header)
    await handle.flush(); await handle.close()
    const artifact = join(root, '--tmp--', id, 'session.v4.jsonl.zstd')
    const original = encodeHistoryArtifact({ type: 'session', ...session.header }, session.snapshotEvents())
    await writeFile(artifact, original)
    await assert.rejects(ctx.sessionPersistence.open(id, 'read'), /protected first surface head/)
    const reports = []
    release = installSessionRecovery({ sessionPersistence: ctx.sessionPersistence, logger: { warn: (...args) => reports.push(args) } })
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      const stored = await reader.read()
      assert.equal(stored.events.length, session.snapshotEvents().length)
      assert.deepEqual(stored.events.find(event => event.type === 'plugin:kode/system-head-repair').data.originalEvent, session.snapshotEvents().find(event => event.type === 'system/message'))
      assert.deepEqual(stored.events.find(event => event.type === 'user/message').data, session.snapshotEvents().find(event => event.type === 'user/message').data)
    } finally { await reader.close() }
    assert.equal(reports.length, 1)
    assert.deepEqual(await readFile(join(reports[0][2], 'session.v4.jsonl.zstd')), original)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    await writer.close()
    assert.equal(reports.length, 1)
  } finally { release?.(); await fiber.dispose(); await rm(home, { recursive: true, force: true }) }
})

test('released persistence repairs the missing turn and step before a later turn', { skip: !process.env.KODE_TEST_DSH_NODE_MODULES }, async () => {
  const Jsonl = await import(pathToFileURL(join(process.env.KODE_TEST_DSH_NODE_MODULES, '@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')))
  const home = await mkdtemp(join(tmpdir(), 'kode-auto-recovery-')), root = join(home, 'sessions')
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const fiber = await ctx.plugin(Jsonl, { root })
  let release
  try {
    const session = createTestSession(id, [], { ...createTestSession(id).header, cwd: '/tmp' })
    session.append('turn/start', { turn: 1 })
    session.append('request/header', { header: { config: { provider: 'kode-agent-test', model: 'test' } }, reason: 'initial' })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', { id: 'input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep this input' }] }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    session.append('turn/start', { turn: 2 })
    session.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    const events = session.snapshotEvents().filter(event =>
      !(event.data?.turn === 1 && ['step/end', 'turn/end'].includes(event.type))
    ).map((event, seq) => ({ ...event, seq }))
    const handle = await ctx.sessionPersistence.create(session.header)
    await handle.flush(); await handle.close()
    const artifact = join(root, '--tmp--', id, 'session.v4.jsonl.zstd')
    const original = encodeHistoryArtifact({ type: 'session', ...session.header }, events)
    await writeFile(artifact, original)
    await assert.rejects(ctx.sessionPersistence.open(id, 'read'), /turn\/start does not open the expected turn/)
    const reports = []
    release = installSessionRecovery({ sessionPersistence: ctx.sessionPersistence, logger: { warn: (...args) => reports.push(args) } })
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try {
      const stored = await reader.read()
      assert.equal(stored.events.length, session.snapshotEvents().length)
      assert.deepEqual(stored.events.find(event => event.type === 'turn/end').data.reason, { kind: 'aborted', reason: { kind: 'user' } })
      assert.deepEqual(stored.events.filter(event => !(event.data?.turn === 1 && ['step/end', 'turn/end'].includes(event.type))).map((event, seq) => ({ ...event, seq })), events)
      assert.deepEqual(stored.events.find(event => event.type === 'user/message').data, session.snapshotEvents().find(event => event.type === 'user/message').data)
    } finally { await reader.close() }
    assert.equal(reports.length, 1)
    assert.deepEqual(await readFile(join(reports[0][2], 'session.v4.jsonl.zstd')), original)
    const writer = await ctx.sessionPersistence.open(id, 'write')
    await writer.close()
    assert.equal(reports.length, 1)
  } finally { release?.(); await fiber.dispose(); await rm(home, { recursive: true, force: true }) }
})

test('findLog caches verified session directories, coalesces misses, and invalidates on delete or create', async () => {
  let fullScans = 0, dirProbes = 0
  const present = new Map([
    ['s1', { sourcePath: '/root/proj-a/s1/session.v4.jsonl.zstd', sourceVersion: 4, currentPath: '/root/proj-a/s1/session.v4.jsonl.zstd' }],
  ])
  const storage = {
    open: async () => 'ok',
    async list() {
      return [...present.entries()].map(([sid, rec]) => ({ header: { id: sid }, location: { kind: 'jsonl', path: rec.sourcePath } }))
    },
    async resolveGenerationInDirectory(dir) {
      dirProbes++
      for (const rec of present.values()) {
        if (rec.sourcePath.startsWith(dir + '/')) return rec
      }
      return undefined
    },
    async findLog(sid) {
      fullScans++
      await new Promise(resolve => setTimeout(resolve, 10))
      return present.get(sid)
    },
    async create(header) {
      const existing = await this.findLog(header.id)
      if (existing) throw new Error('exists')
      present.set(header.id, { sourcePath: `/root/proj-b/${header.id}/session.v4.jsonl.zstd`, sourceVersion: 4, currentPath: `/root/proj-b/${header.id}/session.v4.jsonl.zstd` })
      return 'created'
    },
    async delete(sid) {
      present.delete(sid)
    },
  }
  const origFindLog = storage.findLog
  const release = installSessionRecovery({ sessionPersistence: storage, logger: { warn() {} } }, { missingTtlMs: 5000 })
  try {
    // list() seeds locations so subsequent findLog() hits O(1) directory probe without full scan
    await storage.list()
    assert.equal(fullScans, 0)
    const found = await storage.findLog('s1')
    assert.equal(found.sourcePath, '/root/proj-a/s1/session.v4.jsonl.zstd')
    assert.equal(fullScans, 0)
    assert.equal(dirProbes, 1)

    // Concurrent misses coalesce into one scan, then hit negative cache
    const [m1, m2] = await Promise.all([storage.findLog('missing'), storage.findLog('missing')])
    assert.equal(m1, undefined)
    assert.equal(m2, undefined)
    assert.equal(fullScans, 1)
    assert.equal(await storage.findLog('missing'), undefined)
    assert.equal(fullScans, 1)

    // create() bypasses and clears the negative cache
    await storage.create({ id: 'missing' })
    assert.equal(fullScans, 2)
    const created = await storage.findLog('missing')
    assert.equal(created.sourcePath, '/root/proj-b/missing/session.v4.jsonl.zstd')
    assert.equal(fullScans, 3)
    // Subsequent hit uses cached dir directly
    assert.equal((await storage.findLog('missing')).sourcePath, '/root/proj-b/missing/session.v4.jsonl.zstd')
    assert.equal(fullScans, 3)

    // delete() evicts location cache
    await storage.delete('s1')
    assert.equal(await storage.findLog('s1'), undefined)
    assert.equal(fullScans, 4)
  } finally {
    release()
  }
  assert.equal(storage.findLog, origFindLog)
})
