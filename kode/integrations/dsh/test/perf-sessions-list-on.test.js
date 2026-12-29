import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

function evalWithScope(code, bindings = {}) {
  const keys = Object.keys(bindings).filter(k => k !== 'globalThis')
  const fakeGlobal = Object.hasOwn(bindings, 'globalThis')
    ? bindings.globalThis
    : Object.assign(Object.create(globalThis), bindings)
  return new Function('globalThis', ...keys, code)(fakeGlobal, ...keys.map(k => bindings[k]))
}

const readAgentFile = name => readFile(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')

const [agentClientSource, workspaceSidebarSource, sessionMessagingSource, sessionPanelSource] = await Promise.all([
  readFile(new URL('../src/agent-client.js', import.meta.url), 'utf8'),
  readAgentFile('workspace-sidebar.js'),
  readAgentFile('session-messaging.js'),
  readAgentFile('session-panel.js'),
])

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function createHooksHarness() {
  const slots = []
  let idx = 0
  let subscribes = 0
  const notifications = []
  const pendingEffects = []

  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const useRef = initial => {
    const slot = idx++
    if (slot >= slots.length) slots.push({ kind: 'ref', ref: { current: initial } })
    return slots[slot].ref
  }
  const useCallback = (fn, deps) => {
    const slot = idx++
    if (slot >= slots.length || !sameDeps(slots[slot].deps, deps)) slots[slot] = { kind: 'cb', fn, deps }
    return slots[slot].fn
  }
  const useEffect = (fn, deps) => {
    const slot = idx++
    const prev = slots[slot]
    if (slot >= slots.length) slots.push({ kind: 'effect', deps: null, cleanup: null })
    if (!prev || !deps || !sameDeps(prev.deps, deps)) {
      pendingEffects.push(() => {
        prev?.cleanup?.()
        const cleanup = fn()
        slots[slot] = { kind: 'effect', deps, cleanup: typeof cleanup === 'function' ? cleanup : null }
      })
    }
  }
  const useSyncExternalStore = (subscribe, getSnapshot) => {
    const slot = idx++
    const first = getSnapshot()
    const second = getSnapshot()
    if (!Object.is(first, second)) {
      throw new Error('Minified React error #185: unstable getSnapshot')
    }
    const prev = slots[slot]
    if (!prev || prev.subscribe !== subscribe) {
      prev?.unsubscribe?.()
      subscribes += 1
      const onNotify = () => {
        notifications.push({ slot, before: slots[slot].value, after: getSnapshot() })
        slots[slot].value = getSnapshot()
      }
      const unsub = subscribe(onNotify)
      slots[slot] = { kind: 'sync', subscribe, getSnapshot, value: first, unsubscribe: typeof unsub === 'function' ? unsub : () => {} }
    } else {
      prev.getSnapshot = getSnapshot
      prev.value = first
    }
    return first
  }
  const runRender = (fn, { commit = true } = {}) => {
    idx = 0
    pendingEffects.length = 0
    const result = fn()
    if (commit) {
      while (pendingEffects.length) pendingEffects.shift()()
    } else {
      pendingEffects.length = 0
    }
    return result
  }
  const unmount = () => {
    for (const slot of slots) {
      if (slot?.kind === 'effect') slot.cleanup?.()
      if (slot?.kind === 'sync') slot.unsubscribe?.()
    }
  }
  return {
    React: { useRef, useCallback, useEffect, useSyncExternalStore },
    useRef, useCallback, useEffect, useSyncExternalStore,
    runRender,
    unmount,
    notifications,
    subscribes: () => subscribes,
  }
}

test('sameWorkspaceSessionList compares ids by value instead of reference while preserving byId equality semantics', () => {
  const slice = between(workspaceSidebarSource, '  function sameWorkspaceSessionList(', '  // The native catalogs')
  const sameWorkspaceSessionList = evalWithScope(`${slice}\nreturn sameWorkspaceSessionList`, { Object, Array })

  const projections = { s1: { values: { title: 'A' } } }
  const row1 = { id: 's1', title: 'Alpha', retainedBy: { mainView: 1, commandCatalog: 0 } }
  const row2 = { id: 's2', title: 'Beta', retainedBy: { mainView: 1 } }
  const before = {
    phase: 'ready',
    ids: ['s1', 's2'],
    byId: { s1: row1, s2: row2 },
    projectionsBySession: projections,
  }

  // Fresh ids array instance with identical content & unchanged byId -> true (fixes upstream projectList() always allocating ids = []).
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s1', 's2'],
    byId: before.byId,
    projectionsBySession: projections,
  }), true)

  // Fresh ids array + fresh byId where only non-mainView retainedBy changed -> true.
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', title: 'Alpha', retainedBy: { mainView: 1, commandCatalog: 2 } },
      s2: row2,
    },
    projectionsBySession: projections,
  }), true)

  // Order change in ids -> false.
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s2', 's1'],
    byId: before.byId,
    projectionsBySession: projections,
  }), false)

  // Length change in ids -> false.
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s1'],
    byId: before.byId,
    projectionsBySession: projections,
  }), false)

  // retainedBy.mainView change -> false.
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', title: 'Alpha', retainedBy: { mainView: 0 } },
      s2: row2,
    },
    projectionsBySession: projections,
  }), false)

  // Title change in byId -> false.
  assert.equal(sameWorkspaceSessionList(before, {
    phase: 'ready',
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', title: 'Alpha Renamed', retainedBy: { mainView: 1 } },
      s2: row2,
    },
    projectionsBySession: projections,
  }), false)
})

