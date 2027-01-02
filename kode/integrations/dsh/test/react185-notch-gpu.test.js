import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'

function evalWithScope(code, bindings = {}) {
  const keys = Object.keys(bindings).filter(k => k !== 'globalThis')
  const fakeGlobal = Object.hasOwn(bindings, 'globalThis')
    ? bindings.globalThis
    : Object.assign(Object.create(globalThis), bindings)
  return new Function('globalThis', ...keys, code)(fakeGlobal, ...keys.map(k => bindings[k]))
}

const readAgentFile = name => readFile(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')

const [
  sessionPanelSource,
  sessionMessagingSource,
  accountDevicesSource,
  botProfileSource,
  botStatusSource,
  paCockpitSource,
  workspaceSidebarSource,
  integrationHubSource,
  mentionsSource,
  worktreesPageSource,
  subagentsPillSource,
  appearanceSource,
  stylesSource,
  usageIslandCss,
  builtChatClient,
] = await Promise.all([
  readAgentFile('session-panel.js'),
  readAgentFile('session-messaging.js'),
  readAgentFile('account-devices.js'),
  readAgentFile('bot-profile.js'),
  readAgentFile('bot-status.js'),
  readSection('pa-cockpit.js'),
  readAgentFile('workspace-sidebar.js'),
  readAgentFile('integration-hub.js'),
  readAgentFile('mentions.js'),
  readAgentFile('worktrees-page.js'),
  readAgentFile('subagents-pill.js'),
  readAgentFile('session-appearance.js'),
  readSection('styles.js'),
  readFile(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8'),
])

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

/**
 * Minimal React hooks harness that enforces React 18/19 useSyncExternalStore invariants:
 * - Calls getSnapshot() twice synchronously per render and throws React #185 if Object.is fails.
 * - Tracks subscribe identity changes across renders (re-subscription churn count).
 */
function createStrictHooksHarness() {
  const slots = []
  let idx = 0
  let subscribes = 0
  let unsubscribes = 0
  const activeCleanups = []
  const pendingEffects = []

  const sameDeps = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const useRef = initial => {
    const slot = idx++
    if (slot >= slots.length) slots.push({ kind: 'ref', ref: { current: initial } })
    return slots[slot].ref
  }
  const useState = initial => {
    const slot = idx++
    if (slot >= slots.length) slots.push({ kind: 'state', value: typeof initial === 'function' ? initial() : initial })
    const entry = slots[slot]
    const set = next => { entry.value = typeof next === 'function' ? next(entry.value) : next }
    return [entry.value, set]
  }
  const useCallback = (fn, deps) => {
    const slot = idx++
    if (slot >= slots.length || !sameDeps(slots[slot].deps, deps)) {
      slots[slot] = { kind: 'cb', fn, deps }
    }
    return slots[slot].fn
  }
  const useMemo = (factory, deps) => {
    const slot = idx++
    if (slot >= slots.length || !sameDeps(slots[slot].deps, deps)) {
      slots[slot] = { kind: 'memo', value: factory(), deps }
    }
    return slots[slot].value
  }
  const useEffect = (fn, deps) => {
    const slot = idx++
    const prev = slots[slot]
    if (slot >= slots.length) slots[slot] = { kind: 'effect', deps: null, cleanup: null }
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
      throw new Error('Minified React error #185: Maximum update depth exceeded (unstable getSnapshot)')
    }
    const prev = slots[slot]
    if (!prev || prev.subscribe !== subscribe) {
      if (prev?.unsubscribe) {
        prev.unsubscribe()
        unsubscribes++
      }
      subscribes++
      const unsub = subscribe(() => {})
      const wrappedUnsub = typeof unsub === 'function' ? unsub : () => {}
      slots[slot] = { kind: 'sync', subscribe, getSnapshot, value: first, unsubscribe: wrappedUnsub }
      activeCleanups.push(wrappedUnsub)
    } else {
      prev.getSnapshot = getSnapshot
      prev.value = first
    }
    return first
  }

  const runRender = fn => {
    idx = 0
    const result = fn()
    while (pendingEffects.length) pendingEffects.shift()()
    return result
  }
  const unmount = () => {
    for (const slot of slots) {
      if (slot?.kind === 'effect' && slot.cleanup) slot.cleanup()
      if (slot?.kind === 'sync' && slot.unsubscribe) {
        slot.unsubscribe()
        unsubscribes++
      }
    }
  }

  return {
    React: {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
      useRef, useState, useCallback, useMemo, useEffect, useSyncExternalStore,
    },
    useRef, useState, useCallback, useMemo, useEffect, useSyncExternalStore,
    runRender,
    unmount,
    stats: () => ({ subscribes, unsubscribes }),
  }
}

test('P0-1: useSessionCatalog returns frozen empty snapshot (Object.is stable) and never churns subscribe', () => {
  const slice = between(sessionPanelSource, '  const EMPTY_SESSION_CATALOG_BY_ID =', '  const sessionRowTitle =')
  const hooks = createStrictHooksHarness()
  const { useSessionCatalog, setAvatarContext } = evalWithScope(
    `let avatarContext = null;\n${slice}\nreturn { useSessionCatalog, setAvatarContext: v => { avatarContext = v } }`,
    { ...hooks, Object, emptyAvatarSubscribe: () => () => {} },
  )

  // Missing avatarContext / nullish byId must return Object.is-equal empty object
  const r1 = hooks.runRender(() => useSessionCatalog())
  const r2 = hooks.runRender(() => useSessionCatalog())
  assert.equal(Object.is(r1, r2), true)
  assert.deepEqual({ ...r1 }, {})
  assert.equal(hooks.stats().subscribes, 1, 'no re-subscription churn across renders')

  // Partial catalog where getSnapshot() returns {} (missing byId)
  const ctx = { sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({}) } } }
  setAvatarContext(ctx)
  const r3 = hooks.runRender(() => useSessionCatalog())
  const r4 = hooks.runRender(() => useSessionCatalog())
  assert.equal(Object.is(r3, r4), true)
  assert.equal(Object.is(r3, r1), true)
  assert.equal(hooks.stats().subscribes, 2, 're-subscribes once when catalog object changes, not on every render')

  // Populated catalog preserves byId reference
  const byId = { s1: { id: 's1', title: 'Hello' } }
  ctx.sessions.list.getSnapshot = () => ({ byId })
  const r5 = hooks.runRender(() => useSessionCatalog())
  assert.equal(Object.is(r5, byId), true)
})

