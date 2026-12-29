import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { interruptedTurnClosers } from '@deepseek-ai/dsh-session'
import { interruptedByRestart, lastTurnInterruption, RestartResume } from '../src/restart-resume.js'
const start = { seq: 1, type: 'turn/start' }
const end = reason => ({ seq: 3, type: 'turn/end', data: { reason } })
test('only unfinished and disposal-aborted turns qualify; stop, completion and errors do not', () => {
  assert.equal(interruptedByRestart([]), false)
  assert.equal(interruptedByRestart([start]), true)
  assert.equal(interruptedByRestart([start, end({ kind: 'aborted', reason: { kind: 'disposed' } })]), true)
  for (const reason of [{ kind: 'completed' }, { kind: 'error' }, { kind: 'interrupted' }, { kind: 'aborted', reason: { kind: 'user' } }]) assert.equal(interruptedByRestart([start, end(reason)]), false)
  assert.equal(interruptedByRestart([start, { seq: 2, type: 'plugin:kode/manual-stop' }]), false)
})
test('durable restart intent resumes eligible sessions once, preserving already queued work', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-'))
  try {
    const calls = [], queued = [], disposed = [], warnings = []
    const events = { running: [start], stopped: [start, end({ kind: 'aborted', reason: { kind: 'user' } })], complete: [start, end({ kind: 'completed' })], archived: [start], pending: [start], live: [start] }
    const ctx = { agents: { get: id => id === 'live' ? { status: 'running' } : undefined }, sessionController: { async resolveAgent(id) {
      calls.push(id)
      return { agent: { status: 'idle', inbox: { nextTurn: id === 'pending' ? [{}] : [], nextStep: [] }, followup: input => queued.push({ id, input }), session: {}, ctx: { parallel: async () => {} } } }
    } }, sessionQuery: { async observeSession(id) { return { events: events[id], [Symbol.dispose]: () => disposed.push(id) } } }, workspaceRegistry: { archivedSessionIds: ['archived'] }, logger: { warn: (...args) => warnings.push(args) } }
    const backend = { call: async () => ({ auto_resume_interrupted: true }) }, file = join(root, 'restart.json')
    const initial = new RestartResume(ctx, backend, file); await initial.load()
    for (const id of Object.keys(events)) await initial.status({ id, status: 'running' })
    const restored = new RestartResume(ctx, backend, file); await restored.load(); await restored.recover(new AbortController().signal)
    assert.deepEqual(calls, ['running', 'pending']); assert.deepEqual(queued.map(row => row.id), ['running']); assert.match(queued[0].input.content[0].text, /重启/)
    assert.ok(disposed.includes('stopped')); assert.equal(warnings.length, 0)
    const disabled = new RestartResume(ctx, { call: async () => ({ auto_resume_interrupted: false }) }, file)
    await disabled.load(); await disabled.recover(new AbortController().signal)
    assert.equal(calls.length, 2); assert.deepEqual(disabled.records, {})
  } finally { await rm(root, { recursive: true, force: true }) }
})
test('idle completion clears intent, teardown preserves intent', async () => {
  const service = new RestartResume({}, {}, ''); service.persist = async () => {}
  await service.status({ id: 'a', status: 'running' }); assert.equal(service.records.a, true)
  await service.status({ id: 'a', status: 'idle', session: { snapshotEvents: () => [start, end({ kind: 'aborted', reason: { kind: 'disposed' } })] } }); assert.equal(service.records.a, true)
  await service.status({ id: 'a', status: 'idle', session: { snapshotEvents: () => [start, end({ kind: 'completed' })] } }); assert.equal(service.records.a, undefined)
})


