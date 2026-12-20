import assert from 'node:assert/strict'
import test from 'node:test'
import { findPartnerTerminal, isBotInternalPath } from '../src/lib/bot_sidebar.ts'
import { guardViewport, terminalTasks } from '../src/lib/terminal_tasks.ts'

test('workspace grouping hides partner internals but preserves unrelated workspaces', () => {
  const hidden = (cwd: string) => isBotInternalPath(cwd, '/parts', ['/separate/bot_home'])
  for (const path of ['/home/test/.kode/plugins/bots/.builder', '/parts/bot_12ab/src', '/separate/bot_home', 'C:\\Users\\test\\.kode\\plugins\\bots\\bot_12ab']) {
    assert.equal(hidden(path), true, path)
  }
  for (const path of ['/parts-other', '/home/test/project/bot_12ab', '/separate/bot_home-old']) {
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