test('P0-2: useTransportHostState returns cached snapshot for undefined transport / missing getSnapshot with zero churn', () => {
  const slice = between(accountDevicesSource, '  const DEFAULT_TRANSPORT_HOST_STATE =', '  function pairedHost(')
  const hooks = createStrictHooksHarness()
  const { useTransportHostState, setTransport } = evalWithScope(
    `let transport = undefined;\n${slice}\nreturn { useTransportHostState, setTransport: v => { transport = v } }`,
    { ...hooks, Object, Map, emptyAvatarSubscribe: () => () => {} },
  )

  const a1 = hooks.runRender(() => useTransportHostState())
  const a2 = hooks.runRender(() => useTransportHostState())
  assert.equal(Object.is(a1, a2), true)
  assert.deepEqual({ ...a1 }, { current: 'local', switching: false })
  assert.equal(hooks.stats().subscribes, 1)

  // Transport without getSnapshot (remote host fallback)
  setTransport({ current: 'ssh-dev', subscribe: () => () => {} })
  const b1 = hooks.runRender(() => useTransportHostState())
  const b2 = hooks.runRender(() => useTransportHostState())
  assert.equal(Object.is(b1, b2), true)
  assert.deepEqual({ ...b1 }, { current: 'ssh-dev', switching: false })
  assert.equal(hooks.stats().subscribes, 1, 'module-level subscribe stays stable across renders')
})

test('P0-3: session-messaging fallback sessionTreeStore uses stable EMPTY_TREE_LINKS and subscribe across re-renders', () => {
  const slice = between(sessionMessagingSource, '  function useNames(', '  // Presentation only')
  const hooks = createStrictHooksHarness()
  const listeners = new Set()
  const namesSnap = { sessions: [], nodeId: 'local' }
  const localSnap = { byId: {} }
  const sandbox = {
    ...hooks,
    Object, Array, Set, Map,
    namesStore: { subscribe: () => () => {}, getSnapshot: () => namesSnap },
    sessionTreeStore: { listeners, links: undefined },
    refreshNames: () => Promise.resolve(),
    NAMES_EVENT_THROTTLE_MS: 800,
    resolvePeerHostScope: () => ({ isLocalHost: true, isCurrentHost: true, viewingLocalHost: true, currentHostId: 'local', targetNode: 'local', rawNode: 'local' }),
    cleanSessionTitle: s => s || '',
  }
  const useNames = evalWithScope(`${slice};\nreturn useNames`, sandbox)
  const sessions = { list: { subscribe: () => () => {}, getSnapshot: () => localSnap } }

  hooks.runRender(() => useNames(sessions))
  hooks.runRender(() => useNames(sessions))
  const firstLinks = useNames._getTreeLinks()
  const secondLinks = useNames._getTreeLinks()
  assert.equal(Object.is(firstLinks, secondLinks), true)
  assert.deepEqual([...firstLinks], [])
  assert.equal(hooks.stats().subscribes, 3, 'namesStore + sessions.list + sessionTreeStore each subscribe exactly once across re-renders')
  assert.equal(listeners.size, 1)

  const populated = [{ parent: 'p1', child: 'c1' }]
  sandbox.sessionTreeStore.links = populated
  hooks.runRender(() => useNames(sessions))
  assert.equal(Object.is(useNames._getTreeLinks(), populated), true)
})