test('an already materialized idle tab is continued instead of skipped', async () => {
  const queued = [], live = { id: 'loaded', status: 'idle', session: { snapshotEvents: () => [start, end({ kind: 'aborted', reason: { kind: 'disposed' } })] }, inbox: { nextTurn: [], nextStep: [] }, followup: input => queued.push(input), ctx: { parallel: async () => {} } }
  const service = new RestartResume({ agents: { get: () => live }, sessionController: { inspect: async () => { throw new Error('must not cold-open a loaded session') }, resolveAgent: async () => { throw new Error('must reuse loaded Agent') } } }, { call: async () => ({ auto_resume_interrupted: true }) }, '')
  service.previous = new Set(['loaded']); service.records.loaded = true; service.persist = async () => {}
  await service.recover(new AbortController().signal)
  assert.equal(queued.length, 1)
})
test('first upgrade boot discovers recent restart evidence but excludes completed and stale history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const queued = [], now = Date.now()
  const rows = { interrupted: [start, { ...end({ kind: 'aborted', reason: { kind: 'disposed' } }), time: now - 1000 }], completed: [start, { ...end({ kind: 'completed' }), time: now - 1000 }], stale: [start, { ...end({ kind: 'aborted', reason: { kind: 'disposed' } }), time: now - 3600000 }] }
  const service = new RestartResume({ agents: { get: () => undefined }, sessionController: { list: async () => ({ items: Object.keys(rows).map(sessionId => ({ sessionId })) }), inspect: async id => ({ events: rows[id] }), resolveAgent: async id => ({ agent: { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: () => queued.push(id), session: {}, ctx: { parallel: async () => {} } } }) }, logger: { warn: () => {} } }, { call: async () => ({ auto_resume_interrupted: true }) }, join(root, 'restart.json'))
  await service.load()
  await service.recover(new AbortController().signal)
  assert.deepEqual(queued, ['interrupted'])
})
test('factory repaired crash boundaries retain restart evidence without treating manual interruption as restart', () => {
  const closed = { ...end({ kind: 'interrupted' }), seq: 2 }
  assert.equal(interruptedByRestart([start, closed]), false)
  assert.equal(interruptedByRestart([start, closed, { seq: 3, type: 'plugin:kode/restart-interrupted', data: { startSeq: 1 } }]), true)
})


test('a protected routing failure is rediscovered after an earlier journal dropped its intent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const queued = []
  const failed = [start, end({ kind: 'error', error: { message: 'Kode 原生 Agent 会话被普通 dsh 执行器接管，已在写入系统提示前停止。' } })]
  const rows = { protected: failed, ordinary: [start, end({ kind: 'error', error: { message: 'network failed' } })], stopped: [...failed, { seq: 4, type: 'plugin:kode/manual-stop' }] }
  const file = join(root, 'restart.json')
  await writeFile(file, '{}')
  const service = new RestartResume({ agents: { get: () => undefined }, sessionController: {
    list: async () => ({ items: Object.keys(rows).map(sessionId => ({ sessionId })) }),
    inspect: async id => ({ events: rows[id] }),
    resolveAgent: async id => ({ agent: { isKodeNativeAgent: true, status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: () => queued.push(id), session: {}, ctx: { parallel: async () => {} } } }),
  }, logger: { warn: () => {} } }, { call: async () => ({ auto_resume_interrupted: true }) }, file)
  await service.load()
  await service.recover(new AbortController().signal)
  assert.deepEqual(queued, ['protected'])
})

test('journal work precedes legacy discovery and later boots retry only unreadable histories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  let clock = Date.now()
  await writeFile(file, '{"saved":true}')
  await writeFile(`${file}.discovery-v1.json`, '{"recentSince":null,"pending":[null]}')
  const calls = [], warnings = [], listed = Promise.withResolvers(), releaseList = Promise.withResolvers(), stopped = new AbortController()
  const ctx = { agents: { get: () => undefined }, sessionController: {
    async list() {
      calls.push('list'); listed.resolve(); await releaseList.promise
      return { items: [{ sessionId: 'saved' }, { sessionId: 'ordinary' }, { sessionId: 'retry' }] }
    },
    async inspect(id) {
      calls.push(`inspect:${id}`)
      if (id === 'retry' && calls.includes('list')) throw Object.assign(new Error('temporary storage error'), { code: 'EIO' })
      return { events: id === 'saved' ? [start] : [start, end({ kind: 'completed' })] }
    },
    async resolveAgent(id) {
      calls.push(`resolve:${id}`)
      return { agent: { status: 'idle', inbox: { nextTurn: [], nextStep: [] }, followup: () => calls.push(`followup:${id}`), session: {}, ctx: { parallel: async () => {} } } }
    },
  }, logger: { warn: message => warnings.push(message) } }
  const backend = { call: async () => ({ auto_resume_interrupted: true }) }
  const restore = async () => {
    const service = new RestartResume(ctx, backend, file, { now: () => clock }); await service.load(); await service.recover(stopped.signal)
  }
  const firstBoot = restore()
  await Promise.race([listed.promise, firstBoot])
  try { assert.deepEqual(calls, ['inspect:saved', 'resolve:saved', 'followup:saved', 'list']) }
  finally { releaseList.resolve(); await firstBoot }
  assert.deepEqual(calls, ['inspect:saved', 'resolve:saved', 'followup:saved', 'list', 'inspect:ordinary', 'inspect:retry'])
  assert.deepEqual(warnings, ['Kode restart discovery state could not be read; discovery will retry.'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { saved: true }, 'keep the legacy intent format')
  await writeFile(file, '{}')
  calls.length = 0
  await restore()
  assert.deepEqual(calls, [], 'an immediately restarted Host respects the retry backoff')
  clock += 61_000
  await restore()
  assert.deepEqual(calls, ['inspect:retry'])
  calls.length = 0
  await restore()
  assert.deepEqual(calls, [], 'completed discovery does no history reads')
})