test('useNames shares one sessions.list listener across cards and notifies only cards whose watched session identity changed', () => {
  const slice = between(sessionMessagingSource, '  function useNames(', '  // Presentation only')
  const listListeners = new Set()
  let listSubscribeCalls = 0
  let listState = {
    ids: ['s1', 's2', 's-bg'],
    byId: {
      s1: { title: 'Card One', running: false, retainedBy: { mainView: 1 } },
      s2: { title: 'Card Two', running: false, retainedBy: { mainView: 1 } },
      's-bg': { title: 'Background Task', running: true },
    },
  }
  const sessions = {
    list: {
      subscribe(fn) {
        listSubscribeCalls += 1
        listListeners.add(fn)
        return () => listListeners.delete(fn)
      },
      getSnapshot: () => listState,
    },
  }
  const emitList = nextState => {
    listState = nextState
    for (const fn of [...listListeners]) fn()
  }

  const cardA = createHooksHarness()
  const cardB = createHooksHarness()
  let activeHooks = cardA
  const namesSnap = { nodeId: 'local-node', sessions: [], error: '' }
  const sandbox = {
    Object, Array, Set, Map, WeakMap,
    React: {
      useRef: (...args) => activeHooks.useRef(...args),
      useCallback: (...args) => activeHooks.useCallback(...args),
      useEffect: (...args) => activeHooks.useEffect(...args),
      useSyncExternalStore: (...args) => activeHooks.useSyncExternalStore(...args),
    },
    useRef: (...args) => activeHooks.useRef(...args),
    useEffect: (...args) => activeHooks.useEffect(...args),
    useSyncExternalStore: (...args) => activeHooks.useSyncExternalStore(...args),
    namesStore: { subscribe: () => () => {}, getSnapshot: () => namesSnap },
    sessionTreeStore: { listeners: new Set(), links: [] },
    refreshNames: () => Promise.resolve(),
    NAMES_EVENT_THROTTLE_MS: 800,
    resolvePeerHostScope: () => ({ isLocalHost: true, isCurrentHost: true, viewingLocalHost: true, currentHostId: 'local', targetNode: 'local-node', rawNode: 'local-node' }),
    cleanSessionTitle: s => (typeof s === 'string' ? s.trim() : ''),
  }
  const useNames = evalWithScope(`${slice};\nreturn useNames`, sandbox)

  // Mount Card A watching s1, and Card B watching s2.
  activeHooks = cardA
  const nameA = cardA.runRender(() => {
    const fn = useNames(sessions)
    return fn('local-node', 's1')
  })
  assert.equal(nameA, 'Card One')

  activeHooks = cardB
  const nameB = cardB.runRender(() => {
    const fn = useNames(sessions)
    return fn('local-node', 's2')
  })
  assert.equal(nameB, 'Card Two')

  assert.equal(listSubscribeCalls, 1, 'multiple mounted cards share a single sessions.list subscription')
  assert.equal(listListeners.size, 1)

  // Unrelated background session changes & status-only ticks on s1/s2 MUST NOT notify either card.
  emitList({
    ids: ['s1', 's2', 's-bg', 's-new-bg'],
    byId: {
      s1: { title: 'Card One', running: true, updatedAt: 999, retainedBy: { mainView: 1, commandCatalog: 3 } },
      s2: { title: 'Card Two', running: true, updatedAt: 999 },
      's-bg': { title: 'Background Renamed', running: false },
      's-new-bg': { title: 'New Background Session', running: true },
    },
  })
  assert.equal(cardA.notifications.length, 0, 'card A ignores unrelated sessions and non-identity fields')
  assert.equal(cardB.notifications.length, 0, 'card B ignores unrelated sessions and non-identity fields')

  // Updating s1's title notifies ONLY Card A, never Card B.
  emitList({
    ids: ['s1', 's2', 's-bg', 's-new-bg'],
    byId: {
      ...listState.byId,
      s1: { title: 'Card One Renamed', running: true },
    },
  })
  assert.equal(cardA.notifications.length, 1, 'card A updates when its watched session title changes')
  assert.equal(cardB.notifications.length, 0, 'card B does not re-render when s1 changes')

  activeHooks = cardA
  const nameA2 = cardA.runRender(() => useNames(sessions)('local-node', 's1'))
  assert.equal(nameA2, 'Card One Renamed')
  assert.equal(cardA.subscribes(), 3, 're-rendering card A does not churn subscriptions')

  // Unmounting both cards releases the shared sessions.list listener cleanly.
  cardA.unmount()
  assert.equal(listListeners.size, 1, 'hub keeps listener while card B is still mounted')
  cardB.unmount()
  assert.equal(listListeners.size, 0, 'hub unsubscribes from sessions.list once last card unmounts')
})

