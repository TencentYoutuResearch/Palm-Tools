import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const readAgentFile = name => readFile(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')

const [workspaceSidebarSource, sessionMessagingSource, sessionPanelSource] = await Promise.all([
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
  const useEffect = () => {}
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
  const runRender = fn => { idx = 0; return fn() }
  const unmount = () => {
    for (const slot of slots) if (slot?.kind === 'sync') slot.unsubscribe?.()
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
  const sameWorkspaceSessionList = vm.runInNewContext(`${slice}\nsameWorkspaceSessionList`, { Object, Array })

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
    get React() { return activeHooks.React },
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
  const useNames = vm.runInNewContext(`${slice};\nuseNames`, sandbox)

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
  const FilteredSubagentCatalog = vm.runInNewContext(`${slice}\nFilteredSubagentCatalog`, sandbox)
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