test('P0-4: hideLegacyNativeChildren caches derived state object by WeakMap (Object.is stable)', () => {
  const slice = between(sessionPanelSource, '  const nativeCatalogCache =', '  function FilteredSubagentCatalog(')
  const hideLegacyNativeChildren = evalWithScope(`${slice}\nreturn hideLegacyNativeChildren`, { WeakMap, Object, Array })

  const state = {
    byId: { s1: { id: 's1' } },
    projectionsBySession: {
      s1: {
        values: {
          subagentCatalog: [
            { id: 'kode-native:abc', mode: 'external' },
            { id: 'native-1', mode: 'internal' },
          ],
        },
      },
    },
  }
  const filtered1 = hideLegacyNativeChildren(state)
  const filtered2 = hideLegacyNativeChildren(state)
  assert.equal(Object.is(filtered1, filtered2), true, 'repeated calls with same state return exact same reference')
  assert.deepEqual(filtered1.projectionsBySession.s1.values.subagentCatalog, [{ id: 'native-1', mode: 'internal' }])
})

test('P0-5: usePaSummary and usePaPanelSelected stabilize subscribe and keep refresh out of subscribe', () => {
  const summarySlice = between(paCockpitSource, '  const subscribePaSummary =', '  // Icon 1:')
  const panelSlice = between(paCockpitSource, '  function usePaPanelSelected(', '  function PaSidebarCard(')
  const hooks = createStrictHooksHarness()
  let refreshCalls = 0
  let panelSubscribes = 0
  const panelInfo = {
    subscribe: () => { panelSubscribes++; return () => {} },
    getSnapshot: () => ({ activePanelId: 'kode-pa' }),
  }
  const sandbox = {
    ...hooks,
    paSummaryListeners: new Set(),
    paSummarySnap: { loaded: true, state: { ok: true }, profile: null, unavailable: false },
    refreshPaSummary: () => { refreshCalls++; return Promise.resolve() },
    avatarContext: { get: () => ({ panelInfo }) },
  }
  const { usePaSummary, usePaPanelSelected } = evalWithScope(
    `${summarySlice}\n${panelSlice}\nreturn { usePaSummary, usePaPanelSelected }`,
    sandbox,
  )

  const s1 = hooks.runRender(() => ({ summary: usePaSummary(), selected: usePaPanelSelected() }))
  const s2 = hooks.runRender(() => ({ summary: usePaSummary(), selected: usePaPanelSelected() }))
  assert.equal(Object.is(s1.summary, s2.summary), true)
  assert.equal(s1.selected, true)
  assert.equal(refreshCalls, 0, 'loaded summary does not trigger refresh inside subscribe')
  assert.equal(panelSubscribes, 1, 'panelInfo.subscribe is not churned across re-renders')
  assert.equal(hooks.stats().subscribes, 2, 'exactly 1 subscribe each for summary and panelInfo')
})