test('FilteredSubagentCatalog forwards optional equal comparator to useSessions alongside filtered state', () => {
  const slice = between(sessionPanelSource, '  const nativeCatalogCache =', '  function NativeSubagentTool(')
  const calls = []
  let capturedUseSessions
  const sandbox = {
    WeakMap, Object, Array,
    React: { useCallback: fn => fn },
    h: (type, props) => { capturedUseSessions = props.useSessions; return { type, props } },
  }
  const FilteredSubagentCatalog = evalWithScope(`${slice}\nreturn FilteredSubagentCatalog`, sandbox)
  const rawState = {
    ids: ['s1'],
    byId: { s1: { id: 's1' } },
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'kode-native:legacy', mode: 'external' },
            { id: 'sub-1', mode: 'internal' },
          ],
        },
      },
    },
  }
  const useSessions = (select, equal) => {
    calls.push({ select, equal })
    return select(rawState)
  }
  FilteredSubagentCatalog({ native: 'NativeView', useSessions, sessionId: 's1' })
  assert.equal(typeof capturedUseSessions, 'function')

  const customEqual = (a, b) => a === b
  const result = capturedUseSessions(state => state.projectionsBySession.s1.values.subagentCatalog, customEqual)
  assert.deepEqual(result, [{ id: 'sub-1', mode: 'internal' }])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].equal, customEqual, 'optional equal comparator is forwarded to useSessions')
})

