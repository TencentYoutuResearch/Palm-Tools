import assert from 'node:assert/strict'
import test from 'node:test'
import { BOT_CHILD_PAGE_SIZE, childSessionPage, durableGuiMainSessionId, findPartnerTerminal, isBotInternalPath } from '../src/lib/bot_sidebar.ts'
import { guardViewport, terminalTasks } from '../src/lib/terminal_tasks.ts'

test('workspace grouping hides partner internals but preserves unrelated workspaces', () => {
  const hidden = (cwd: string) => isBotInternalPath(cwd, '/parts', ['/separate/bot_home'])
  for (const path of ['/home/test/.kode/pa', '/home/test/.kode/plugins/bots/.builder', '/parts/bot_12ab/src', '/separate/bot_home', 'C:\\Users\\test\\.kode\\plugins\\bots\\bot_12ab']) {
    assert.equal(hidden(path), true, path)
  }
  for (const path of ['/home/test/.kode/palm', '/parts-other', '/home/test/project/bot_12ab', '/separate/bot_home-old']) {
    assert.equal(hidden(path), false, path)
  }
})

test('disposal cancels queued terminal frames and timers and settles pending layout waits', async t => {
  let id = 0
  const frames = new Map<number, FrameRequestCallback>()
  const timers = new Map<number, () => void>()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      requestAnimationFrame: (cb: FrameRequestCallback) => { frames.set(++id, cb); return id },
      cancelAnimationFrame: (key: number) => frames.delete(key),
      setTimeout: (cb: () => void) => { timers.set(++id, cb); return id },
      clearTimeout: (key: number) => timers.delete(key),
    },
  })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  const tasks = terminalTasks()
  const layout = new Promise<void>((resolve) => tasks.frame(() => assert.fail('disposed frame ran'), resolve))
  tasks.timeout(() => assert.fail('disposed timer ran'), 50)
  const deferred = [...frames.values(), ...timers.values()]
  tasks.dispose()
  assert.equal(frames.size + timers.size, 0)
  for (const callback of deferred) callback(0)
  await layout
})

test('the viewport skips xterm callbacks until the renderer is ready and after disposal', () => {
  let healthy = false
  const calls: boolean[] = []
  const viewport = { syncScrollArea: (immediate = false) => calls.push(immediate) }
  guardViewport({ _core: { viewport } }, () => healthy)
  viewport.syncScrollArea()
  healthy = true
  viewport.syncScrollArea(true)
  healthy = false
  viewport.syncScrollArea()
  assert.deepEqual(calls, [true])
})

test('partner routing prefers its live local PTY over parked, exited and remote tabs', () => {
  const base = { backendKey: 'codex', title: 'Partner', model: 'auto', sessionId: 'main-thread' }
  const pty = { ...base, id: 4, transportKind: 'pty' as const }
  const parked = { ...base, id: 1, sharedRuntime: true }
  const unrelated = { ...base, id: 5, sessionId: 'child-thread' }
  assert.equal(findPartnerTerminal([
    parked,
    { ...base, id: 2, status: 'exited' },
    { ...base, id: 3, endpointId: { kind: 'remote', id: 'other-device' } },
    unrelated,
    pty,
  ], 'partner', ['main-thread']), pty)
  assert.equal(findPartnerTerminal([parked, unrelated], 'partner', ['main-thread']), undefined)
  assert.equal(findPartnerTerminal([{ ...unrelated, botId: 'partner' }], 'partner', [])?.id, 5)
})

test('a cold tab restores the bound main instead of an older tab with the same partner label', () => {
  const previous = { backendKey: 'antigravity', model: '', title: 'Partner', id: 1, botId: 'partner', sessionId: 'old-thread' }
  const cold = { ...previous, id: -1, cold: true, sessionId: 'current-thread', dshSessionId: 'original-dsh' }
  assert.equal(findPartnerTerminal([previous, cold], 'partner', ['original-dsh']), cold)
  assert.equal(findPartnerTerminal([previous], 'partner', ['original-dsh']), undefined)
})

test('childSessionPage reveals partner child sessions 5 at a time with counts', () => {
  const items = Array.from({ length: 12 }, (_, i) => i + 1)
  const first = childSessionPage(items)
  assert.equal(BOT_CHILD_PAGE_SIZE, 5)
  assert.deepEqual(first.visible, [1, 2, 3, 4, 5])
  assert.equal(first.shown, 5)
  assert.equal(first.total, 12)
  assert.equal(first.remaining, 7)
  assert.equal(first.nextStep, 5)
  assert.equal(first.nextLimit, 10)
  assert.equal(first.canExpand, true)
  assert.equal(first.canCollapse, false)

  const second = childSessionPage(items, first.nextLimit)
  assert.deepEqual(second.visible, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  assert.equal(second.remaining, 2)
  assert.equal(second.nextStep, 2)
  assert.equal(second.nextLimit, 12)
  assert.equal(second.canExpand, true)
  assert.equal(second.canCollapse, true)

  const third = childSessionPage(items, second.nextLimit)
  assert.deepEqual(third.visible, items)
  assert.equal(third.remaining, 0)
  assert.equal(third.canExpand, false)
  assert.equal(third.canCollapse, true)

  const small = childSessionPage([1, 2, 3])
  assert.deepEqual(small.visible, [1, 2, 3])
  assert.equal(small.canExpand, false)
  assert.equal(small.canCollapse, false)
})

test('durableGuiMainSessionId avoids overwriting an existing partner main session with ephemeral gui:<pid>:<seq>', () => {
  assert.equal(durableGuiMainSessionId({ guiRuntimeSessionId: 'gui:codex:abc', sessionId: 'abc' }, null, true), 'gui:codex:abc')
  assert.equal(durableGuiMainSessionId({ guiRuntimeSessionId: 'gui:56475:1', sessionId: 'thread-1' }, null, true), 'thread-1')
  assert.equal(durableGuiMainSessionId({ guiRuntimeSessionId: 'gui:56475:1', sessionId: null }, 'thread-1', true), 'thread-1')
  assert.equal(durableGuiMainSessionId({ guiRuntimeSessionId: 'gui:56475:1', sessionId: null }, null, true), null)
  assert.equal(durableGuiMainSessionId({ guiRuntimeSessionId: 'gui:56475:1', sessionId: null }, null, false), 'gui:56475:1')
})