test('P2: PA summary recovers after status-less network drop, 5xx backoff/reconnect, stays unavailable on 404, caps repeated failures, and cleans up on unmount', async () => {
  const storeSlice = between(
    paCockpitSource,
    '  // Shared lightweight PA summary store for sidebar card, badge and session privacy switch.',
    '  function publishPaIdentityConfig(',
  )
  const refreshSlice = between(paCockpitSource, '  function isPaTransientSummaryError(', '  // Icon 1:')

  function createPaSummaryEnv(paRequestImpl) {
    const hooks = createStrictHooksHarness()
    let nextTimerId = 1
    const timers = new Map()
    const streamListeners = new Set()
    const windowListeners = new Map()
    let currentStreamState = 'reconnecting'

    const fakeSetTimeout = (fn, delay) => {
      const id = nextTimerId++
      const handle = { id, fn, delay, unref() {} }
      timers.set(id, handle)
      return handle
    }
    const fakeClearTimeout = handle => {
      if (handle && timers.has(handle.id)) timers.delete(handle.id)
    }
    const notifications = {
      streamState: () => currentStreamState,
      onStreamState: fn => {
        streamListeners.add(fn)
        return () => streamListeners.delete(fn)
      },
    }
    const fakeWindow = {
      addEventListener: (event, fn) => {
        if (!windowListeners.has(event)) windowListeners.set(event, new Set())
        windowListeners.get(event).add(fn)
      },
      removeEventListener: (event, fn) => {
        windowListeners.get(event)?.delete(fn)
      },
    }
    const sandbox = {
      ...hooks,
      Object, Set, Map, Array, Promise, Boolean, Number,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      paRequest: paRequestImpl,
      avatarContext: { get: name => (name === 'kodeNotifications' ? notifications : null) },
      globalThis: { window: fakeWindow },
    }
    const api = evalWithScope(
      `${storeSlice}\n${refreshSlice};\nreturn { usePaSummary, refreshPaSummary, subscribePaSummary, getPaSummarySnapshot, PA_SUMMARY_RETRY_DELAYS }`,
      sandbox,
    )
    const flushMicrotasks = async () => {
      for (let i = 0; i < 6; i++) await Promise.resolve()
    }
    const fireNextTimer = async () => {
      const first = timers.values().next().value
      assert.ok(first, 'expected a scheduled backoff timer')
      timers.delete(first.id)
      first.fn()
      await flushMicrotasks()
      return first.delay
    }
    const emitStreamState = (host, state) => {
      currentStreamState = state
      for (const fn of [...streamListeners]) fn(host, state)
    }
    const emitOnline = () => {
      for (const fn of [...(windowListeners.get('online') ?? [])]) fn()
    }
    return { hooks, api, timers, streamListeners, windowListeners, flushMicrotasks, fireNextTimer, emitStreamState, emitOnline }
  }

  // Case 1: status-less network disconnect -> does NOT lock unavailable: true; recovers on stream reconnect with /state + /profile
  {
    let calls = []
    let fail = true
    const env = createPaSummaryEnv(async path => {
      calls.push(path)
      if (fail) throw new TypeError('Failed to fetch')
      if (path === '/state') return { status: 200, data: { name: 'KodePA', sop_rules_count: 3 } }
      if (path === '/profile') return { status: 200, data: { bio: 'Ready' } }
      throw new Error('unexpected path')
    })

    env.hooks.runRender(() => env.api.usePaSummary({ includeProfile: true }))
    await env.flushMicrotasks()
    const failedSnap = env.api.getPaSummarySnapshot()
    assert.equal(failedSnap.unavailable, false, 'status-less disconnect must not permanently mark PA unavailable')
    assert.equal(failedSnap.loaded, false, 'failed initial fetch keeps loaded=false')
    assert.equal(failedSnap.transientError, true)
    assert.equal(env.timers.size, 1, 'schedules one bounded retry timer')
    assert.equal(env.hooks.stats().subscribes, 1, 'subscribe stays pure and stable')

    // Re-rendering while failed must not re-fire refresh or churn subscribe
    const callsBeforeRerender = calls.length
    env.hooks.runRender(() => env.api.usePaSummary({ includeProfile: true }))
    await env.flushMicrotasks()
    assert.equal(calls.length, callsBeforeRerender, 're-render does not trigger tight retry loop')
    assert.equal(env.hooks.stats().subscribes, 1)

    // Stream reconnects -> clears backoff timer and re-fetches /state + /profile
    fail = false
    env.emitStreamState('local', 'connected')
    await env.flushMicrotasks()
    const recoveredSnap = env.api.getPaSummarySnapshot()
    assert.equal(recoveredSnap.loaded, true)
    assert.equal(recoveredSnap.unavailable, false)
    assert.equal(recoveredSnap.transientError, false)
    assert.equal(recoveredSnap.state?.name, 'KodePA')
    assert.equal(recoveredSnap.profile?.bio, 'Ready')
    assert.equal(env.timers.size, 0, 'recovery clears pending retry timer')

    env.hooks.unmount()
    assert.equal(env.streamListeners.size, 0, 'unmount removes onStreamState listener')
    assert.equal(env.windowListeners.get('online')?.size ?? 0, 0, 'unmount removes online listener')
  }

  // Case 2: 5xx transient server error -> recovers via bounded backoff timer and online signal
  {
    let attempt = 0
    const env = createPaSummaryEnv(async path => {
      attempt++
      if (attempt === 1) throw Object.assign(new Error('Bad Gateway'), { status: 502 })
      if (attempt === 2) throw Object.assign(new Error('Service Unavailable'), { status: 503 })
      return { status: 200, data: { name: 'RecoveredPA' } }
    })

    env.hooks.runRender(() => env.api.usePaSummary())
    await env.flushMicrotasks()
    assert.equal(env.api.getPaSummarySnapshot().unavailable, false)
    assert.equal(env.api.getPaSummarySnapshot().loaded, false)
    assert.equal(env.timers.size, 1)

    // First backoff timer fires (1500ms) -> 503 -> schedules second backoff (3000ms)
    const d1 = await env.fireNextTimer()
    assert.equal(d1, 1500)
    assert.equal(env.api.getPaSummarySnapshot().loaded, false)
    assert.equal(env.timers.size, 1)

    // Second backoff timer fires (3000ms) -> 200 -> recovers cleanly
    const d2 = await env.fireNextTimer()
    assert.equal(d2, 3000)
    assert.equal(env.api.getPaSummarySnapshot().loaded, true)
    assert.equal(env.api.getPaSummarySnapshot().unavailable, false)
    assert.equal(env.api.getPaSummarySnapshot().transientError, false)
    assert.equal(env.api.getPaSummarySnapshot().state?.name, 'RecoveredPA')
    assert.equal(env.timers.size, 0)
    env.hooks.unmount()
  }

  // Case 3: 404 -> marks unavailable: true, loaded: true, schedules zero retries, ignores reconnect/online signals
  {
    let calls = 0
    const env = createPaSummaryEnv(async () => {
      calls++
      throw Object.assign(new Error('Not Found'), { status: 404 })
    })

    env.hooks.runRender(() => env.api.usePaSummary({ includeProfile: true }))
    await env.flushMicrotasks()
    assert.equal(env.api.getPaSummarySnapshot().unavailable, true)
    assert.equal(env.api.getPaSummarySnapshot().loaded, true)
    assert.equal(env.timers.size, 0, '404 schedules no backoff timers')

    // Re-render + stream reconnect + window online must never loop on 404
    const callsAfter404 = calls
    env.hooks.runRender(() => env.api.usePaSummary({ includeProfile: true }))
    env.emitStreamState('local', 'connected')
    env.emitOnline()
    await env.flushMicrotasks()
    assert.equal(calls, callsAfter404, '404 never triggers follow-up retries or loops')
    env.hooks.unmount()
  }

  // Case 4: continuous failures stop after bounded backoff budget and clean up timers on unmount
  {
    let calls = 0
    const env = createPaSummaryEnv(async () => {
      calls++
      throw Object.assign(new Error('Internal Server Error'), { status: 500 })
    })

    env.hooks.runRender(() => env.api.usePaSummary())
    await env.flushMicrotasks()
    assert.equal(calls, 1)

    const observedDelays = []
    while (env.timers.size > 0) {
      observedDelays.push(await env.fireNextTimer())
      assert.ok(observedDelays.length <= 10, 'must not loop infinitely')
    }
    assert.deepEqual(observedDelays, [1500, 3000, 6000, 12000, 24000], 'bounded exponential backoff stops after 5 retries')
    assert.equal(calls, 6, '1 initial + 5 bounded retries then halts')
    assert.equal(env.timers.size, 0, 'no further timers scheduled after cap')

    // Online event resets retry budget and tries once again; unmounting clears its timer
    env.emitOnline()
    await env.flushMicrotasks()
    assert.equal(calls, 7, 'explicit online event triggers a fresh recovery probe')
    assert.equal(env.timers.size, 1)
    env.hooks.unmount()
    assert.equal(env.timers.size, 0, 'unmount clears pending retry timer')
  }
})