test('useNames keeps >256 active watchers without full wipe, evicts incrementally via LRU, and avoids abandoned-render watcher leaks', () => {
  const slice = between(sessionMessagingSource, '  function useNames(', '  // Presentation only')
  const listListeners = new Set()
  const byId = {}
  for (let i = 0; i < 310; i += 1) {
    byId[`s-${i}`] = { title: `Session ${i}` }
  }
  let listState = { ids: Object.keys(byId), byId }
  const sessions = {
    list: {
      subscribe(fn) {
        listListeners.add(fn)
        return () => listListeners.delete(fn)
      },
      getSnapshot: () => listState,
    },
  }
  const emitRename = (sid, title) => {
    listState = {
      ids: listState.ids,
      byId: { ...listState.byId, [sid]: { title } },
    }
    for (const fn of [...listListeners]) fn()
  }

  const hooks = createHooksHarness()
  const namesSnap = { nodeId: 'local-node', sessions: [], error: '' }
  const sandbox = {
    Object, Array, Set, Map, WeakMap,
    React: hooks.React,
    useRef: hooks.useRef,
    useEffect: hooks.useEffect,
    useSyncExternalStore: hooks.useSyncExternalStore,
    namesStore: { subscribe: () => () => {}, getSnapshot: () => namesSnap },
    sessionTreeStore: { listeners: new Set(), links: [] },
    refreshNames: () => Promise.resolve(),
    NAMES_EVENT_THROTTLE_MS: 800,
    resolvePeerHostScope: () => ({ isLocalHost: true, isCurrentHost: true, viewingLocalHost: true, currentHostId: 'local', targetNode: 'local-node', rawNode: 'local-node' }),
    cleanSessionTitle: s => (typeof s === 'string' ? s.trim() : ''),
  }
  // 1) Abandoned (uncommitted) render does not leak watcher for s-305.
  const useNames = evalWithScope(`${slice};\nreturn useNames`, sandbox)
  hooks.runRender(() => useNames(sessions)('local-node', 's-305'), { commit: false })
  emitRename('s-305', 'Ghost Renamed')
  assert.equal(hooks.notifications.length, 0, 'abandoned render must not register stale watchers')

  // 2) Single committed render with 300 distinct sessions retains ALL 300 active watchers (no wipe at 257).
  hooks.runRender(() => {
    const nameOf = useNames(sessions)
    for (let i = 0; i < 300; i += 1) nameOf('local-node', `s-${i}`)
  })
  emitRename('s-0', 'Session 0 Updated')
  assert.equal(hooks.notifications.length, 1, 'earliest session s-0 stays watched when 300 sessions render together')
  emitRename('s-299', 'Session 299 Updated')
  assert.equal(hooks.notifications.length, 2, 'latest session s-299 stays watched')

  // 3) Incremental LRU across commits: render 200 items then 100 new items while re-touching s-0 -> keeps 256 MRU (including s-0 & s-45..s-299), evicts only s-1..s-44.
  const hooksLru = createHooksHarness()
  const sandboxLru = {
    ...sandbox,
    React: hooksLru.React,
    useRef: hooksLru.useRef,
    useEffect: hooksLru.useEffect,
    useSyncExternalStore: hooksLru.useSyncExternalStore,
  }
  const useNamesLru = evalWithScope(`${slice};\nreturn useNames`, sandboxLru)
  hooksLru.runRender(() => {
    const nameOf = useNamesLru(sessions)
    for (let i = 0; i < 200; i += 1) nameOf('local-node', `s-${i}`)
  })
  hooksLru.runRender(() => {
    const nameOf = useNamesLru(sessions)
    nameOf('local-node', 's-0')
    for (let i = 200; i < 300; i += 1) nameOf('local-node', `s-${i}`)
  })
  // Evicted oldest untouched entry s-1 does not trigger notification.
  emitRename('s-1', 'Evicted Renamed')
  assert.equal(hooksLru.notifications.length, 0, 'oldest untouched LRU entry s-1 is evicted incrementally')
  // Re-touched s-0, retained mid entry s-50, and newest s-299 all remain watched.
  emitRename('s-0', 'Session 0 MRU')
  assert.equal(hooksLru.notifications.length, 1, 're-touched early entry s-0 stays watched via LRU')
  emitRename('s-50', 'Session 50 Retained')
  assert.equal(hooksLru.notifications.length, 2, 'non-evicted earlier entry s-50 stays watched (no full wipe)')
  emitRename('s-299', 'Session 299 MRU')
  assert.equal(hooksLru.notifications.length, 3, 'latest entry s-299 stays watched')

  // 4) Render-to-commit drift: if sessions.list changes between render and commit effect, effect detects drift using live getSnapshot().
  const hooksDrift = createHooksHarness()
  const sandboxDrift = {
    ...sandbox,
    React: hooksDrift.React,
    useRef: hooksDrift.useRef,
    useEffect: hooksDrift.useEffect,
    useSyncExternalStore: hooksDrift.useSyncExternalStore,
  }
  const useNamesDrift = evalWithScope(`${slice};\nreturn useNames`, sandboxDrift)
  let nameOfMidRender
  hooksDrift.runRender(() => {
    nameOfMidRender = useNamesDrift(sessions)
    assert.equal(nameOfMidRender('local-node', 's-10'), 'Session 10')
    // Mutate snapshot before commit effect runs (simulates concurrent update between render and commit).
    listState = { ids: listState.ids, byId: { ...listState.byId, 's-10': { title: 'Session 10 Live Commit' } } }
  })
  assert.equal(hooksDrift.notifications.length, 1, 'commit effect detects drift against live list.getSnapshot()')

  hooks.unmount()
  hooksLru.unmount()
  hooksDrift.unmount()
})

