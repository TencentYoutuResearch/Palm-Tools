import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { load } from 'js-yaml'
import * as include from '@deepseek-ai/cordis-plugin-include'

const __dirname = dirname(fileURLToPath(import.meta.url))
const dshDir = dirname(__dirname)
const readAgentFile = name => readFile(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')

const [
  helpersSource,
  botStatusSource,
  composerSource,
  botProfileSource,
  paCockpitSource,
  workspaceSidebarSource,
  sharedConversationSource,
  subagentsPillSource,
  sessionPanelSource,
  goalSource,
  cliAccessSource,
  desktopPanelsSource,
  settingsPageSource,
  workbenchUiSource,
  builtChatClient,
  cordisPatchYml,
] = await Promise.all([
  readAgentFile('helpers.js'),
  readAgentFile('bot-status.js'),
  readAgentFile('composer.js'),
  readAgentFile('bot-profile.js'),
  readSection('pa-cockpit.js'),
  readAgentFile('workspace-sidebar.js'),
  readAgentFile('shared-conversation.js'),
  readAgentFile('subagents-pill.js'),
  readAgentFile('session-panel.js'),
  readAgentFile('goal.js'),
  readAgentFile('cli-access-ui.js'),
  readAgentFile('desktop-panels.js'),
  readAgentFile('settings-page.js'),
  readFile(new URL('../packages/chat/workbench-ui.js', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8'),
  readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8'),
])

const CORDIS_ORIGINAL = Symbol.for('cordis.original')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function evalSlice(source, returnExpr, scope) {
  const keys = Object.keys(scope)
  const values = keys.map(key => scope[key])
  return new Function(...keys, `${source}\nreturn (${returnExpr})`).apply(null, values)
}

const cordisKeySlice = between(helpersSource, 'function cordisKey(', 'function groupProjectWorkspaces(')
const cordisKey = evalSlice(cordisKeySlice, 'cordisKey', {})

/**
 * Simulates Cordis Service proxy (`ra()` / `rv()`):
 * - Every `get()` returns a fresh Proxy object (`proxyA !== proxyB`).
 * - Every property read of a function (`.subscribe`, `.getSnapshot`) returns a fresh bound function (`fnA !== fnB`).
 * - Exposes `Symbol.for('cordis.original')` returning the wrapped layer (supporting multi-layer nesting).
 */
function createCordisProxyService(target, { layers = 1 } = {}) {
  const wrapLayer = inner => new Proxy(inner, {
    get(obj, prop, receiver) {
      if (prop === CORDIS_ORIGINAL) return obj
      const value = Reflect.get(obj, prop, receiver)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  })
  const wrap = () => {
    let cur = target
    for (let i = 0; i < layers; i++) cur = wrapLayer(cur)
    return cur
  }
  return { get: wrap }
}

function createSubscribableStore(initialValue) {
  let value = initialValue
  const listeners = new Set()
  let subscribes = 0
  let unsubscribes = 0
  const store = {
    subscribe(fn) {
      subscribes++
      listeners.add(fn)
      let active = true
      return () => {
        if (!active) return
        active = false
        unsubscribes++
        listeners.delete(fn)
      }
    },
    getSnapshot() {
      return value
    },
    emit(nextValue) {
      value = nextValue
      for (const fn of [...listeners]) fn()
    },
    stats() {
      return { subscribes, unsubscribes, active: listeners.size }
    },
  }
  return store
}

/**
 * Strict React 19 hooks harness with REAL `useSyncExternalStore` listeners:
 * - Tracks subscribe/unsubscribe counts, getSnapshot identity churn, render-phase setState.
 * - Wires a real `onStoreChange` callback to `subscribe(...)` that checks snapshot change and
 *   re-runs the mounted render function (enforcing React's nested update cap of 50).
 */
function createStrictStoreHarness() {
  const slots = []
  let idx = 0
  let subscribes = 0
  let unsubscribes = 0
  let snapshotFnChurns = 0
  let renderPhaseSetStateCalls = 0
  let notifications = 0
  let rerendersFromStore = 0
  let rendering = false
  let nestedDepth = 0
  let mountedRenderFn = null
  let lastResult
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
    const set = next => {
      if (rendering) renderPhaseSetStateCalls++
      entry.value = typeof next === 'function' ? next(entry.value) : next
    }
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
  const runRender = (fn, { commit = true } = {}) => {
    if (commit) mountedRenderFn = fn
    nestedDepth++
    if (nestedDepth > 50) {
      nestedDepth = 0
      throw new Error('Minified React error #185: Maximum update depth exceeded')
    }
    idx = 0
    rendering = true
    let result
    try {
      result = fn()
      if (commit) lastResult = result
    } finally {
      rendering = false
      nestedDepth--
    }
    if (!commit) {
      pendingEffects.length = 0
      return result
    }
    while (pendingEffects.length) pendingEffects.shift()()
    return result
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
      const entry = {
        kind: 'sync',
        subscribe,
        getSnapshot,
        value: first,
        unsubscribe: () => {},
      }
      slots[slot] = entry
      const onStoreChange = () => {
        if (slots[slot] !== entry) return
        notifications++
        const next = entry.getSnapshot()
        if (!Object.is(next, entry.value) && mountedRenderFn) {
          rerendersFromStore++
          runRender(mountedRenderFn)
        }
      }
      const unsub = subscribe(onStoreChange)
      entry.unsubscribe = typeof unsub === 'function' ? unsub : () => {}
    } else {
      if (prev.getSnapshot !== getSnapshot) snapshotFnChurns++
      prev.getSnapshot = getSnapshot
      prev.value = first
    }
    return first
  }

  const unmount = () => {
    mountedRenderFn = null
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
    lastResult: () => lastResult,
    unmount,
    stats: () => ({ subscribes, unsubscribes, snapshotFnChurns, renderPhaseSetStateCalls, notifications, rerendersFromStore }),
  }
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) findElements(child, predicate, out)
  }
  return out
}

test('cordisKey unwraps single/multi-layer Cordis proxies and guards cycles and throwing traps', () => {
  const raw = { id: 'svc' }
  const single = createCordisProxyService(raw, { layers: 1 })
  const nested = createCordisProxyService(raw, { layers: 3 })
  assert.notEqual(single.get(), single.get())
  assert.notEqual(nested.get(), nested.get())
  assert.equal(cordisKey(single.get()), raw)
  assert.equal(cordisKey(nested.get()), raw)
  assert.equal(cordisKey(raw), raw)
  assert.equal(cordisKey(null), null)
  assert.equal(cordisKey(undefined), undefined)

  const cycleA = {}
  const cycleB = { [CORDIS_ORIGINAL]: cycleA }
  cycleA[CORDIS_ORIGINAL] = cycleB
  assert.ok(cordisKey(cycleA) === cycleA || cordisKey(cycleA) === cycleB, 'cycle terminates within depth bound')

  const throwing = new Proxy({}, {
    get() { throw new Error('denied') },
  })
  assert.equal(cordisKey(throwing), throwing)
})

test('Cordis proxy stability & A->B replacement with real listener triggers: useSessionStatuses, SessionPendingBadge, LocalApprovals, useBotAvatarStatus', () => {
  // 1) useSessionStatuses: multi-layer proxy stability + A->B replacement
  {
    const storeA = createSubscribableStore(new Map([['s1', { running: true }]]))
    const storeB = createSubscribableStore(new Map([['s1', { running: false }]]))
    let current = createCordisProxyService(storeA, { layers: 3 })
    const avatarContext = {
      get: name => (name === 'uiSession' ? { sessionStatus: current.get() } : undefined),
    }
    const slice = between(botProfileSource, '  function useSessionStatuses(', '  /** Unread bot notifications')
    const hooks = createStrictStoreHarness()
    const useSessionStatuses = evalSlice(slice, 'useSessionStatuses', {
      ...hooks,
      cordisKey,
      avatarContext,
      emptyAvatarSubscribe: () => () => {},
      emptyAvatarSnapshot: () => new Map(),
    })

    const r1 = hooks.runRender(() => useSessionStatuses())
    const r2 = hooks.runRender(() => useSessionStatuses())
    assert.equal(r1.get('s1')?.running, true)
    assert.equal(Object.is(r1, r2), true)
    assert.equal(storeA.stats().subscribes, 1, 'same underlying service behind 3-layer proxies subscribes once')
    assert.equal(hooks.stats().snapshotFnChurns, 0)

    storeA.emit(new Map([['s1', { running: false }]]))
    assert.equal(hooks.lastResult().get('s1')?.running, false, 'real listener on A triggers update')
    assert.equal(hooks.stats().rerendersFromStore, 1)

    // Replace underlying Cordis service A -> B
    current = createCordisProxyService(storeB, { layers: 2 })
    hooks.runRender(() => useSessionStatuses())
    assert.equal(storeA.stats().unsubscribes, 1, 'service A unsubscribed on A->B replacement')
    assert.equal(storeA.stats().active, 0)
    assert.equal(storeB.stats().subscribes, 1, 'service B subscribed on A->B replacement')
    assert.equal(storeB.stats().active, 1)

    const rerendersBeforeStaleA = hooks.stats().rerendersFromStore
    storeA.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, rerendersBeforeStaleA, 'stale A emission does not trigger render')

    storeB.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, rerendersBeforeStaleA + 1, 'B emission triggers render')
    assert.equal(hooks.lastResult().get('s1')?.running, true)
    hooks.unmount()
    assert.equal(storeB.stats().active, 0)
  }

  // 2) SessionPendingBadge: proxy stability + A->B replacement
  {
    const storeA = createSubscribableStore(new Map([['s1', { pendingInteraction: { kind: 'approval' } }]]))
    const storeB = createSubscribableStore(new Map([['s1', { pendingInteraction: { kind: 'question' } }]]))
    let current = createCordisProxyService(storeA, { layers: 2 })
    const avatarContext = {
      get: name => (name === 'uiSession' ? { sessionStatus: current.get() } : undefined),
    }
    const slice = between(workspaceSidebarSource, '  function SessionPendingBadge(', '  function SessionStatusAvatars(')
    const hooks = createStrictStoreHarness()
    const SessionPendingBadge = evalSlice(slice, 'SessionPendingBadge', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      PendingBadge: 'PendingBadge',
      avatarContext,
      emptyAvatarSubscribe: () => () => {},
      emptyAvatarSnapshot: () => new Map(),
    })

    const out1 = hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    assert.equal(out1.props.kind, 'approval')
    assert.equal(storeA.stats().subscribes, 1)
    assert.equal(hooks.stats().snapshotFnChurns, 0)

    current = createCordisProxyService(storeB, { layers: 2 })
    hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    assert.equal(storeA.stats().active, 0)
    assert.equal(storeB.stats().active, 1)
    assert.equal(hooks.lastResult().props.kind, 'question')

    const beforeA = hooks.stats().rerendersFromStore
    storeA.emit(new Map([['s1', { pendingInteraction: { kind: 'plan' } }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeA)

    storeB.emit(new Map([['s1', { pendingInteraction: { kind: 'plan' } }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeA + 1)
    assert.equal(hooks.lastResult().props.kind, 'plan')
    hooks.unmount()
  }

  // 3) LocalApprovals: proxy stability + A->B replacement
  {
    const storeA = createSubscribableStore(new Map([['s1', { pendingInteraction: { kind: 'approval' } }]]))
    const storeB = createSubscribableStore(new Map([['s1', { pendingInteraction: { kind: 'approval' } }]]))
    let current = createCordisProxyService(storeA, { layers: 2 })
    const avatarContext = {
      get: name => (name === 'uiSession' ? { sessionStatus: current.get() } : undefined),
    }
    const slice = between(sharedConversationSource, '  const emptyLocalStatuses =', '  function SharedConversation(')
    const hooks = createStrictStoreHarness()
    const LocalApprovals = evalSlice(slice, 'LocalApprovals', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      SharedInteraction: 'SharedInteraction',
      transport: { current: 'local' },
      avatarContext,
      fetchHost: async () => ({ ok: false }),
      parseHostJson: async () => ({}),
    })

    const out1 = hooks.runRender(() => LocalApprovals({ sessionId: 's1' }))
    hooks.runRender(() => LocalApprovals({ sessionId: 's1' }))
    assert.equal(out1, null)
    assert.equal(storeA.stats().subscribes, 1)

    current = createCordisProxyService(storeB, { layers: 2 })
    hooks.runRender(() => LocalApprovals({ sessionId: 's1' }))
    assert.equal(storeA.stats().active, 0)
    assert.equal(storeB.stats().active, 1)

    const beforeA = hooks.stats().rerendersFromStore
    storeA.emit(new Map())
    assert.equal(hooks.stats().rerendersFromStore, beforeA)

    storeB.emit(new Map())
    assert.equal(hooks.stats().rerendersFromStore, beforeA + 1)
    assert.notEqual(hooks.lastResult(), null, 'B clearing native approval re-renders LocalApprovals')
    hooks.unmount()
  }

  // 4) useBotAvatarStatus: proxy stability + A->B replacement
  {
    const storeA = createSubscribableStore(new Map([['s1', { running: true }]]))
    const storeB = createSubscribableStore(new Map([['s1', { running: false }]]))
    let current = createCordisProxyService(storeA, { layers: 2 })
    const catalog = createSubscribableStore({ byId: { s1: { id: 's1', running: false } } })
    const avatarContext = {
      get: name => (name === 'uiSession' ? { sessionStatus: current.get() } : undefined),
      sessions: { list: createCordisProxyService(catalog).get() },
    }
    const slice = between(botProfileSource, '  function useBotAvatarStatus(', '  function BotAvatar(')
    const hooks = createStrictStoreHarness()
    const bot = { id: 'b1', main_session_id: 's1', sessions: [] }
    const useBotAvatarStatus = evalSlice(slice, 'useBotAvatarStatus', {
      ...hooks,
      cordisKey,
      avatarContext,
      sessionTreeStore: { listeners: new Set(), links: [] },
      watchesListeners: new Set(),
      workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', hosts: [] }) },
      botsStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: { bots: [bot] } }) },
      watchesSnapshot: { data: null },
      botVisualState: (_bot, statuses) => (statuses?.get?.('s1')?.running ? 'running' : 'idle'),
    })

    const out1 = hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    assert.equal(out1, 'running')
    assert.equal(storeA.stats().subscribes, 1)

    current = createCordisProxyService(storeB, { layers: 2 })
    hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    assert.equal(storeA.stats().active, 0)
    assert.equal(storeB.stats().active, 1)
    assert.equal(hooks.lastResult(), 'idle')

    const beforeA = hooks.stats().rerendersFromStore
    storeA.emit(new Map([['s1', { running: false }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeA)

    storeB.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeA + 1)
    assert.equal(hooks.lastResult(), 'running')
    hooks.unmount()
  }
})

test('Real behavior regression: BotsSidebarSection, PaSidebarCard, SessionStatusAvatars, InterfaceSettingsBody, NotificationSettingsBody handle Cordis proxies and A->B service swaps', () => {
  // 1) BotsSidebarSection
  {
    const statusA = createSubscribableStore(new Map([['s1', { running: true }]]))
    const statusB = createSubscribableStore(new Map([['s1', { running: false }]]))
    const catalogA = createSubscribableStore({ byId: { s1: { id: 's1', running: false, updatedAt: 10 } } })
    let currentStatus = createCordisProxyService(statusA, { layers: 2 })
    const currentCatalog = createCordisProxyService(catalogA, { layers: 2 })
    const bots = [{ id: 'b1', name: 'Alpha', main_session_id: 's1', pinned: false, sessions: [] }]
    const watchesSnap = { data: { tasks: [], runs: [] } }
    const emptyWatchesSnap = { data: null }

    const hooks = createStrictStoreHarness()
    const sidebarSlice = between(botProfileSource, '  function useActivePanelId(', '  function botChildSessions(') + between(botProfileSource, '  function BotsSidebarSection(', '  function botBannerStyle(')
    const BotsSidebarSection = evalSlice(`${botStatusSource}\n${sidebarSlice}`, 'BotsSidebarSection', {
      ...hooks,
      cordisKey,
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
      avatarContext: {
        get: name => (name === 'uiSession' ? { sessionStatus: currentStatus.get() } : undefined),
        sessions: { get list() { return currentCatalog.get() } },
      },
      workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }) },
      sessionTreeStore: { listeners: new Set(), links: [] },
      botActivityState: (_bot, statuses) => (statuses?.get?.('s1')?.running ? 'ongoing' : undefined),
      botVisualState: (_bot, statuses) => (statuses?.get?.('s1')?.running ? 'running' : 'idle'),
      botsActivitySummary: (_bots, statuses) => ({ state: statuses?.get?.('s1')?.running ? 'ongoing' : undefined, label: '' }),
      useCurrentSessionId: () => undefined,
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
    })

    const readRenderedBotState = () => findElements(hooks.lastResult(), el => typeof el.props['data-bot-state'] === 'string')[0]?.props['data-bot-state']

    hooks.runRender(() => BotsSidebarSection({ wide: false, host: 'local' }))
    hooks.runRender(() => BotsSidebarSection({ wide: false, host: 'local' }))
    assert.equal(statusA.stats().subscribes, 1, 'BotsSidebarSection subscribes once over Cordis proxies')
    assert.equal(catalogA.stats().subscribes, 1)
    assert.equal(readRenderedBotState(), 'running')

    statusA.emit(new Map([['s1', { running: false }]]))
    assert.equal(readRenderedBotState(), 'idle', 'BotsSidebarSection re-renders on live status emit')

    currentStatus = createCordisProxyService(statusB, { layers: 2 })
    hooks.runRender(() => BotsSidebarSection({ wide: false, host: 'local' }))
    assert.equal(statusA.stats().active, 0, 'BotsSidebarSection unsubscribes A on A->B swap')
    assert.equal(statusB.stats().active, 1, 'BotsSidebarSection subscribes B on A->B swap')

    const beforeStaleA = hooks.stats().rerendersFromStore
    statusA.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA, 'BotsSidebarSection ignores stale A emit')

    statusB.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA + 1, 'BotsSidebarSection updates on B emit')
    assert.equal(readRenderedBotState(), 'running')
    hooks.unmount()
  }

  // 2) PaSidebarCard
  {
    const statusA = createSubscribableStore(new Map([['pa-s1', { running: true }]]))
    const statusB = createSubscribableStore(new Map([['pa-s1', { running: false }]]))
    const catalogA = createSubscribableStore({ byId: { 'pa-s1': { id: 'pa-s1', running: false } } })
    let currentStatus = createCordisProxyService(statusA, { layers: 2 })
    const currentCatalog = createCordisProxyService(catalogA, { layers: 2 })
    const observedCardStates = []
    const hooks = createStrictStoreHarness()
    const paSlice = between(paCockpitSource, '  function PaSidebarCard(', '  function paFormatTime(')
    const PaSidebarCard = evalSlice(paSlice, 'PaSidebarCard', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      kodeT: s => s,
      usePaSummary: () => ({ unavailable: false, state: { main_session_id: 'pa-s1' }, config: {}, lastReceipt: null, streaming: false }),
      useWatches: () => ({ data: { tasks: [] } }),
      waitingInboxTasks: () => [],
      resolvePaIdentity: () => ({ name: 'PA', avatar: '' }),
      useAvatarLibrary: () => ({ avatars: [], loaded: true, error: '' }),
      useBotsSidebarStyle: () => 'sections',
      resolvePaIncognitoAliases: () => [],
      resolvePaSessionAliases: () => ['pa-s1'],
      resolvePaSidebarStatus: ({ statuses }) => ({
        state: statuses?.get?.('pa-s1')?.running ? 'running' : 'idle',
        pending: null,
        pendingSource: null,
        unread: 0,
      }),
      usePaPanelSelected: () => false,
      paIcon: () => null,
      renderBotSidebarCompactItem: props => { observedCardStates.push(props.state); return hooks.React.createElement('div', props) },
      renderBotSidebarCard: props => { observedCardStates.push(props.state); return hooks.React.createElement('div', props) },
      avatarContext: {
        get: name => (name === 'uiSession' ? { sessionStatus: currentStatus.get() } : undefined),
        sessions: { get list() { return currentCatalog.get() } },
      },
      workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', hosts: [] }) },
    })

    hooks.runRender(() => PaSidebarCard({ wide: false }))
    hooks.runRender(() => PaSidebarCard({ wide: false }))
    assert.equal(statusA.stats().subscribes, 1, 'PaSidebarCard subscribes once over Cordis proxies')
    assert.equal(observedCardStates.at(-1), 'running')

    currentStatus = createCordisProxyService(statusB, { layers: 2 })
    hooks.runRender(() => PaSidebarCard({ wide: false }))
    assert.equal(statusA.stats().active, 0, 'PaSidebarCard unsubscribes A on A->B swap')
    assert.equal(statusB.stats().active, 1, 'PaSidebarCard subscribes B on A->B swap')
    assert.equal(observedCardStates.at(-1), 'idle')

    const beforeStaleA = hooks.stats().rerendersFromStore
    statusA.emit(new Map([['pa-s1', { running: false }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA)

    statusB.emit(new Map([['pa-s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA + 1)
    assert.equal(observedCardStates.at(-1), 'running')
    hooks.unmount()
  }

  // 3) SessionStatusAvatars
  {
    const statusA = createSubscribableStore(new Map([['s1', { running: true }]]))
    const statusB = createSubscribableStore(new Map([['s1', { running: false }]]))
    let currentStatus = createCordisProxyService(statusA, { layers: 2 })
    const observedMaps = []
    const hooks = createStrictStoreHarness()
    const avatarsSlice = between(workspaceSidebarSource, '  function SessionStatusAvatars(', '  const MemoSessionStatusAvatars =')
    const SessionStatusAvatars = evalSlice(avatarsSlice, 'SessionStatusAvatars', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      createPortal: node => node,
      kodeT: s => s,
      AgentAvatar: 'AgentAvatar',
      preferredAvatarState: () => 'ongoing',
      emptyAvatarSubscribe: () => () => {},
      emptyAvatarSnapshot: () => new Map(),
      avatarContext: { get: name => (name === 'uiSession' ? { sessionStatus: currentStatus.get() } : undefined) },
      delegatingParentIds: () => new Set(),
      sessionStateMap: (_rows, activeStatuses) => {
        observedMaps.push(activeStatuses)
        return new Map([['s1', activeStatuses?.get?.('s1')?.running ? 'ongoing' : 'done']])
      },
      resolveFoldedChildParents: () => new Set(),
      collectChildSessionIds: () => new Set(),
    })

    const rows = { s1: { id: 's1', agent: { type: 'codex' } } }
    const root = { current: null }
    hooks.runRender(() => SessionStatusAvatars({ root, rows }))
    hooks.runRender(() => SessionStatusAvatars({ root, rows }))
    assert.equal(statusA.stats().subscribes, 1, 'SessionStatusAvatars subscribes once over Cordis proxies')
    assert.equal(observedMaps.at(-1)?.get?.('s1')?.running, true)

    currentStatus = createCordisProxyService(statusB, { layers: 2 })
    hooks.runRender(() => SessionStatusAvatars({ root, rows }))
    assert.equal(statusA.stats().active, 0, 'SessionStatusAvatars unsubscribes A on A->B swap')
    assert.equal(statusB.stats().active, 1, 'SessionStatusAvatars subscribes B on A->B swap')
    assert.equal(observedMaps.at(-1)?.get?.('s1')?.running, false)

    const beforeStaleA = hooks.stats().rerendersFromStore
    statusA.emit(new Map([['s1', { running: false }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA)

    statusB.emit(new Map([['s1', { running: true }]]))
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA + 1)
    assert.equal(observedMaps.at(-1)?.get?.('s1')?.running, true)
    hooks.unmount()
  }

  // 4) InterfaceSettingsBody (settings-page.js)
  {
    const svcA = createSubscribableStore({ tokenIsland: true, tokenPeriod: 'today', tokenMetric: 'tokens' })
    const svcB = createSubscribableStore({ tokenIsland: false, tokenPeriod: 'month', tokenMetric: 'cost' })
    svcA.update = () => {}
    svcB.update = () => {}
    let currentSvc = createCordisProxyService(svcA, { layers: 2 })
    const hooks = createStrictStoreHarness()
    const ifaceSlice = between(settingsPageSource, '  function InterfaceSettingsBody(', '  // Mirrors mature desktop apps')
    const InterfaceSettingsBody = evalSlice(ifaceSlice, 'InterfaceSettingsBody', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      kodeT: key => key,
      Switch: 'Switch',
      SettingsTitle: 'SettingsTitle',
      IconGaugeOutlineRegular: 'IconGaugeOutlineRegular',
      SelectField: 'SelectField',
      Failure: 'Failure',
      avatarContext: { get: name => (name === 'kodeInterface' ? currentSvc.get() : undefined) },
    })

    hooks.runRender(() => InterfaceSettingsBody())
    hooks.runRender(() => InterfaceSettingsBody())
    assert.equal(svcA.stats().subscribes, 1, 'InterfaceSettingsBody subscribes once over Cordis proxies')
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Switch')[0].props.checked, true)

    currentSvc = createCordisProxyService(svcB, { layers: 2 })
    hooks.runRender(() => InterfaceSettingsBody())
    assert.equal(svcA.stats().active, 0, 'InterfaceSettingsBody unsubscribes A on A->B swap')
    assert.equal(svcB.stats().active, 1, 'InterfaceSettingsBody subscribes B on A->B swap')
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Switch')[0].props.checked, false)

    const beforeStaleA = hooks.stats().rerendersFromStore
    svcA.emit({ tokenIsland: false, tokenPeriod: 'all', tokenMetric: 'none' })
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA)

    svcB.emit({ tokenIsland: true, tokenPeriod: 'all', tokenMetric: 'tokens_cost' })
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA + 1)
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Switch')[0].props.checked, true)
    hooks.unmount()
  }

  // 5) NotificationSettingsBody (settings-page.js)
  {
    const svcA = createSubscribableStore({ permission: 'default', completed: true, waiting: true, silentSubsessions: true })
    const svcB = createSubscribableStore({ permission: 'denied', completed: false, waiting: true, silentSubsessions: true })
    svcA.enable = () => Promise.resolve()
    svcB.enable = () => Promise.resolve()
    svcA.openSettings = () => Promise.resolve()
    svcB.openSettings = () => Promise.resolve()
    svcA.update = () => {}
    svcB.update = () => {}
    let currentSvc = createCordisProxyService(svcA, { layers: 2 })
    const hooks = createStrictStoreHarness()
    const notifSlice = between(settingsPageSource, '  function notificationState(', '  function SidebarLayoutSettingsBody(')
    const NotificationSettingsBody = evalSlice(notifSlice, 'NotificationSettingsBody', {
      ...hooks,
      cordisKey,
      h: hooks.React.createElement,
      kodeT: key => key,
      Switch: 'Switch',
      Tag: 'Tag',
      SettingsTitle: 'SettingsTitle',
      SettingsTag: 'SettingsTag',
      IconInfoOutlineRegular: 'IconInfoOutlineRegular',
      Button: 'Button',
      Failure: 'Failure',
      avatarContext: { get: name => (name === 'kodeNotifications' ? currentSvc.get() : undefined) },
    })

    hooks.runRender(() => NotificationSettingsBody())
    hooks.runRender(() => NotificationSettingsBody())
    assert.equal(svcA.stats().subscribes, 1, 'NotificationSettingsBody subscribes once over Cordis proxies')
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Tag')[0].children[0], '未允许')

    currentSvc = createCordisProxyService(svcB, { layers: 2 })
    hooks.runRender(() => NotificationSettingsBody())
    assert.equal(svcA.stats().active, 0, 'NotificationSettingsBody unsubscribes A on A->B swap')
    assert.equal(svcB.stats().active, 1, 'NotificationSettingsBody subscribes B on A->B swap')
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Tag')[0].children[0], '已阻止')

    const beforeStaleA = hooks.stats().rerendersFromStore
    svcA.emit({ permission: 'granted', completed: true, waiting: true, silentSubsessions: true })
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA)

    svcB.emit({ permission: 'granted', completed: true, waiting: true, silentSubsessions: true })
    assert.equal(hooks.stats().rerendersFromStore, beforeStaleA + 1)
    assert.equal(findElements(hooks.lastResult(), el => el.type === 'Tag')[0].children[0], '已允许')
    hooks.unmount()
  }
})

test('LocalSubagentsPill refreshes on agent_id/agent_type/agent.type/agent.name mutations, invalidates cache on sessionsList A->B swap, and re-subscribes live store A->B', () => {
  const slice = between(subagentsPillSource, '  function LocalSubagentsPill(', '')
  const makeChildRow = (overrides = {}) => ({
    id: 'c1',
    title: 'Child',
    running: false,
    updatedAt: 10,
    agent_id: 'aid-1',
    agent_type: 'atype-1',
    agent: { id: 'obj-id-1', name: 'AgentOne', type: 'codex' },
    ...overrides,
  })
  const listA = createSubscribableStore({
    byId: {
      parent: { id: 'parent', title: 'Main', running: true, updatedAt: 1 },
      c1: makeChildRow(),
      other: { id: 'other', title: 'Other', running: true, updatedAt: 1 },
    },
  })
  const listB = createSubscribableStore({
    byId: {
      parent: { id: 'parent', title: 'Main', running: true, updatedAt: 1 },
      c1: makeChildRow(),
      other: { id: 'other', title: 'Other', running: true, updatedAt: 1 },
    },
  })
  const liveA = createSubscribableStore({ byId: { c1: { running: false } } })
  const liveB = createSubscribableStore({ byId: { c1: { running: false } } })

  let activeList = createCordisProxyService(listA, { layers: 2 })
  let activeLive = liveA
  const getSessionsProxy = () => {
    const wrapped = createCordisProxyService(activeLive, { layers: 2 }).get()
    return new Proxy(wrapped, {
      get(obj, prop, receiver) {
        if (prop === 'list') return activeList.get()
        if (prop === CORDIS_ORIGINAL) return obj[CORDIS_ORIGINAL]
        const val = Reflect.get(obj, prop, receiver)
        return typeof val === 'function' ? val.bind(obj) : val
      },
    })
  }

  let capturedChildSessions = null
  const hooks = createStrictStoreHarness()
  const emptyLiveSessions = { byId: {} }
  const LocalSubagentsPill = evalSlice(slice, 'LocalSubagentsPill', {
    ...hooks,
    cordisKey,
    h: hooks.React.createElement,
    SubagentsPill: 'SubagentsPill',
    useLinkedSessions: () => [{ parent: 'parent', child: 'c1', kind: 'delegate', status: 'idle' }],
    sessionTreeChildLinks: links => links,
    useSessionStatuses: () => new Map(),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => null,
    noopLiveSubscribe: () => () => {},
    getEmptyLiveSessions: () => emptyLiveSessions,
    emptyLiveSessions,
    standardNativeSubagents: () => [],
    visibleSubagentEntries: ({ childSessions }) => {
      capturedChildSessions = childSessions
      return childSessions
    },
    sessionTreeStore: { pending: null },
    refreshSessionTree: () => Promise.resolve(),
    openPeerSession: () => Promise.resolve(),
  })

  const renderPill = () => hooks.runRender(() => LocalSubagentsPill({
    sessionId: 'parent',
    sessions: getSessionsProxy(),
    useProjection: () => undefined,
  }))

  renderPill()
  renderPill()
  assert.equal(listA.stats().subscribes, 1, 'sessionsList subscribes once over Cordis proxies')
  assert.equal(liveA.stats().subscribes, 1, 'live sessions store subscribes once over Cordis proxies')
  assert.equal(hooks.stats().snapshotFnChurns, 0)
  assert.equal(capturedChildSessions[0].agent_id, 'aid-1')
  assert.equal(capturedChildSessions[0].agent_type, 'atype-1')
  assert.equal(capturedChildSessions[0].agent, 'AgentOne')

  // Unrelated session streaming update must NOT trigger re-render
  const beforeUnrelated = hooks.stats().rerendersFromStore
  listA.emit({
    byId: {
      ...listA.getSnapshot().byId,
      other: { id: 'other', title: 'Streaming Chunk #99', running: true, updatedAt: 999 },
    },
  })
  assert.equal(hooks.stats().rerendersFromStore, beforeUnrelated, 'unrelated session updates do not invalidate LocalSubagentsPill snapshot')

  // Individual mutations of agent_id, agent_type, agent.type, agent.name MUST each refresh snapshot & rendered entries
  const mutations = [
    ['agent_id', makeChildRow({ agent_id: 'aid-2' }), row => assert.equal(row.agent_id, 'aid-2')],
    ['agent_type', makeChildRow({ agent_id: 'aid-2', agent_type: 'atype-2' }), row => assert.equal(row.agent_type, 'atype-2')],
    ['agent.type', makeChildRow({ agent_id: 'aid-2', agent_type: undefined, agent: { id: 'obj-id-1', name: 'AgentOne', type: 'claude' } }), row => assert.equal(row.agent_type, 'claude')],
    ['agent.name', makeChildRow({ agent_id: 'aid-2', agent_type: undefined, agent: { id: 'obj-id-1', name: 'AgentRenamed', type: 'claude' } }), row => assert.equal(row.agent, 'AgentRenamed')],
  ]
  for (const [field, nextChild, verify] of mutations) {
    const before = hooks.stats().rerendersFromStore
    listA.emit({ byId: { ...listA.getSnapshot().byId, c1: nextChild } })
    assert.equal(hooks.stats().rerendersFromStore, before + 1, `changing ${field} alone must invalidate snapshot and re-render`)
    verify(capturedChildSessions[0])
  }

  // Sync listB to have the EXACT SAME sig as listA, then swap sessionsList A -> B
  const identicalSigChild = makeChildRow({
    agent_id: 'aid-2',
    agent_type: undefined,
    agent: { id: 'obj-id-1', name: 'AgentRenamed', type: 'claude' },
  })
  listB.emit({
    byId: {
      parent: { id: 'parent', title: 'Main', running: true, updatedAt: 1 },
      c1: identicalSigChild,
      other: { id: 'other', title: 'Other From B', running: true, updatedAt: 2 },
    },
  })
  activeList = createCordisProxyService(listB, { layers: 2 })
  renderPill()
  assert.equal(listA.stats().active, 0, 'sessionsList A unsubscribed on A->B swap')
  assert.equal(listB.stats().active, 1, 'sessionsList B subscribed on A->B swap')

  // Emitting on stale A must not re-render; emitting on B must re-render
  const beforeStaleListA = hooks.stats().rerendersFromStore
  listA.emit({ byId: { ...listA.getSnapshot().byId, c1: makeChildRow({ title: 'Stale A Title' }) } })
  assert.equal(hooks.stats().rerendersFromStore, beforeStaleListA, 'stale sessionsList A emit ignored')

  listB.emit({ byId: { ...listB.getSnapshot().byId, c1: { ...identicalSigChild, title: 'Fresh B Title' } } })
  assert.equal(hooks.stats().rerendersFromStore, beforeStaleListA + 1, 'sessionsList B emit updates pill')
  assert.equal(capturedChildSessions[0].title, 'Fresh B Title')

  // Also verify listedCacheRef specifically invalidated on A->B swap even when sig is identical
  {
    const inspectHooks = createStrictStoreHarness()
    let capturedGetListed
    const origSync = inspectHooks.useSyncExternalStore
    let callIdx = 0
    inspectHooks.useSyncExternalStore = (sub, getSnap) => {
      if (callIdx % 2 === 0) capturedGetListed = getSnap
      callIdx++
      return origSync(sub, getSnap)
    }
    const listX = createSubscribableStore({ byId: { c1: makeChildRow() } })
    const listY = createSubscribableStore({ byId: { c1: makeChildRow() } })
    let curList = listX
    const InspectPill = evalSlice(slice, 'LocalSubagentsPill', {
      ...inspectHooks,
      cordisKey,
      h: inspectHooks.React.createElement,
      SubagentsPill: 'SubagentsPill',
      useLinkedSessions: () => [{ parent: 'parent', child: 'c1', kind: 'delegate', status: 'idle' }],
      sessionTreeChildLinks: links => links,
      useSessionStatuses: () => new Map(),
      useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
      useBotsData: () => null,
      noopLiveSubscribe: () => () => {},
      getEmptyLiveSessions: () => emptyLiveSessions,
      emptyLiveSessions,
      standardNativeSubagents: () => [],
      visibleSubagentEntries: () => [],
      sessionTreeStore: { pending: null },
      refreshSessionTree: () => Promise.resolve(),
      openPeerSession: () => Promise.resolve(),
    })
    inspectHooks.runRender(() => InspectPill({ sessionId: 'parent', sessions: { list: curList }, useProjection: () => undefined }))
    const snapX = capturedGetListed()
    assert.equal(snapX.byId, listX.getSnapshot().byId)

    curList = listY
    inspectHooks.runRender(() => InspectPill({ sessionId: 'parent', sessions: { list: curList }, useProjection: () => undefined }))
    const snapY = capturedGetListed()
    assert.notEqual(snapX, snapY, 'identical sig across different sessionsList instances must invalidate cache')
    assert.equal(snapY.byId, listY.getSnapshot().byId, 'snapshot reads B byId instead of stale cached A byId')
    inspectHooks.unmount()
  }

  // Live sessions store A -> B replacement
  activeLive = liveB
  renderPill()
  assert.equal(liveA.stats().active, 0, 'live store A unsubscribed on A->B swap')
  assert.equal(liveB.stats().active, 1, 'live store B subscribed on A->B swap')

  const beforeStaleLiveA = hooks.stats().rerendersFromStore
  liveA.emit({ byId: { c1: { running: true } } })
  assert.equal(hooks.stats().rerendersFromStore, beforeStaleLiveA, 'stale live store A emit ignored')

  liveB.emit({ byId: { c1: { running: true } } })
  assert.equal(hooks.stats().rerendersFromStore, beforeStaleLiveA + 1, 'live store B emit triggers render')
  assert.equal(capturedChildSessions[0].status, 'busy')
  hooks.unmount()
})

test('useDirectory stabilizes subscribe/getSnapshot, skips blank-scan when sessionId is known, and caches blank lookup by WeakMap', () => {
  const slice = between(composerSource, '  function useDirectory(', '')
  const hooks = createStrictStoreHarness()
  let storeLoads = 0
  const listStore = createSubscribableStore({
    byId: {
      s1: { id: 's1', blank: false, projectionValues: { modelSelection: { next: { provider: 'p', model: 'm1' } } } },
      blank1: { id: 'blank1', blank: true, retainedBy: { mainView: 1 } },
    },
  })
  const sessions = { list: listStore }
  const dirSnap = { data: { profiles: [] }, busy: false, error: '' }
  const dirStore = {
    subscribe: () => () => {},
    getSnapshot: () => dirSnap,
    load: () => { storeLoads++; return Promise.resolve() },
    operate: () => Promise.resolve(),
  }
  const useDirectory = evalSlice(slice, 'useDirectory', {
    ...hooks,
    transport: { current: 'local' },
    emptyAvatarSubscribe: () => () => {},
    directory: () => dirStore,
    catalogBlank: () => false,
    stagedAgent: undefined,
  })

  hooks.runRender(() => useDirectory('s1', sessions, 'local'))
  hooks.runRender(() => useDirectory('s1', sessions, 'local'))
  hooks.runRender(() => useDirectory('s1', sessions, 'local'))
  assert.equal(listStore.stats().subscribes, 1, 'known sessionId only subscribes once to sessions.list (not twice)')
  assert.equal(hooks.stats().snapshotFnChurns, 0, 'useDirectory has zero getSnapshot identity churn across renders')
  assert.equal(storeLoads, 1, 're-renders with unchanged selectedKey do not re-trigger store.load')
  hooks.unmount()

  const hooksBlank = createStrictStoreHarness()
  const useDirectoryBlank = evalSlice(slice, 'useDirectory', {
    ...hooksBlank,
    transport: { current: 'local' },
    emptyAvatarSubscribe: () => () => {},
    directory: () => dirStore,
    catalogBlank: () => false,
    stagedAgent: undefined,
  })
  const out1 = hooksBlank.runRender(() => useDirectoryBlank(undefined, sessions, 'local'))
  const out2 = hooksBlank.runRender(() => useDirectoryBlank(undefined, sessions, 'local'))
  assert.equal(out1.id, 'blank1')
  assert.equal(out2.id, 'blank1')
  assert.equal(hooksBlank.stats().snapshotFnChurns, 0)
  hooksBlank.unmount()
})

test('SteeringControls caches filtered useInput snapshot and keeps useInput/useBusyEnter references stable', () => {
  const slice = between(composerSource, '  function SteeringControls(', '  function queueRelayMeta(')
  const hooks = createStrictStoreHarness()
  let capturedProps = null
  const inputObj = {
    draft: 'hello',
    queue: [
      { id: 'q1', source: { kind: 'user' } },
      { id: 'q2', source: { kind: 'agent-message' } },
    ],
  }
  const sessionObj = {}
  const baseProps = {
    native: 'ComposerBar',
    seat: 'conversation.composer.bar',
    sessionId: 's1',
    slots: { entries: () => [{ id: 'voice' }] },
    queueSessions: { binding: () => ({ session: sessionObj }) },
    keyboard: { submit() {}, editor: null },
    useProjection: () => ({ type: 'codex' }),
    useBusyEnter: sel => sel('steer'),
    useInput: sel => sel(inputObj),
    renderSlot: () => null,
    t: k => k,
  }
  const SteeringControls = evalSlice(
    slice.replace('/* @queueOrigin */ null', 'row => row?.source?.kind ?? "user"'),
    'SteeringControls',
    {
      ...hooks,
      transport: null,
      h: (_type, props) => { capturedProps = props; return props },
    },
  )

  hooks.runRender(() => SteeringControls(baseProps))
  const firstUseInput = capturedProps.useInput
  const firstUseBusyEnter = capturedProps.useBusyEnter
  const firstVal = firstUseInput(v => v)

  hooks.runRender(() => SteeringControls(baseProps))
  const secondUseInput = capturedProps.useInput
  const secondUseBusyEnter = capturedProps.useBusyEnter
  const secondVal = secondUseInput(v => v)

  assert.equal(firstUseInput, secondUseInput, 'useInput callback reference stays stable across renders')
  assert.equal(firstUseBusyEnter, secondUseBusyEnter, 'useBusyEnter callback reference stays stable across renders')
  assert.equal(Object.is(firstVal, secondVal), true, 'filtered input object is Object.is cached across renders')
  assert.deepEqual(firstVal.queue.map(r => r.id), ['q1'])
  hooks.unmount()
})

test('PanelList never calls setState or mutates committed state during render, ignores uncommitted shrink renders, and clamps when committed rows shrink', () => {
  const slice = between(sessionPanelSource, '  function PanelList(', '  function DisclosurePanelRows(')
  const hooks = createStrictStoreHarness()
  const PanelList = evalSlice(slice, 'PanelList', {
    ...hooks,
    kodeT: s => s,
    h: hooks.React.createElement,
  })

  const renderFold = (_name, props) => props
  const foldOf = out => {
    const bar = out.children[out.children.length - 1]
    assert.equal(bar?.props?.className, 'kode-panel-fold-bar', 'PanelList keeps a persistent fold bar wrapper whenever foldable')
    return { bar, fold: bar.children[0], earlyCollapse: bar.children[1] }
  }
  const rows10 = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}` }))
  const out1 = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(hooks.stats().renderPhaseSetStateCalls, 0)
  foldOf(out1).fold.onToggle()
  const out2 = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(out2.children.filter(c => typeof c === 'string').length, 8)

  // Uncommitted / abandoned shrink render derives 2 visible rows without mutating committed extraCount (5).
  const abandoned = hooks.runRender(
    () => PanelList({ rows: rows10.slice(0, 2), renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }),
    { commit: false },
  )
  assert.equal(abandoned.children.filter(c => typeof c === 'string').length, 2)
  const afterAbandoned = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(afterAbandoned.children.filter(c => typeof c === 'string').length, 8, 'uncommitted shrink render must not pollute committed extraCount')

  // Committed shrink render flushes effect clamp so later growth starts from clamped extraCount (0).
  const out3 = hooks.runRender(() => PanelList({ rows: rows10.slice(0, 2), renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(out3.children.filter(c => typeof c === 'string').length, 2)
  const out4 = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(out4.children.filter(c => typeof c === 'string').length, 3, 'committed shrink to <= visibleLimit clamps committed extraCount to 0')

  // Long list: +5 (8) -> +5 (13) -> expand-all remaining (30) -> mid-way & full collapse stay render-pure with persistent wrapper.
  const rows30 = Array.from({ length: 30 }, (_, i) => ({ id: `r${i}` }))
  const l1 = hooks.runRender(() => PanelList({ rows: rows30, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  const f1 = foldOf(l1)
  assert.equal(Boolean(f1.earlyCollapse), false)
  f1.fold.onToggle()
  const l2 = hooks.runRender(() => PanelList({ rows: rows30, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(l2.children.filter(c => typeof c === 'string').length, 8)
  const f2 = foldOf(l2)
  assert.equal(f2.earlyCollapse?.props?.className, 'kode-panel-fold-collapse')
  f2.fold.onToggle()
  const l3 = hooks.runRender(() => PanelList({ rows: rows30, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(l3.children.filter(c => typeof c === 'string').length, 13)
  const f3 = foldOf(l3)
  assert.equal(f3.fold.label, '展开全部剩余 {n} 项')
  f3.fold.onToggle()
  const l4 = hooks.runRender(() => PanelList({ rows: rows30, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(l4.children.filter(c => typeof c === 'string').length, 30)
  const f4 = foldOf(l4)
  assert.equal(f4.fold.expanded, true)
  assert.equal(Boolean(f4.earlyCollapse), false)
  f4.fold.onToggle()
  const l5 = hooks.runRender(() => PanelList({ rows: rows30, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(l5.children.filter(c => typeof c === 'string').length, 3)

  assert.equal(hooks.stats().renderPhaseSetStateCalls, 0, 'PanelList must never call setState during render')
  hooks.unmount()
})

test('WorkspaceArrival, PaSidebarCard, useSlotEntry, GoalBar, cli-access-ui, desktop-panels, settings-page, workbench-ui stabilize getSnapshot and Cordis proxies', () => {
  const wsArrival = between(workspaceSidebarSource, '  function WorkspaceArrival(', '  function ProjectFlow(')
  assert.doesNotMatch(wsArrival, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  const paCard = between(paCockpitSource, '  function PaSidebarCard(', '    const selected = usePaPanelSelected()')
  assert.doesNotMatch(paCard, /\[statusSource,/)
  const slotEntry = between(sessionPanelSource, '  function useSlotEntry(', '  function legacyHeader(')
  assert.doesNotMatch(slotEntry, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  assert.doesNotMatch(goalSource, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  assert.doesNotMatch(cliAccessSource, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  assert.doesNotMatch(desktopPanelsSource, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  assert.doesNotMatch(settingsPageSource, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
  assert.doesNotMatch(workbenchUiSource, /useSyncExternalStore\([^,]+,\s*\(\)\s*=>/)
})

test('built packages/chat/client.js guards event-feed quota observer against missing change / error payload', () => {
  assert.ok(
    builtChatClient.includes('if (change?.kind !== "append" || !Array.isArray(change.entries)) return;'),
    'eventSource subscriber must guard against missing change / entries',
  )
  assert.ok(
    builtChatClient.includes('const code = event.data?.reason?.error?.code;'),
    'eventSource subscriber must guard against missing reason.error',
  )
  assert.ok(
    !builtChatClient.includes('react.useSyncExternalStore(subscribe, () => targets.get(props.sessionId))'),
    'workbench-ui job-list portal must stabilize getSnapshot',
  )
})

test('cordis.patch.yml tightens ui-workspace recentViewLimit without modifying node_modules', () => {
  const patch = include.parseEntryYaml ? include.parseEntryYaml(cordisPatchYml) : load(cordisPatchYml, { schema: include.entryListSchema })
  const wsEntry = patch.find(row => row.id === 'ui-workspace')
  assert.ok(wsEntry, 'cordis.patch.yml must configure ui-workspace')
  assert.equal(wsEntry.config?.recentViewLimit, 3)
  assert.ok(Number.isInteger(wsEntry.config?.recentViewLimit) && wsEntry.config.recentViewLimit >= 1 && wsEntry.config.recentViewLimit <= 5)
})

test('Real React 19 runtime verification: 100 rapid [client-store] + Cordis-proxy emissions trigger zero React #185 errors and handle A->B swap', async t => {
  const reactLib = join(dshDir, 'node_modules/@deepseek-ai/dsh-client-ui-react/lib')
  if (!existsSync(reactLib)) {
    t.skip('dsh-client-ui-react not installed in this checkout')
    return
  }
  const makeEl = tag => ({
    nodeType: 1, tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: [], parentNode: null, style: {}, ownerDocument: null,
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c },
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c },
    insertBefore(c, ref) { c.parentNode = this; const i = this.childNodes.indexOf(ref); if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c },
    setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {}, contains() { return false },
  })
  const doc = {
    nodeType: 9, nodeName: '#document', documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
    createElement(tag) { const e = makeEl(tag); e.ownerDocument = doc; return e },
    createElementNS(ns, tag) { const e = makeEl(tag); e.namespaceURI = ns; e.ownerDocument = doc; return e },
    createTextNode(text) { return { nodeType: 3, nodeValue: String(text), parentNode: null, ownerDocument: doc } },
    createComment(text) { return { nodeType: 8, nodeValue: String(text), parentNode: null, ownerDocument: doc } },
    addEventListener() {}, removeEventListener() {},
  }
  doc.documentElement.ownerDocument = doc
  doc.body.ownerDocument = doc

  const openedChannels = []
  class UnrefMessageChannel extends globalThis.MessageChannel {
    constructor() {
      super()
      this.port1.unref?.()
      this.port2.unref?.()
      openedChannels.push(this)
    }
  }
  const chunks = {}
  const fakeWindow = {
    document: doc,
    navigator: { userAgent: 'node' },
    performance: globalThis.performance,
    MessageChannel: UnrefMessageChannel,
    setTimeout, clearTimeout, queueMicrotask,
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8, DOCUMENT_NODE: 9, DOCUMENT_FRAGMENT_NODE: 11 },
    HTMLElement: function () {}, HTMLIFrameElement: function () {}, SVGElement: function () {}, Element: function () {},
    __ModuleLoader__: { load(def) { chunks[def.chunk || def.id] = def } },
  }
  fakeWindow.window = fakeWindow
  fakeWindow.self = fakeWindow
  doc.defaultView = fakeWindow

  const loadEnv = {
    window: fakeWindow,
    self: fakeWindow,
    document: doc,
    navigator: fakeWindow.navigator,
    MessageChannel: UnrefMessageChannel,
    Node: fakeWindow.Node,
    HTMLElement: fakeWindow.HTMLElement,
    HTMLIFrameElement: fakeWindow.HTMLIFrameElement,
    SVGElement: fakeWindow.SVGElement,
    Element: fakeWindow.Element,
  }
  for (const f of readdirSync(reactLib).filter(x => x.startsWith('client.') && x.endsWith('.js'))) {
    evalSlice(readFileSync(join(reactLib, f), 'utf8'), 'undefined', loadEnv)
  }
  const cache = {}
  const req = id => {
    const key = id === 'react' ? 'client.react.js'
      : id === 'react-dom' ? 'client.react-dom.js'
      : id === 'react-dom/client' ? 'client.react-dom-client.js'
      : id.replace(/^\.\//, '')
    if (cache[key]) return cache[key]
    return (cache[key] = chunks[key].factory(req))
  }
  const React = req('react')
  const ReactDOMClient = req('react-dom/client')

  const listStore = createSubscribableStore({
    byId: {
      s1: { id: 's1', blank: false, title: 'T0', updatedAt: 0, projectionValues: { modelSelection: { next: { provider: 'p', model: 'm' } } } },
      other: { id: 'other', title: 'O0', updatedAt: 0 },
    },
  })
  const sessions = { list: listStore }
  const statusA = createSubscribableStore(new Map([['s1', { running: true }]]))
  const statusB = createSubscribableStore(new Map([['s1', { running: false }]]))
  let activeStatus = createCordisProxyService(statusA, { layers: 2 })
  const dirSnap = { data: { profiles: [] }, busy: false, error: '' }
  const dirStore = { subscribe: () => () => {}, getSnapshot: () => dirSnap, load: () => Promise.resolve(), operate: () => Promise.resolve() }

  const hookEnv = {
    React,
    cordisKey,
    useRef: React.useRef,
    useState: React.useState,
    useCallback: React.useCallback,
    useMemo: React.useMemo,
    useEffect: React.useEffect,
    useSyncExternalStore: React.useSyncExternalStore,
    h: React.createElement,
    PendingBadge: ({ kind }) => React.createElement('span', null, kind ?? ''),
    transport: { current: 'local' },
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarSnapshot: () => new Map(),
    directory: () => dirStore,
    catalogBlank: () => false,
    stagedAgent: undefined,
    avatarContext: { get: name => (name === 'uiSession' ? { sessionStatus: activeStatus.get() } : undefined), sessions },
  }
  const useDirectory = evalSlice(between(composerSource, '  function useDirectory(', ''), 'useDirectory', hookEnv)
  const useSessionStatuses = evalSlice(between(botProfileSource, '  function useSessionStatuses(', '  /** Unread bot notifications'), 'useSessionStatuses', hookEnv)
  const SessionPendingBadge = evalSlice(between(workspaceSidebarSource, '  function SessionPendingBadge(', '  function SessionStatusAvatars('), 'SessionPendingBadge', hookEnv)

  const seenRunning = []
  function HarnessApp({ tick = 0 }) {
    const dir = useDirectory('s1', sessions, 'local')
    const statuses = useSessionStatuses()
    seenRunning.push(Boolean(statuses.get('s1')?.running))
    return React.createElement(
      'div',
      { 'data-tick': tick },
      String(dir.id),
      String(statuses.get('s1')?.running),
      React.createElement(SessionPendingBadge, { sessionId: 's1' }),
    )
  }

  const root = ReactDOMClient.createRoot(doc.createElement('div'))
  try {
    root.render(React.createElement(HarnessApp, { tick: 0 }))
    await new Promise(resolve => setTimeout(resolve, 30))

    const caughtErrors = []
    for (let i = 1; i <= 100; i++) {
      try {
        listStore.emit({
          byId: {
            ...listStore.getSnapshot().byId,
            other: { id: 'other', title: `Streaming ${i}`, updatedAt: i },
          },
        })
      } catch (err) { caughtErrors.push(err) }
      try {
        statusA.emit(new Map([['s1', { running: i % 2 === 0 }]]))
      } catch (err) { caughtErrors.push(err) }
      await Promise.resolve()
    }
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(caughtErrors.length, 0, `expected 0 React #185 errors under 100 rapid bursts, got: ${caughtErrors.map(e => e.message).join('; ')}`)
    assert.equal(statusA.stats().subscribes, 2, 'useSessionStatuses + SessionPendingBadge each subscribed exactly once despite 100 renders over Cordis proxy')

    // Swap underlying Cordis service A -> B inside real React 19
    activeStatus = createCordisProxyService(statusB, { layers: 2 })
    root.render(React.createElement(HarnessApp, { tick: 1 }))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(statusA.stats().active, 0, 'real React 19 unsubscribed A on A->B swap')
    assert.equal(statusB.stats().active, 2, 'real React 19 subscribed B on A->B swap')
    assert.equal(seenRunning.at(-1), false)

    statusB.emit(new Map([['s1', { running: true }]]))
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(seenRunning.at(-1), true, 'real React 19 updates on B emit after swap')
  } finally {
    root.unmount()
    for (const ch of openedChannels) {
      ch.port1.close()
      ch.port2.close()
    }
  }
})