test('P0-6: BotsSidebarSection caches signature by reference without JSON.stringify and skips local subscriptions for remote hosts', () => {
  const sidebarSlice = between(botProfileSource, '  function useActivePanelId(', '  function botChildSessions(') + between(botProfileSource, '  function BotsSidebarSection(', '  function botBannerStyle(')
  assert.doesNotMatch(sidebarSlice, /JSON\.stringify/, 'BotsSidebarSection must not call JSON.stringify inside getSnapshot')

  const hooks = createStrictHooksHarness()
  let botVisualStateCalls = 0
  let botActivityStateCalls = 0
  let statusSubscribes = 0
  let catalogSubscribes = 0
  const statusMap = new Map([['s1', { running: true }]])
  const catalogSnap = { byId: { s1: { id: 's1', running: true, updatedAt: 1000 } } }
  const bots = [{ id: 'b1', name: 'Alpha', main_session_id: 's1', pinned: false, sessions: [] }]
  const dirSnap = { current: 'local', hosts: [{ id: 'local', sessions: [] }] }
  const treeLinks = []

  const statusSource = {
    subscribe: () => { statusSubscribes++; return () => {} },
    getSnapshot: () => statusMap,
  }
  const catalog = {
    subscribe: () => { catalogSubscribes++; return () => {} },
    getSnapshot: () => catalogSnap,
  }

  const watchesSnap = { data: { tasks: [], runs: [] } }
  const emptyWatchesSnap = { data: null }
  const sandbox = {
    ...hooks,
    Object, Map, Set, Array, Number, String, Math, Date,
    h: hooks.React.createElement,
    kodeT: s => s,
    useBotsCollapsed: () => false,
    useBotsSidebarStyle: () => 'sections',
    useBotsAutoSort: () => true,
    useBots: () => ({ data: { bots }, error: '' }),
    watchesStore: { subscribe: () => () => {}, getSnapshot: () => watchesSnap },
    emptyBotsWatchesStore: { subscribe: () => () => {}, getSnapshot: () => emptyWatchesSnap },
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarStatuses: new Map(),
    avatarContext: { get: () => ({ sessionStatus: statusSource }), sessions: { list: catalog } },
    workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => dirSnap },
    sessionTreeStore: { listeners: new Set(), links: treeLinks },
    botActivityState: () => { botActivityStateCalls++; return 'running' },
    botVisualState: () => { botVisualStateCalls++; return 'running' },
    botsActivitySummary: () => ({ state: 'ongoing', label: '1 位伙伴进行中' }),
    useCurrentSessionId: () => 's1',
    useFrozenBotOrder: (list, _getId, sortFn) => ({ ordered: sortFn(list, null), handlers: {}, unlockForPin: () => {} }),
    PendingBadge: 'PendingBadge',
    BotAvatar: 'BotAvatar',
    BotsNest: 'BotsNest',
    IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
    IconPlusOutlineRegular: 'IconPlusOutlineRegular',
    companionIcon: () => null,
    pendingBadges: {},
    botsCollapseStore: { getSnapshot: () => false },
    setBotsCollapsed: () => {},
    toggleBotsSidebarStyle: () => {},
    openBotsPage: () => {},
    openBotStart: () => {},
  }
  const BotsSidebarSection = evalWithScope(`${botStatusSource}\n${sidebarSlice}\nreturn BotsSidebarSection`, sandbox)

  // First render: getSnapshot runs twice inside strict harness + render body reads cached result -> only 1 evaluation total!
  hooks.runRender(() => BotsSidebarSection({ wide: true, host: 'local' }))
  assert.equal(botVisualStateCalls, 1, 'reference-keyed cache computes botVisualState only once across double getSnapshot + render body')
  assert.equal(botActivityStateCalls, 1, 'reference-keyed cache computes botActivityState only once across double getSnapshot + render body')
  assert.equal(statusSubscribes, 1)
  assert.equal(catalogSubscribes, 1)

  // Second render with unchanged store snapshots: 0 additional evaluations!
  hooks.runRender(() => BotsSidebarSection({ wide: true, host: 'local' }))
  assert.equal(botVisualStateCalls, 1, 'unchanged store snapshots hit O(1) cache on subsequent renders')
  assert.equal(botActivityStateCalls, 1, 'unchanged store snapshots hit O(1) cache on subsequent renders')

  // Updating catalog reference invalidates cache and recomputes once
  const nextCatalogSnap = { byId: { s1: { id: 's1', running: false, updatedAt: 2000 } } }
  catalog.getSnapshot = () => nextCatalogSnap
  hooks.runRender(() => BotsSidebarSection({ wide: true, host: 'local' }))
  assert.equal(botVisualStateCalls, 2, 'changed catalog snapshot recomputes exactly once')

  // Remote host skips local status & catalog subscriptions completely
  const remoteHooks = createStrictHooksHarness()
  const remoteSandbox = { ...sandbox, ...remoteHooks, h: remoteHooks.React.createElement }
  const RemoteBotsSidebarSection = evalWithScope(`${botStatusSource}\n${sidebarSlice}\nreturn BotsSidebarSection`, remoteSandbox)
  const beforeStatusSub = statusSubscribes
  const beforeCatalogSub = catalogSubscribes
  remoteHooks.runRender(() => RemoteBotsSidebarSection({ wide: true, host: 'ssh-box' }))
  assert.equal(statusSubscribes, beforeStatusSub, 'remote host does not subscribe to local sessionStatus')
  assert.equal(catalogSubscribes, beforeCatalogSub, 'remote host does not subscribe to local sessions catalog')
})