test('large journalled turns resume while oversized background history remains pending', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-large-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, '{"journal":true}')
  const checked = []
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      list: async () => ({ items: [{ sessionId: 'journal' }, { sessionId: 'older' }] }),
      inspect: async id => { checked.push(`inspect:${id}`); return { events: [start] } },
      resolveAgent: async id => ({ agent: { status: 'idle', session: { snapshotEvents: () => [start] },
        inbox: { nextTurn: [], nextStep: [] }, followup: () => checked.push(`resume:${id}`), ctx: { parallel: async () => {} } } }),
    },
    sessionPersistence: { stat: async id => { checked.push(id); return { sizeBytes: 11 * 1024 * 1024 } } },
    logger: { warn: message => assert.fail(message) },
  }
  const service = new RestartResume(ctx, { call: async () => ({ auto_resume_interrupted: true }) }, file)
  await service.load()
  await service.recover(new AbortController().signal)
  assert.deepEqual(checked, ['journal', 'inspect:journal', 'resume:journal', 'older'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { journal: true })
  assert.deepEqual(JSON.parse(await readFile(`${file}.discovery-v1.json`, 'utf8')).pending, ['older'])
})

test('restart followups are staggered even when flush returns immediately', async () => {
  const times = []
  const agents = new Map(['first', 'second'].map(id => [id, {
    id, status: 'idle', session: { snapshotEvents: () => [start] },
    inbox: { nextTurn: [], nextStep: [] }, followup: () => times.push(performance.now()),
    ctx: { parallel: async () => {} },
  }]))
  const second = agents.get('second')
  agents.delete('second')
  const service = new RestartResume({ agents, sessionController: { inspect: async () => {
    // The UI materializes the second tab during admission.
    agents.set('second', second)
    return { events: [start] }
  } } },
    { call: async () => ({ auto_resume_interrupted: true }) }, '')
  service.previous = new Set(['first', 'second'])
  service.persist = async () => {}
  await service.recover(new AbortController().signal)
  assert.equal(times.length, 2)
  assert.ok(times[1] - times[0] >= 1450)
})

