import assert from 'node:assert/strict'
import test from 'node:test'
import { ViewClaimCoordinator, sameShowSignature, viewClaimKey } from '../src/lib/extension_view_port.ts'

function createManualMicrotaskQueue() {
  const queue: Array<() => void> = []
  return {
    schedule: (fn: () => void) => { queue.push(fn) },
    flush: () => {
      while (queue.length) {
        const next = queue.shift()!
        next()
      }
    },
  }
}

test('tab switch between two ports of the same extension cancels deferred hideViews', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: string[] = []

  const tab1 = coordinator.acquire('kode.new-ui')
  // Tab 1 unmounts before Tab 2 mounts in the same reactive flush.
  coordinator.release('kode.new-ui', tab1, () => hides.push('kode.new-ui'))
  const tab2 = coordinator.acquire('kode.new-ui')
  mt.flush()

  assert.equal(tab2 > tab1, true)
  assert.deepEqual(hides, [])
  assert.equal(coordinator.isLatest('kode.new-ui', tab2), true)
})

test('modal overlay or switch to TUI hides the view once microtask flushes when no sibling claims it', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: string[] = []

  const claim = coordinator.acquire('kode.new-ui')
  coordinator.release('kode.new-ui', claim, () => hides.push('kode.new-ui'))
  assert.deepEqual(hides, [])
  mt.flush()

  assert.deepEqual(hides, ['kode.new-ui'])
})

test('claims keyed by viewClaimKey isolate multiple views/panels of the same extension', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: Array<[string, string]> = []

  const mainKey = viewClaimKey('kode.new-ui', 'dsh')
  const panelKey = viewClaimKey('kode.new-ui', 'panel')
  assert.notEqual(mainKey, panelKey)

  const mainClaim = coordinator.acquire(mainKey)
  // Switching from dsh view to another panel in the same extension must NOT cancel hiding dsh.
  coordinator.release(mainKey, mainClaim, () => hides.push(['kode.new-ui', 'dsh']))
  const panelClaim = coordinator.acquire(panelKey)
  mt.flush()

  assert.deepEqual(hides, [['kode.new-ui', 'dsh']])
  assert.equal(coordinator.isLatest(panelKey, panelClaim), true)

  // A late show for the old view still hides only that old view without touching the active panel.
  coordinator.settleLate(mainKey, mainClaim, () => hides.push(['kode.new-ui', 'dsh-late']))
  mt.flush()
  assert.deepEqual(hides, [['kode.new-ui', 'dsh'], ['kode.new-ui', 'dsh-late']])
  assert.equal(coordinator.isLatest(panelKey, panelClaim), true)
})

test('stale port release cannot hide a view already claimed by a newer port', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: string[] = []

  const first = coordinator.acquire('kode.new-ui')
  const second = coordinator.acquire('kode.new-ui')
  const scheduled = coordinator.release('kode.new-ui', first, () => hides.push('kode.new-ui'))
  mt.flush()

  assert.equal(scheduled, false)
  assert.equal(coordinator.isLatest('kode.new-ui', second), true)
  assert.deepEqual(hides, [])
})

test('settleLate hides a late show only if no newer port has claimed the extension since', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: string[] = []

  const claim1 = coordinator.acquire('kode.new-ui')
  // Port 1 released (e.g. modal opened) while showView was in flight; showView lands later.
  coordinator.settleLate('kode.new-ui', claim1, () => hides.push('late-1'))
  mt.flush()
  assert.deepEqual(hides, ['late-1'])

  // If Port 2 claimed meanwhile, Port 1 settling late must not hide Port 2's view.
  const claim2 = coordinator.acquire('kode.new-ui')
  const claim3 = coordinator.acquire('kode.new-ui')
  coordinator.settleLate('kode.new-ui', claim2, () => hides.push('late-2'))
  mt.flush()
  assert.equal(coordinator.isLatest('kode.new-ui', claim3), true)
  assert.deepEqual(hides, ['late-1'])
})

test('claims are isolated per extension so mounting another extension panel still hides dsh', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: string[] = []

  const dshClaim = coordinator.acquire('kode.new-ui')
  coordinator.release('kode.new-ui', dshClaim, () => hides.push('kode.new-ui'))
  coordinator.acquire('kode.other-panel')
  mt.flush()

  assert.deepEqual(hides, ['kode.new-ui'])
})