test('P0-7: DirectoryFlow, RelayTrigger, integration-hub, mentions, worktrees-page, subagents-pill, usage-island stabilize subscribe', async () => {
  // Static regression checks ensuring no inline subscribe closures remain on these audited sites
  assert.doesNotMatch(
    between(workspaceSidebarSource, '  function DirectoryFlow(', '  function ProjectFlow('),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(sessionPanelSource, '  function RelayTrigger(', '  function MessagingTool('),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(integrationHubSource, '  const subscribeMcpStatuses =', '  // Services advertising'),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(integrationHubSource, '  const subscribeHubData =', '  const rememberedScopeBots ='),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(mentionsSource, '  const subscribeMentionsCatalog =', '  function transportLabel('),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(worktreesPageSource, '  const subscribeWorktreeTransport =', '    const { data: ledger'),
    /useSyncExternalStore\(\s*fn\s*=>/,
  )
  assert.doesNotMatch(
    between(subagentsPillSource, '    const listed = useSyncExternalStore(', '    const statuses = useSessionStatuses()'),
    /\(\(\)\s*=>\s*emptyLiveSessions\)/,
  )

  // Runtime check for renderUsageIsland with omitted appearance & activity stores
  const wbSource = await readWorkbenchUi()
  const hooks = createStrictHooksHarness()
  const sandbox = {
    Intl, Date, Math, JSON, AbortController,
    setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
    document: { hidden: false, addEventListener() {}, removeEventListener() {}, documentElement: { dataset: {}, getAttribute: () => null } },
    fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
  }
  const renderUsageIsland = evalWithScope(`${wbSource}\nreturn renderUsageIsland`, sandbox)
  const islandReact = { ...hooks.React, useId: () => 'island-1', useLayoutEffect: hooks.useEffect }
  hooks.runRender(() => renderUsageIsland(islandReact, {}, {}, {}))
  hooks.runRender(() => renderUsageIsland(islandReact, {}, {}, {}))
  assert.equal(hooks.stats().subscribes, 3, 'fallback locale/appearance/activity subscribes do not churn on re-render')
})

test('P1: usage-island.css and rebuilt packages/chat/client.js animate notch aura via GPU translate3d only', () => {
  assert.match(usageIslandCss, /@keyframes kode-notch-aura-stream\{from\{transform:translate3d\(0,0,0\)\}to\{transform:translate3d\(260px,0,0\)\}\}/)
  assert.match(usageIslandCss, /@keyframes kode-notch-aura-stream-wash\{from\{transform:translate3d\(0,0,0\)\}to\{transform:translate3d\(260px,0,0\)\}\}/)
  assert.doesNotMatch(usageIslandCss, /@keyframes[^{]*\{[^}]*background-position/, 'no background-position animation in usage-island.css')
  assert.match(usageIslandCss, /\.kode-notch-aura-rim::before\{[^}]*inset:0 -260px;[^}]*will-change:transform;animation:kode-notch-aura-stream 2\.1s linear infinite/)
  assert.match(usageIslandCss, /\.kode-notch-aura-wash::before\{[^}]*inset:0 -260px;[^}]*will-change:transform;animation:kode-notch-aura-stream-wash 2\.1s linear infinite/)
  assert.match(usageIslandCss, /\.kode-motion-paused \.kode-notch-aura-rim,.*\.kode-notch-aura-rim::before.*\.kode-notch-aura-wash::before\{animation-play-state:paused !important\}/)

  assert.ok(builtChatClient.includes('@keyframes kode-notch-aura-stream{from{transform:translate3d(0,0,0)}to{transform:translate3d(260px,0,0)}}'))
  assert.ok(builtChatClient.includes('@keyframes kode-notch-aura-stream-wash{from{transform:translate3d(0,0,0)}to{transform:translate3d(260px,0,0)}}'))
  assert.ok(!builtChatClient.includes('@keyframes kode-notch-aura-stream{from{background-position'))
})