test('upgrade recovers a dropped automatic pre-prompt failure once, excluding user and stale failures', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-repair-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, '{}')
  await writeFile(file + '.discovery-v1.json', '{"recentSince":1,"pending":[]}')
  const now = Date.now(), queued = [], lists = []
  const input = { seq: 2, type: 'user/message', data: { source: { kind: 'system' }, content: [{ type: 'text', text: '应用重启导致上一轮任务中断。请根据已有会话上下文检查当前执行结果，继续完成尚未完成的任务；已完成的操作不要重复执行。' }] } }
  const failed = { ...end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'Agent RPC thread/resume: no rollout found for thread id saved' } }), time: now }
  const rows = {
    auto: [start, input, failed],
    unrelated: [{ ...start, time: now }],
    manual: [start, { ...input, data: { ...input.data, source: { kind: 'user' } } }, failed],
    stale: [start, input, { ...failed, time: now - 48 * 3600000 }],
    unknown: [start, input, end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'timeout' } })],
    ambiguous: [start, input, end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'Agent RPC thread/resume: no rollout found for thread id saved (permission denied)' } })],
    replacementFailed: [start, input, end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'Agent RPC thread/start: no rollout found for thread id saved' } })],
  }
  const ctx = { agents: new Map(), sessionController: {
    list: async () => { lists.push(1); return { items: Object.keys(rows).map(sessionId => ({ sessionId, updatedAt: now })) } },
    inspect: async id => ({ events: rows[id] }),
    resolveAgent: async id => ({ agent: { status: 'idle', session: { snapshotEvents: () => rows[id] },
      inbox: { nextTurn: [], nextStep: [] }, followup: () => queued.push(id), ctx: { parallel: async () => {} } } }),
  }, logger: { warn: message => assert.fail(message) } }
  for (let i = 0; i < 2; i++) {
    const service = new RestartResume(ctx, { call: async () => ({ auto_resume_interrupted: true }) }, file)
    await service.load()
    await service.recover(new AbortController().signal)
    await service.status({ id: 'auto', status: 'idle', session: { snapshotEvents: () => rows.auto } })
    if (!i) assert.equal(service.records.auto, true)
    rows.auto = [start, end({ kind: 'completed' })]
  }
  assert.deepEqual(queued, ['auto'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {})
  assert.equal(lists.length, 1)
})

test('cold observeSession synthetic interrupted closers do not erase crash intent, while persisted manual interruption still clears', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-cold-query-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const now = Date.now(), queued = [], disposed = []
  const priorStart = { seq: 0, time: now - 3600_000, type: 'turn/start', data: { turn: 1 } }
  const priorEnd = { seq: 1, time: now - 3600_000, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } }
  const crashStart = { seq: 2, time: now - 1000, type: 'turn/start', data: { turn: 2 } }
  const manualClosed = [
    { seq: 0, time: now - 1000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: now - 500, type: 'turn/end', data: { turn: 1, reason: { kind: 'interrupted' } } },
  ]
  const stored = {
    journalled: [priorStart, priorEnd, crashStart],
    discovered: [priorStart, priorEnd, crashStart],
    manual: manualClosed,
  }
  const file = join(root, 'restart.json')
  await writeFile(file, JSON.stringify({ journalled: true, manual: true }))
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      list: async () => ({ items: Object.keys(stored).map(sessionId => ({ sessionId, updatedAt: now })) }),
      resolveAgent: async id => {
        // Native factory repairs the crash boundary with plugin:kode/restart-interrupted on write open.
        const raw = stored[id], closers = interruptedTurnClosers(raw)
        const repaired = closers.length
          ? [...raw, ...closers, { seq: raw.length + closers.length, time: now, type: 'plugin:kode/restart-interrupted', data: { startSeq: crashStart.seq, interruptedAt: crashStart.time } }]
          : raw
        return {
          agent: {
            isKodeNativeAgent: true, status: 'idle',
            session: { snapshotEvents: () => repaired },
            inbox: { nextTurn: [], nextStep: [] },
            followup: () => queued.push(id),
            ctx: { parallel: async () => {} },
          },
        }
      },
    },
    sessionQuery: {
      async observeSession(id) {
        const raw = stored[id], closers = interruptedTurnClosers(raw)
        assert.ok(id === 'manual' ? closers.length === 0 : closers.length > 0, 'real dsh-session synthesizes interrupted turn/end on open turns')
        return {
          source: 'prepared', header: { id }, inheritedEventCount: 0,
          persistedEventCount: raw.length,
          events: [...raw, ...closers],
          [Symbol.dispose]: () => disposed.push(id),
        }
      },
    },
    logger: { warn: message => assert.fail(message) },
  }
  const service = new RestartResume(ctx, { call: async () => ({ auto_resume_interrupted: true }) }, file)
  service.needsBootstrap = true
  await service.load()
  service.needsBootstrap = true
  await service.recover(new AbortController().signal)
  assert.deepEqual(queued, ['journalled', 'discovered'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { journalled: true, discovered: true })
  assert.equal(disposed.length, 3)
})