test('claims keyed by viewClaimKey isolate multiple views/panels of the same extension', () => {
  const mt = createManualMicrotaskQueue()
  const coordinator = new ViewClaimCoordinator(mt.schedule)
  const hides: Array<[string, string]> = []

  const mainKey = viewClaimKey('kode.new-ui', 'dsh')
  const panelKey = viewClaimKey('kode.new-ui', 'panel')
  assert.notEqual(mainKey, panelKey)

  const mainClaim = coordinator.acquire(mainKey)
  // Switching from dsh view to another panel in the same extension must NOT cancel hiding dsh.
  coordinator.release(mainKey, mainClaim, () => hides.push(['kode.new-ui', 'dsh']))
  const panelClaim = coordinator.acquire(panelKey)
  mt.flush()

  assert.deepEqual(hides, [['kode.new-ui', 'dsh']])
  assert.equal(coordinator.isLatest(panelKey, panelClaim), true)

  // A late show for the old view still hides only that old view without touching the active panel.
  coordinator.settleLate(mainKey, mainClaim, () => hides.push(['kode.new-ui', 'dsh-late']))
  mt.flush()
  assert.deepEqual(hides, [['kode.new-ui', 'dsh'], ['kode.new-ui', 'dsh-late']])
  assert.equal(coordinator.isLatest(panelKey, panelClaim), true)
})

test('sameShowSignature detects redundant $effect re-entries versus real target or fragment changes', () => {
  const base = { extension: 'kode.new-ui', view: 'dsh', fragment: 'kode-open-session=1', attempt: 0 }
  assert.equal(sameShowSignature(null, base), false)
  assert.equal(sameShowSignature(base, { ...base }), true)
  assert.equal(sameShowSignature(base, { ...base, fragment: 'kode-open-session=2' }), false)
  assert.equal(sameShowSignature(base, { ...base, attempt: 1 }), false)
  assert.equal(sameShowSignature(base, { ...base, view: 'panel' }), false)
})

test('default ViewClaimCoordinator() schedules real microtasks and cancels when re-acquired in the same turn', async () => {
  const coordinator = new ViewClaimCoordinator()
  const hides: string[] = []

  const claim1 = coordinator.acquire('kode.new-ui')
  assert.equal(coordinator.release('kode.new-ui', claim1, () => hides.push('cancelled')), true)
  const claim2 = coordinator.acquire('kode.new-ui')
  await new Promise<void>((resolve) => queueMicrotask(resolve))

  assert.deepEqual(hides, [])
  assert.equal(coordinator.isLatest('kode.new-ui', claim2), true)

  assert.equal(coordinator.release('kode.new-ui', claim2, () => hides.push('hidden')), true)
  assert.deepEqual(hides, [])
  await new Promise<void>((resolve) => queueMicrotask(resolve))

  assert.deepEqual(hides, ['hidden'])
})

test('release invokes scheduleMicrotask without ViewClaimCoordinator receiver (WebIDL Illegal invocation regression)', async () => {
  const originalQueueMicrotask = globalThis.queueMicrotask
  let checkedCalls = 0

  function strictWebIdlQueueMicrotask(this: unknown, fn: () => void) {
    if (this instanceof ViewClaimCoordinator || (this !== undefined && this !== globalThis)) {
      throw new TypeError('Illegal invocation')
    }
    checkedCalls += 1
    originalQueueMicrotask(fn)
  }

  assert.throws(
    () => strictWebIdlQueueMicrotask.call(new ViewClaimCoordinator(), () => {}),
    new TypeError('Illegal invocation'),
  )

  const injectedCoordinator = new ViewClaimCoordinator(strictWebIdlQueueMicrotask)
  const hides: string[] = []
  const injectedClaim = injectedCoordinator.acquire('kode.new-ui')
  assert.equal(injectedCoordinator.release('kode.new-ui', injectedClaim, () => hides.push('injected')), true)
  await new Promise<void>((resolve) => originalQueueMicrotask(resolve))
  assert.deepEqual(hides, ['injected'])

  globalThis.queueMicrotask = strictWebIdlQueueMicrotask
  try {
    const defaultCoordinator = new ViewClaimCoordinator()
    const defaultClaim = defaultCoordinator.acquire('kode.new-ui')
    assert.equal(defaultCoordinator.release('kode.new-ui', defaultClaim, () => hides.push('default')), true)
    await new Promise<void>((resolve) => originalQueueMicrotask(resolve))
  } finally {
    globalThis.queueMicrotask = originalQueueMicrotask
  }

  assert.equal(checkedCalls, 2)
  assert.deepEqual(hides, ['injected', 'default'])
})
