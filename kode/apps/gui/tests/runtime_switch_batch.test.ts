import assert from 'node:assert/strict'
import test from 'node:test'
import {
  batchCurrentStep,
  createLimiter,
  createRuntimeProbe,
  desktopRuntimeBackend,
  isProtectedBotMain,
  isSharedCleanupCandidate,
  openIdentityKeys,
  nativeSwitchIdentity,
  partitionTuiTargets,
  protectedBotMainIds,
  reorderAfterBatch,
  runPool,
  runtimeNativeThread,
  transferToTui,
  shouldLogMoveBatch,
  SnapshotPoller,
  targetActiveAfterBatch,
  type SwitchStep,
} from '../src/lib/runtime_switch_batch.ts'

test('createLimiter bounds concurrent tasks without blocking completions', async () => {
  const limit = createLimiter(2)
  let active = 0
  let peak = 0
  const results = await Promise.all(
    [1, 2, 3, 4, 5].map((value) =>
      limit(async () => {
        active++
        peak = Math.max(peak, active)
        await new Promise((resolve) => setTimeout(resolve, 15))
        active--
        return value * 10
      }),
    ),
  )
  assert.equal(peak, 2)
  assert.deepEqual(results, [10, 20, 30, 40, 50])
})

test('runPool enforces concurrency limit and isolates per-item failures', async () => {
  let active = 0
  let peak = 0
  const results = await runPool([1, 2, 3, 4, 5, 6], 3, async (item) => {
    active++
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 10))
    active--
    if (item === 3) throw new Error('boom')
    return item * 2
  })
  assert.equal(peak, 3)
  assert.equal(results[0].status, 'fulfilled')
  assert.equal((results[0] as PromiseFulfilledResult<number>).value, 2)
  assert.equal(results[2].status, 'rejected')
  assert.match(String((results[2] as PromiseRejectedResult).reason), /boom/)
  assert.equal(results[5].status, 'fulfilled')
  assert.equal((results[5] as PromiseFulfilledResult<number>).value, 12)
})

test('SnapshotPoller shares one polling loop across N waiters and resolves fast ones first', async () => {
  let fetches = 0
  let state = { ready: new Set<string>() }
  const poller = new SnapshotPoller(15, async () => {
    fetches++
    if (fetches === 1) state.ready.add('fast-1')
    if (fetches === 1) state.ready.add('fast-2')
    if (fetches === 3) state.ready.add('slow-3')
    return state
  })

  const order: string[] = []
  const fast1 = poller.waitFor('fast-1 timeout', 500, (s) => s.ready.has('fast-1') && 'ok-1').then((v) => { order.push(v); return v })
  const fast2 = poller.waitFor('fast-2 timeout', 500, (s) => s.ready.has('fast-2') && 'ok-2').then((v) => { order.push(v); return v })
  const slow3 = poller.waitFor('slow-3 timeout', 500, (s) => s.ready.has('slow-3') && 'ok-3').then((v) => { order.push(v); return v })
  const stuck = poller.waitFor('stuck timeout', 40, (s) => s.ready.has('never') && 'never')

  const [r1, r2, r3] = await Promise.all([fast1, fast2, slow3])
  await assert.rejects(stuck, /stuck timeout/)

  assert.deepEqual([r1, r2, r3], ['ok-1', 'ok-2', 'ok-3'])
  assert.deepEqual(order.slice(0, 2).sort(), ['ok-1', 'ok-2'])
  assert.equal(order[2], 'ok-3')
  // Shared poller should have run far fewer fetches than 4 independent poll loops.
  assert.ok(fetches <= 6, `expected shared polling, got ${fetches} fetches`)
})

test('partitionTuiTargets separates unique native threads from duplicate runtime copies', () => {
  const existing = [
    { id: 1, sharedRuntime: false, sessionId: 'already-in-pty' },
    { id: 2, sharedRuntime: true, sessionId: 'already-in-pty' },
    { id: 3, sharedRuntime: true, sessionId: 'thread-a' },
    { id: 4, sharedRuntime: true, sessionId: 'thread-a' },
    { id: 5, sharedRuntime: true, sessionId: 'thread-b' },
  ]
  const due = existing.filter((t) => t.sharedRuntime)
  const { toResume, toDrop } = partitionTuiTargets(due, existing)
  assert.deepEqual(toResume.map((t) => t.id), [3, 5])
  assert.deepEqual(toDrop.map((t) => t.id), [2, 4])
})