test('only the last turn reports how a restart left it, so an earlier cut that a later turn mended stays quiet', () => {
  const marker = { seq: 3, type: 'plugin:kode/restart-interrupted', data: { startSeq: 1 } }
  const closed = { ...end({ kind: 'interrupted' }), seq: 2 }
  assert.equal(lastTurnInterruption([]), undefined)
  assert.equal(lastTurnInterruption([start]), undefined, 'an open turn has no idle to mark')
  assert.equal(lastTurnInterruption([start, end({ kind: 'completed' })]), undefined)
  assert.equal(lastTurnInterruption([start, closed]), undefined, 'a persisted manual stop is an ordinary turn')
  assert.equal(lastTurnInterruption([start, { seq: 2, type: 'plugin:kode/manual-stop' }, end({ kind: 'interrupted' })]), undefined)
  assert.deepEqual(lastTurnInterruption([start, closed, marker]), { restart_interrupted: 'restart' })
  assert.deepEqual(lastTurnInterruption([start, end({ kind: 'aborted', reason: { kind: 'disposed' } })]), { restart_interrupted: 'restart' })
  // A cold read closes the open turn itself, after the persisted events.
  assert.deepEqual(lastTurnInterruption([start, closed], 1), { restart_interrupted: 'restart' })
  assert.equal(lastTurnInterruption([start, { seq: 2, type: 'plugin:kode/manual-stop' }, { ...closed, seq: 3 }], 2), undefined, 'a manual stop stays one when the cold read closes the turn')
  assert.equal(lastTurnInterruption([start, closed, marker, { ...start, seq: 4 }, { ...end({ kind: 'completed' }), seq: 5 }]), undefined)
  assert.deepEqual(lastTurnInterruption([start, { ...end({ kind: 'completed' }), seq: 2 }, { ...start, seq: 3 }, { ...closed, seq: 4 }, { ...marker, seq: 5, data: { startSeq: 3 } }]), { restart_interrupted: 'restart' })
})

test('a continuation that failed before its first step is reported as such, with its reason', () => {
  const reminder = '应用重启导致上一轮任务中断。请根据已有会话上下文检查当前执行结果，继续完成尚未完成的任务；已完成的操作不要重复执行。'
  const input = { seq: 2, type: 'user/message', data: { source: { kind: 'system' }, content: [{ type: 'text', text: reminder }] } }
  const failure = end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'Agent RPC thread/resume: no rollout found for thread id 7' } })
  assert.deepEqual(lastTurnInterruption([start, input, failure]), { restart_interrupted: 'resume_failed', error: 'Agent RPC thread/resume: no rollout found for thread id 7' })
  const routed = end({ kind: 'error', error: { message: 'Kode 原生 Agent 执行器尚未就绪' } })
  assert.deepEqual(lastTurnInterruption([start, routed]), { restart_interrupted: 'resume_failed', error: 'Kode 原生 Agent 执行器尚未就绪' })
  assert.equal(lastTurnInterruption([start, end({ kind: 'error', error: { code: 'NATIVE_AGENT', message: 'network failed' } })]), undefined, 'an ordinary error is not a restart')
})

test('a session Kode could not continue is reported with a stable error fingerprint, and a failed report only warns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-report-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json'), calls = [], warnings = []
  await writeFile(file, JSON.stringify({ stuck: true, broken: true }))
  const backend = { call: async (path, body) => {
    if (path.startsWith('/api/v1/messaging/runtime/resume-failed')) {
      calls.push({ body, attempt: Number(new URL(path, 'http://kode').searchParams.get('attempt')) })
      if (body.session_id === 'broken') throw new Error('bridge offline')
    }
    if (path === '/api/v1/messaging/runtime/recovery-check') return { blocked: [] }
    return { auto_resume_interrupted: true }
  } }
  const ctx = { agents: { get: () => undefined }, sessionController: { inspect: async () => ({ events: [start] }), resolveAgent: async id => ({ error: { message: `cannot open ${id}` } }) },
    logger: { warn: (...args) => warnings.push(args.map(String).join(' ')) } }
  const service = new RestartResume(ctx, backend, file)
  await service.load()
  await service.recover(new AbortController().signal)
  assert.deepEqual(calls, [
    { body: { runtime: 'dsh', session_id: 'stuck', error: 'cannot open stuck', boot: service.bootTime }, attempt: 0 },
    { body: { runtime: 'dsh', session_id: 'broken', error: 'cannot open broken', boot: service.bootTime }, attempt: 0 },
  ])
  assert.deepEqual(warnings, [
    'Kode could not continue interrupted session %s: %s stuck cannot open stuck',
    'Kode could not continue interrupted session %s: %s broken cannot open broken',
    'Kode could not report the unfinished resume of session %s: %s broken bridge offline',
  ])
  assert.deepEqual(service.records, { stuck: true, broken: true }, 'a failed continuation is retried at the next boot')
})