test('agent-client immediate align preserves pendingNamesRefresh and enforces 600ms max-wait under sustained bursts', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  const start = agentClientSource.indexOf("    ctx.inject(['kodeTransport']")
  const end = agentClientSource.indexOf("    ctx.slots.inject('conversation.input.activity'", start)
  let refreshes = 0, treeReads = 0, nameReads = 0, directory, dispose
  const winListeners = new Map()
  const transport = { current: 'local', path: path => path, subscribe: () => () => {} }
  evalWithScope(agentClientSource.slice(start, end), {
    Date,
    setTimeout,
    clearTimeout,
    transport,
    API: '/api/kode',
    nameListeners: new Set([() => {}]),
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    NAMES_EVENT_THROTTLE_MS: 800,
    refreshNames: options => { assert.equal(options.minIntervalMs, 800); nameReads += 1 },
    refreshWorkspaceDirectory: options => { assert.equal(options.invalidated, true); refreshes += 1 },
    refreshSessionTree: options => { assert.ok(options.force && options.invalidated); treeReads += 1 },
    window: {
      addEventListener: (name, cb) => winListeners.set(name, cb),
      removeEventListener: name => winListeners.delete(name),
    },
    console: { warn: () => {} },
    ctx: {
      get: () => ({ onRuntimesChanged: () => () => {} }),
      inject: (_keys, run) => run({ kodeTransport: transport, effect: fn => { dispose = fn() } }),
    },
    EventSource: class {
      constructor() { directory = this; this.events = new Map() }
      addEventListener(name, cb) { this.events.set(name, cb) }
      close() { this.closed = true }
    },
  })

  const emitDir = rev => directory.events.get('directory_changed')({ data: JSON.stringify({ revision: rev }) })

  // 1) Initial onopen aligns without calling refreshNames (no pendingNamesRefresh).
  directory.onopen()
  assert.equal(refreshes, 1)
  assert.equal(nameReads, 0)

  // 2) directory_changed(1) schedules debounce; focus within 200ms runs immediate align AND consumes pendingNamesRefresh without duplicate timer fire.
  emitDir(1)
  t.mock.timers.tick(50)
  winListeners.get('focus')()
  assert.equal(refreshes, 2)
  assert.equal(treeReads, 2)
  assert.equal(nameReads, 1, 'focus during debounce window preserves and consumes pendingNamesRefresh')
  t.mock.timers.tick(300)
  assert.equal(refreshes, 2, 'immediate focus align cancelled pending debounce timer cleanly')
  assert.equal(nameReads, 1)

  // 3) Same guarantee for online and reconnect (onopen) within 200ms.
  emitDir(2)
  t.mock.timers.tick(50)
  winListeners.get('online')()
  assert.equal(refreshes, 3)
  assert.equal(nameReads, 2, 'online during debounce window consumes pendingNamesRefresh')
  t.mock.timers.tick(300)
  assert.equal(refreshes, 3)

  emitDir(3)
  t.mock.timers.tick(50)
  directory.onopen()
  assert.equal(refreshes, 4)
  assert.equal(nameReads, 3, 'reconnect onopen during debounce window consumes pendingNamesRefresh')
  t.mock.timers.tick(300)
  assert.equal(refreshes, 4)

  // 4) Sustained high-frequency directory_changed every 100ms MUST flush at 600ms max-wait (never starve).
  let rev = 10
  for (let i = 0; i < 6; i += 1) {
    emitDir(rev++)
    t.mock.timers.tick(100)
  }
  assert.equal(refreshes, 5, 'sustained 100ms burst flushes at 600ms max-wait')
  assert.equal(treeReads, 5)
  assert.equal(nameReads, 4)

  // 5) Dispose cancels pending timer AND discards pendingNamesRefresh.
  emitDir(rev++)
  dispose()
  t.mock.timers.tick(1000)
  assert.equal(refreshes, 5)
  assert.equal(nameReads, 4)
})