test('P3: ConversationBackground sets data-kode-scene-motion only in active motion video mode and styles.js downgrades overlay backdrop-filter only then', () => {
  const bgSlice = between(appearanceSource, '  function ConversationBackground(', '  function ConversationSessionHost(')
  const hooks = createStrictHooksHarness()
  const attrs = new Map()
  const bodyMotionCalls = []
  const styleProps = new Map()
  const rootEl = {
    ownerDocument: { readyState: 'complete', defaultView: null },
    style: {
      setProperty: (k, v) => styleProps.set(k, v),
      removeProperty: k => styleProps.delete(k),
    },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: k => attrs.delete(k),
    closest: () => rootEl,
  }
  let displayMode = 'motion'
  const sandbox = {
    ...hooks,
    Object, Map, Set, Array, JSON,
    h: hooks.React.createElement,
    createPortal: (node, target) => ({ portal: true, node, target }),
    useBackgroundPreference: () => [displayMode],
    useDirectory: () => ({ data: null }),
    useAvatarLibrary: () => ({
      loaded: true,
      avatars: [{ id: 'kanade', background: '/bg.webp', backgroundVideo: '/bg.mp4' }],
    }),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => null,
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: null }), load: () => Promise.resolve() }),
    sessionAvatarHintListeners: new Set(),
    useAvatarRules: () => null,
    useSessionTreeLinks: () => [],
    peekSessionAvatarHint: () => null,
    resolveSessionAvatarState: () => ({ avatarId: 'kanade', authoritative: true, hintUsed: false, deferPartnerMain: false }),
    ensureWallpaperTimingSession: () => null,
    recordWallpaperTimingFor: () => {},
    wallpaperNowMs: () => 0,
    findAvatarArtwork: (list, id) => list.find(x => x.id === id),
    localArtworkUrl: url => url,
    sceneBackgroundOptions: () => ({ width: 960, explicit: true }),
    BackgroundVideo: 'BackgroundVideo',
    setBodySceneMotionActive: (owner, active) => { bodyMotionCalls.push([owner, active]) },
  }
  const ConversationBackground = evalWithScope(`${bgSlice}\nreturn ConversationBackground`, sandbox)

  // Mount anchor so rootEl is attached
  const tree1 = hooks.runRender(() => ConversationBackground({ sessionId: 's1', sessions: null }))
  const spanAnchor = tree1.children.find(c => c?.type === 'span' && typeof c.props?.ref === 'function')
  assert.ok(spanAnchor, 'anchor span exists')
  spanAnchor.props.ref(rootEl)

  // Motion mode -> sets both data-kode-scene and data-kode-scene-motion
  hooks.runRender(() => ConversationBackground({ sessionId: 's1', sessions: null }))
  assert.equal(attrs.has('data-kode-scene'), true)
  assert.equal(attrs.has('data-kode-scene-motion'), true, 'active motion video marks root with data-kode-scene-motion')

  // Switching to still mode -> keeps data-kode-scene, removes data-kode-scene-motion
  displayMode = 'still'
  hooks.runRender(() => ConversationBackground({ sessionId: 's1', sessions: null }))
  assert.equal(attrs.has('data-kode-scene'), true)
  assert.equal(attrs.has('data-kode-scene-motion'), false, 'still background preserves glass blur by omitting data-kode-scene-motion')

  // Switching back to motion -> re-adds data-kode-scene-motion, unmount removes it
  displayMode = 'motion'
  hooks.runRender(() => ConversationBackground({ sessionId: 's1', sessions: null }))
  assert.equal(attrs.has('data-kode-scene-motion'), true)
  hooks.unmount()
  assert.equal(attrs.has('data-kode-scene-motion'), false, 'unmount removes data-kode-scene-motion')
  assert.equal(bodyMotionCalls.at(-1)?.[1], false, 'unmount clears body[data-kode-scene-motion] owner')

  // CSS rules downgrade backdrop-filter ONLY under [data-kode-scene-motion], leaving static rules untouched
  assert.match(stylesSource, /\.kode-goal-panel\{[^}]*backdrop-filter:var\(--dsw-menu-backdrop-filter\)/)
  assert.match(stylesSource, /\.kode-subagents-panel-head\{[^}]*backdrop-filter:none/)
  assert.match(stylesSource, /\.kode-preview \.kode-preview-glass\{[^}]*backdrop-filter:blur\(20px\)/)
  assert.match(stylesSource, /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\] \.kode-goal-panel\{[^}]*backdrop-filter:none;-webkit-backdrop-filter:none\}/)
  assert.match(stylesSource, /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\] \.kode-subagents-panel-head\{[^}]*backdrop-filter:none;-webkit-backdrop-filter:none\}/)
  assert.match(stylesSource, /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\] \.kode-preview \.kode-preview-glass,[^\n]*\.kode-preview-glass\{[^}]*backdrop-filter:none;-webkit-backdrop-filter:none\}/)
})