test('terminal tasks and lifecycle states are dropped before inspect or resume', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-terminal-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, JSON.stringify({ 'task-cancelled': true, 'lifecycle-done': true, normal: true }))
  await writeFile(`${file}.discovery-v1.json`, JSON.stringify({
    recentSince: null,
    pending: ['pending-cancelled', 'pending-done'],
    checkedResumeFailures: true,
  }))
  const inspected = [], queued = [], blocked = new Set(['task-cancelled', 'lifecycle-done', 'pending-cancelled', 'pending-done'])
  const backend = { call: async (path, body) => {
    if (path === '/api/v1/messaging/runtime/recovery-check') {
      return { blocked: body.session_ids.filter(id => blocked.has(id)).map(session_id => ({ session_id, reason: 'terminal' })) }
    }
    return { auto_resume_interrupted: true }
  } }
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      inspect: async id => { inspected.push(id); return { events: [start] } },
      resolveAgent: async id => ({
        agent: {
          status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          followup: () => queued.push(id), session: {}, ctx: { parallel: async () => {} },
        },
      }),
    },
    logger: { warn: message => assert.fail(message) },
  }
  const service = new RestartResume(ctx, backend, file)
  await service.load()
  await service.recover(new AbortController().signal)
  assert.deepEqual(inspected, ['normal'])
  assert.deepEqual(queued, ['normal'])
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { normal: true })
  assert.deepEqual(JSON.parse(await readFile(`${file}.discovery-v1.json`, 'utf8')).pending, [])
})

test('a corrupt session log is quarantined once while an ordinary interrupted session still resumes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-quarantine-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, JSON.stringify({ corrupt: true, normal: true }))
  const inspected = [], queued = [], reports = []
  const backend = { call: async (path, body) => {
    if (path.startsWith('/api/v1/messaging/runtime/resume-failed')) { reports.push(body); return { ok: true } }
    if (path === '/api/v1/messaging/runtime/recovery-check') return { blocked: [] }
    return { auto_resume_interrupted: true }
  } }
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      inspect: async id => {
        inspected.push(id)
        if (id === 'corrupt') {
          throw Object.assign(new Error('stored log is corrupt: SessionFormatError: tool/result broken'), { name: 'SessionFormatError' })
        }
        return { events: [start] }
      },
      resolveAgent: async () => ({
        agent: {
          status: 'idle', inbox: { nextTurn: [], nextStep: [] },
          followup: () => queued.push('normal'), session: {}, ctx: { parallel: async () => {} },
        },
      }),
    },
    logger: { warn: () => {} },
  }
  const first = new RestartResume(ctx, backend, file)
  await first.load()
  await first.recover(new AbortController().signal)
  assert.deepEqual(inspected, ['corrupt', 'normal'])
  assert.deepEqual(queued, ['normal'])
  assert.equal(reports.length, 1)
  assert.match(reports[0].error, /stored log is corrupt/)
  assert.deepEqual(first.records, { normal: true })
  const quarantined = JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8'))
  assert.equal(quarantined.failures.corrupt.permanent, true)
  assert.equal(quarantined.failures.corrupt.quarantined, true)
  assert.match(quarantined.failures.corrupt.fingerprint, /^[0-9a-f]{16}$/)

  await first.status({ id: 'normal', status: 'idle', session: { snapshotEvents: () => [start, end({ kind: 'completed' })] } })
  inspected.length = 0
  const second = new RestartResume(ctx, backend, file)
  await second.load()
  await second.recover(new AbortController().signal)
  assert.deepEqual(inspected, [], 'a quarantined corrupt log is not read again on the next boot')
  assert.equal(reports.length, 1, 'the same permanent failure does not notify again')
})