test('reorderAfterBatch and targetActiveAfterBatch preserve slots and focus despite out-of-order completion', () => {
  // Initial tabs: [1(move->101), 2(stay), 3(move->103), 4(rollback->104), 5(stay)]
  const initialOrder = [1, 2, 3, 4, 5]
  // Completed out of order, plus a brand-new tab 999 opened concurrently
  const current = [
    { id: 2, title: 'stay-2' },
    { id: 5, title: 'stay-5' },
    { id: 103, title: 'moved-3' },
    { id: 101, title: 'moved-1' },
    { id: 104, title: 'rollback-4' },
    { id: 999, title: 'brand-new' },
  ]
  const replacements = new Map<number, number>([
    [1, 101],
    [3, 103],
    [4, 104],
  ])
  const ordered = reorderAfterBatch(current, initialOrder, replacements)
  assert.deepEqual(ordered.map((t) => t.id), [101, 2, 103, 104, 5, 999])
  assert.equal(targetActiveAfterBatch(3, replacements, ordered), 103)
  assert.equal(targetActiveAfterBatch(2, replacements, ordered), 2)
  assert.equal(targetActiveAfterBatch(777, replacements, ordered), null)
})

test('batchCurrentStep advances only after every active item passes the earlier step', () => {
  const steps: SwitchStep[] = ['stop', 'import', 'open']
  assert.equal(batchCurrentStep(steps, ['stop', 'import', 'open']), 'stop')
  assert.equal(batchCurrentStep(steps, ['import', 'open']), 'import')
  assert.equal(batchCurrentStep(steps, ['open']), 'open')
  assert.equal(batchCurrentStep(steps, []), 'open')
})

test('startup cleanup requires the original public and DSH IDs across native thread changes', () => {
  const original = { id: 12, dshSessionId: 'session-before', sessionId: 'native-before' }
  const candidates = new Map([[original.id, original.dshSessionId]])
  const rotated = { ...original, sessionId: 'native-after' }
  assert.equal(isSharedCleanupCandidate(rotated, candidates), true)
  assert.equal(isSharedCleanupCandidate({ ...original, dshSessionId: 'session-after' }, candidates), false)
  assert.equal(isSharedCleanupCandidate({ ...original, id: 13 }, candidates), false)
})

test('cleanup skips missing stable identities even when both lookups would return undefined', () => {
  const candidates = new Map([[12, 'session-before'], [13, '']])
  assert.equal(isSharedCleanupCandidate({ id: 14 }, candidates), false)
  assert.equal(isSharedCleanupCandidate({ id: 12, dshSessionId: null }, candidates), false)
  assert.equal(isSharedCleanupCandidate({ id: 13, dshSessionId: '' }, candidates), false)
  assert.equal(isSharedCleanupCandidate({ id: 12 }), false)
  assert.equal(isSharedCleanupCandidate({ id: 12, dshSessionId: 'session-before' }), true)
})

test('openIdentityKeys matches a shared dsh conversation even after backend_key or native_thread_id binds', () => {
  const persistedBeforeBind = openIdentityKeys({
    backend_key: 'dsh',
    session_id: 'session-123',
    dsh_session_id: 'session-123',
  })
  const liveAfterBind = openIdentityKeys({
    backend_key: 'tclaude',
    session_id: 'native-uuid-456',
    dsh_session_id: 'session-123',
  })
  const expectedSet = new Set(persistedBeforeBind)
  assert.equal(liveAfterBind.some((key) => expectedSet.has(key)), true)
})

test('SnapshotPoller preserves the last probe error when timing out', async () => {
  const poller = new SnapshotPoller(10, async () => {
    throw new Error('workbench returned 403')
  })
  await assert.rejects(
    poller.waitFor('dsh did not come online', 35, () => false),
    /dsh did not come online: workbench returned 403/,
  )
})

test('shouldLogMoveBatch skips idle zero-move reconciles unless announced', () => {
  assert.equal(shouldLogMoveBatch(0, false), false)
  assert.equal(shouldLogMoveBatch(0, true), true)
  assert.equal(shouldLogMoveBatch(2, false), true)
})

