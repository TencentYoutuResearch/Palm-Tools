import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { coldFallbackTab } from '../src/lib/cold_restore.ts'
import {
  ViewClaimCoordinator,
  canAbsorbClearedFragment,
  consumeViewSessionRequest,
  createViewSessionRequest,
  resolveSwitchedViewSessionRequest,
  resolveViewSessionRef,
  sameShowSignature,
  viewClaimKey,
  type ViewSessionTabLike,
} from '../src/lib/extension_view_port.ts'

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

test('cold restore into view mode without an explicit open request passes sessionRef=undefined even after coldFallbackTab selects tabs[0]', () => {
  const cindyTab: ViewSessionTabLike = {
    id: 1001,
    sharedRuntime: true,
    backendKey: 'codex',
    dshSessionId: 'session-cindy',
    sessionId: 'thread-cindy',
    nativeThreadId: 'thread-cindy',
  }
  const partnerMainTab: ViewSessionTabLike = {
    id: 1002,
    sharedRuntime: true,
    backendKey: 'claude',
    dshSessionId: 'session-xiaozou-main',
    sessionId: 'thread-xiaozou',
    nativeThreadId: 'thread-xiaozou',
  }
  const tabs = [cindyTab, partnerMainTab]

  // syncSharedSessions() picks tabs[0] (Cindy) when activeId starts as null.
  const fallbackSelected = coldFallbackTab(tabs)
  assert.equal(fallbackSelected?.id, cindyTab.id)

  // Without an explicit user open request, ExtensionViewPort must receive undefined
  // so DSH restores dsh.sessions.current (e.g. partnerMainTab) instead of #kode-open-session=session-cindy.
  assert.equal(resolveViewSessionRef(null, fallbackSelected, tabs), undefined)
  assert.equal(resolveViewSessionRef(null, partnerMainTab, tabs), undefined)
})

test('explicitly selecting a session, bot or notification resolves its dshSessionId and consumes once applied', () => {
  const cindyTab: ViewSessionTabLike = {
    id: 1001,
    sharedRuntime: true,
    backendKey: 'codex',
    dshSessionId: 'session-cindy',
    sessionId: 'thread-cindy',
  }
  const partnerMainTab: ViewSessionTabLike = {
    id: 1002,
    sharedRuntime: true,
    backendKey: 'claude',
    dshSessionId: 'session-xiaozou-main',
    sessionId: 'thread-xiaozou',
  }
  const tabs = [cindyTab, partnerMainTab]

  // User clicks notification / bot entry / sidebar tab for partnerMainTab (or even tabs[0] explicitly).
  const reqPartner = createViewSessionRequest(partnerMainTab)
  assert.ok(reqPartner)
  assert.equal(resolveViewSessionRef(reqPartner, partnerMainTab, tabs), 'session-xiaozou-main')

  // Once ExtensionViewPort delivers the fragment, consuming clears the request to null
  // so native DSH internal switches are never overwritten on later remounts or overlays.
  const afterApplied = consumeViewSessionRequest(reqPartner, 'session-xiaozou-main', partnerMainTab, tabs)
  assert.equal(afterApplied, null)
  assert.equal(resolveViewSessionRef(afterApplied, partnerMainTab, tabs), undefined)

  // If the user switches to another session inside DSH and later clicks a new notification
  // for partnerMainTab again, a fresh explicit request delivers session-xiaozou-main again.
  const reRequested = createViewSessionRequest(partnerMainTab)
  assert.equal(resolveViewSessionRef(reRequested, partnerMainTab, tabs), 'session-xiaozou-main')

  // Out-of-order safety: an in-flight completion for an older target never clears a newer request.
  const reqCindy = createViewSessionRequest(cindyTab)
  assert.equal(
    consumeViewSessionRequest(reqCindy, 'session-xiaozou-main', cindyTab, tabs),
    reqCindy,
  )
  assert.equal(resolveViewSessionRef(reqCindy, cindyTab, tabs), 'session-cindy')
})

test('explicitly opening a cold placeholder tab in view mode resolves once imported into DSH', () => {
  const existingShared: ViewSessionTabLike = {
    id: 1001,
    sharedRuntime: true,
    backendKey: 'codex',
    dshSessionId: 'session-cindy',
    sessionId: 'thread-cindy',
  }
  const coldPlaceholder: ViewSessionTabLike = {
    id: -3,
    sharedRuntime: false,
    backendKey: 'codex',
    sessionId: 'thread-restored',
    endpointId: { kind: 'local' },
  }

  const req = createViewSessionRequest(coldPlaceholder)
  assert.ok(req)
  // While still importing, never leak an unrelated shared tab's dshSessionId.
  assert.equal(resolveViewSessionRef(req, coldPlaceholder, [existingShared, coldPlaceholder]), undefined)

  const importedShared: ViewSessionTabLike = {
    id: 2003,
    sharedRuntime: true,
    backendKey: 'builtin-codex',
    dshSessionId: 'session-restored-2003',
    nativeThreadId: 'thread-restored',
    sessionId: 'thread-restored',
  }
  // Resolves both as soon as syncSharedSessions publishes the shared tab and after adoptColdTab swaps activeTab.
  assert.equal(
    resolveViewSessionRef(req, coldPlaceholder, [existingShared, coldPlaceholder, importedShared]),
    'session-restored-2003',
  )
  assert.equal(
    resolveViewSessionRef(req, importedShared, [existingShared, importedShared]),
    'session-restored-2003',
  )

  // Remote SSH tabs and blank unprompted tabs never create a DSH session request.
  assert.equal(
    createViewSessionRequest({ id: 9, sharedRuntime: false, sessionId: 'remote-sid', endpointId: { kind: 'remote' } }),
    null,
  )
  assert.equal(
    createViewSessionRequest({ id: 10, sharedRuntime: false, sessionId: null, endpointId: { kind: 'local' } }),
    null,
  )
})