test('transient failures back off, report once per fingerprint, and stop after bounded attempts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-backoff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  let clock = 10_000_000
  await writeFile(file, JSON.stringify({ retry: true }))
  let inspections = 0
  const reports = []
  const backend = { call: async (path, body) => {
    if (path.startsWith('/api/v1/messaging/runtime/resume-failed')) { reports.push(body); return { ok: true } }
    if (path === '/api/v1/messaging/runtime/recovery-check') return { blocked: [] }
    return { auto_resume_interrupted: true }
  } }
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      inspect: async () => { inspections += 1; throw new Error('temporary storage error') },
      resolveAgent: async () => ({ error: { message: 'unexpected' } }),
    },
    logger: { warn: () => {} },
  }
  const boot = async () => {
    const service = new RestartResume(ctx, backend, file, { now: () => clock })
    await service.load()
    await service.recover(new AbortController().signal)
  }
  await boot()
  assert.equal(inspections, 1)
  assert.equal(reports.length, 1)
  await boot()
  assert.equal(inspections, 1, 'an immediate restart does not retry inside the backoff window')
  clock += 61_000
  await boot()
  assert.equal(inspections, 2)
  assert.equal(reports.length, 1, 'the same session and error fingerprint is not notified again')
  clock += 3_600_001
  await boot()
  assert.equal(inspections, 3)
  assert.equal(reports.length, 1)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {}, 'the third failure quarantines and clears intent')
  const recovery = JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8'))
  assert.equal(recovery.failures.retry.quarantined, true)
  await boot()
  assert.equal(inspections, 3, 'quarantined transient failures are not retried on later boots')
})

test('an explicit manual retry clears quarantine and reports with a new attempt', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-manual-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, JSON.stringify({ corrupt: true }))
  const reports = []
  const backend = { call: async (path, body) => {
    if (path.startsWith('/api/v1/messaging/runtime/resume-failed')) {
      reports.push({ body, attempt: Number(new URL(path, 'http://kode').searchParams.get('attempt')) })
      return { ok: true }
    }
    if (path === '/api/v1/messaging/runtime/recovery-check') return { blocked: [] }
    return { auto_resume_interrupted: true }
  } }
  const ctx = {
    agents: { get: () => undefined },
    sessionController: {
      inspect: async () => { throw Object.assign(new Error('stored log is corrupt: SessionFormatError: broken'), { name: 'SessionFormatError' }) },
      resolveAgent: async () => ({ error: { message: 'unexpected' } }),
    },
    logger: { warn: () => {} },
  }
  const service = new RestartResume(ctx, backend, file)
  await service.load()
  await service.recover(new AbortController().signal)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].attempt, 0)
  await service.retry('corrupt', new AbortController().signal)
  assert.equal(reports.length, 2)
  assert.equal(reports[1].attempt, 1)
  const recovery = JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8'))
  assert.equal(recovery.generations.corrupt, 1)
  assert.equal(recovery.failures.corrupt.generation, 1)
})

test('forget removes restart intent, discovery pending and quarantine state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-restart-forget-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'restart.json')
  await writeFile(file, JSON.stringify({ closed: true }))
  await writeFile(`${file}.discovery-v1.json`, JSON.stringify({ recentSince: null, pending: ['closed'], checkedResumeFailures: true }))
  await writeFile(`${file}.recovery-v1.json`, JSON.stringify({
    version: 1,
    failures: { closed: { fingerprint: 'abc', quarantined: true, generation: 0 } },
    generations: {},
  }))
  const service = new RestartResume({ logger: {} }, { call: async () => ({ auto_resume_interrupted: true }) }, file)
  await service.load()
  assert.equal(await service.forget('closed'), true)
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), {})
  assert.deepEqual(JSON.parse(await readFile(`${file}.discovery-v1.json`, 'utf8')).pending, [])
  assert.deepEqual(JSON.parse(await readFile(`${file}.recovery-v1.json`, 'utf8')).failures, {})
})