test('protectedBotMainIds and isProtectedBotMain keep bot main conversations out of TUI moves', () => {
  const protectedIds = protectedBotMainIds({
    bots: [
      { id: 'bot_1', main_session: { session_id: 'session-bot-main-1' } },
      { id: 'bot_2', main_session: null },
    ],
    main_aliases: {
      bot_1: ['native-thread-bot-1'],
    },
  })
  assert.equal(isProtectedBotMain({ dshSessionId: 'session-bot-main-1', sessionId: 'other' }, protectedIds), true)
  assert.equal(isProtectedBotMain({ dshSessionId: 'session-copy', sessionId: 'native-thread-bot-1' }, protectedIds), true)
  assert.equal(isProtectedBotMain({ dshSessionId: 'session-side', sessionId: 'native-side' }, protectedIds), false)
})

test('createRuntimeProbe prefers lightweight shared_runtime_runtimes and falls back gracefully', async () => {
  let probeCalls = 0
  let fallbackCalls = 0
  const light = createRuntimeProbe(
    async () => {
      probeCalls += 1
      return { runtimes: { dsh: true } }
    },
    async () => {
      fallbackCalls += 1
      return { runtimes: { dsh: false } }
    },
  )
  assert.deepEqual(await light(), { runtimes: { dsh: true } })
  assert.equal(probeCalls, 1)
  assert.equal(fallbackCalls, 0)

  const degraded = createRuntimeProbe(
    async () => {
      probeCalls += 1
      throw new Error('unknown command: shared_runtime_runtimes')
    },
    async () => {
      fallbackCalls += 1
      return { runtimes: { dsh: true } }
    },
  )
  assert.deepEqual(await degraded(), { runtimes: { dsh: true } })
  assert.equal(probeCalls, 2)
  assert.equal(fallbackCalls, 1)
})



test('a DSH conversation UUID alone cannot be passed to CLI resume', () => {
  const logical = { runtime_session_id: 'dsh-conversation', session_uuid: 'dsh-conversation' }
  assert.equal(runtimeNativeThread(logical), undefined)
  assert.equal(runtimeNativeThread({ ...logical, native_thread_id: 'cli-thread' }), 'cli-thread')
  assert.equal(runtimeNativeThread({ ...logical, session_uuid: 'legacy-cli-thread' }), 'legacy-cli-thread')
})


test('migrating 140 conversations immediately launches only the focused PTY', async () => {
  const ids = Array.from({ length: 140 }, (_, index) => index + 1)
  for (const focus of [35, null]) {
    const started: number[] = []
    const staged: number[] = []
    await Promise.all(ids.map(id => transferToTui(id, focus,
      async () => { started.push(id) },
      () => { staged.push(id) },
    )))
    assert.deepEqual(started, focus === null ? [] : [focus])
    assert.deepEqual(staged, ids.filter(id => id !== focus))
  }
})

test('maps an older builtin DSH profile onto the supported desktop backend', () => {
  assert.equal(desktopRuntimeBackend('builtin-antigravity', ['antigravity']), 'antigravity')
  assert.equal(desktopRuntimeBackend('builtin-antigravity', ['builtin-antigravity']), 'builtin-antigravity')
  assert.equal(desktopRuntimeBackend('builtin-antigravity', ['codex']), undefined)
  assert.equal(desktopRuntimeBackend('builtin-custom', ['custom']), undefined)
})

test('round trips keep different backends with overlapping native IDs in separate slots', () => {
  const terminal = { id: 1, backendKey: 'codex', sessionId: 'thread', sharedRuntime: false }
  const first = { ...terminal, id: 101, sharedRuntime: true, dshSessionId: 'codex-dsh' }
  const second = { ...first, id: 102, backendKey: 'antigravity', dshSessionId: 'agy-dsh' }
  const firstPass = partitionTuiTargets([first, second], [terminal], nativeSwitchIdentity)
  assert.deepEqual(firstPass, { toResume: [second], toDrop: [first] })
  const nextPass = partitionTuiTargets([first, second], [], nativeSwitchIdentity)
  assert.deepEqual(nextPass, { toResume: [first, second], toDrop: [] })
  for (const item of [first, second]) {
    const identity = openIdentityKeys({
      backend_key: item.backendKey, session_id: item.sessionId, dsh_session_id: item.dshSessionId,
    })
    assert.ok(identity.includes(`dsh-id:${item.dshSessionId}`))
    assert.equal(identity.some(key => key.includes(item === first ? second.dshSessionId : first.dshSessionId)), false)
  }
})