test('TUI -> View switch passes the migrated sessionRef only when TUI had an active tab that moved to DSH', () => {
  const cindyTab: ViewSessionTabLike = {
    id: 1001,
    sharedRuntime: true,
    backendKey: 'codex',
    dshSessionId: 'session-cindy',
    sessionId: 'thread-cindy',
  }

  // 1. Live PTY tab in TUI migrates into DSH -> opens that migrated DSH conversation.
  const tuiPtyTab: ViewSessionTabLike = {
    id: 5,
    sharedRuntime: false,
    backendKey: 'claude',
    sessionId: 'thread-tui-5',
    endpointId: { kind: 'local' },
  }
  const migratedDshTab: ViewSessionTabLike = {
    id: 2005,
    sharedRuntime: true,
    backendKey: 'claude',
    dshSessionId: 'session-migrated-5',
    nativeThreadId: 'thread-tui-5',
    sessionId: 'thread-tui-5',
  }
  const sourceFromPty = createViewSessionRequest(tuiPtyTab)
  const switchedFromPty = resolveSwitchedViewSessionRequest(sourceFromPty, migratedDshTab, [cindyTab, migratedDshTab])
  assert.equal(resolveViewSessionRef(switchedFromPty, migratedDshTab, [cindyTab, migratedDshTab]), 'session-migrated-5')

  // 2. Parked sharedRuntime tab in TUI ("Open DSH") -> opens that parked DSH conversation.
  const parkedDshTab: ViewSessionTabLike = {
    id: 1002,
    sharedRuntime: true,
    backendKey: 'claude',
    dshSessionId: 'session-parked-2',
    sessionId: 'thread-parked-2',
  }
  const switchedFromParked = resolveSwitchedViewSessionRequest(
    createViewSessionRequest(parkedDshTab),
    parkedDshTab,
    [cindyTab, parkedDshTab],
  )
  assert.equal(resolveViewSessionRef(switchedFromParked, parkedDshTab, [cindyTab, parkedDshTab]), 'session-parked-2')

  // 3. TUI had no active tab (null), and prepareViewRestore -> coldFallbackTab selected tabs[0] (Cindy) -> undefined.
  const switchedFromEmptyTui = resolveSwitchedViewSessionRequest(null, cindyTab, [cindyTab])
  assert.equal(switchedFromEmptyTui, null)
  assert.equal(resolveViewSessionRef(switchedFromEmptyTui, cindyTab, [cindyTab]), undefined)

  // 4. TUI tab failed migration (or stayed busy in PTY) and activeTab fell back to unrelated Cindy -> undefined.
  const switchedAfterFailure = resolveSwitchedViewSessionRequest(sourceFromPty, cindyTab, [cindyTab])
  assert.equal(switchedAfterFailure, null)
  assert.equal(resolveViewSessionRef(switchedAfterFailure, cindyTab, [cindyTab]), undefined)
})

test('canAbsorbClearedFragment settles consumed sessionRef without redundant showView IPC while allowing re-open', () => {
  const activeWithSession = {
    extension: 'kode.new-ui',
    view: 'dsh',
    fragment: 'kode-open-session=session-xiaozou',
    attempt: 0,
  }
  const cleared = {
    extension: 'kode.new-ui',
    view: 'dsh',
    fragment: null,
    attempt: 0,
  }
  const anotherSession = {
    extension: 'kode.new-ui',
    view: 'dsh',
    fragment: 'kode-open-session=session-other',
    attempt: 0,
  }

  assert.equal(canAbsorbClearedFragment(activeWithSession, cleared, 'ready'), true)
  // Must NOT absorb while still starting (a cancellation mid-start must supersede the claim) or on error/retry.
  assert.equal(canAbsorbClearedFragment(activeWithSession, cleared, 'starting'), false)
  assert.equal(canAbsorbClearedFragment(activeWithSession, cleared, 'error'), false)
  assert.equal(canAbsorbClearedFragment(activeWithSession, { ...cleared, attempt: 1 }, 'ready'), false)
  assert.equal(canAbsorbClearedFragment(activeWithSession, anotherSession, 'ready'), false)
  // Once settled to `cleared`, re-requesting the exact same session has a distinct signature and triggers show().
  assert.equal(sameShowSignature(cleared, activeWithSession), false)
})

test('App.svelte and ExtensionViewPort.svelte wire explicit one-shot dshSessionRef instead of raw $activeTab fallback', () => {
  const appSource = readFileSync(new URL('../src/App.svelte', import.meta.url), 'utf8')
  const portSource = readFileSync(new URL('../src/lib/ExtensionViewPort.svelte', import.meta.url), 'utf8')

  assert.equal(
    appSource.includes('sessionRef={$activeTab?.sharedRuntime ? $activeTab.dshSessionId : undefined}'),
    false,
    'App.svelte must not pass coldFallbackTab-selected $activeTab directly as sessionRef',
  )
  assert.match(appSource, /<ExtensionViewPort\s+target=\{dshView\}\s+sessionRef=\{dshSessionRef\}\s+onSessionRefApplied=\{consumeAppliedViewSessionRef\}/)
  assert.match(appSource, /resolveViewSessionRef\(viewSessionRequest,\s*\$activeTab,\s*\$tabs\)/)
  assert.match(appSource, /resolveSwitchedViewSessionRequest\(/)
  assert.match(portSource, /if \(nextFragment === null\) applied = null/)
  assert.match(portSource, /if \(session && next\) onSessionRefApplied\?\.\(session\)/)
})
