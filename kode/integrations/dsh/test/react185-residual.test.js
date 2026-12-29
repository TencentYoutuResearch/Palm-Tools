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
  readAgentFile('composer.js'),
  readAgentFile('bot-profile.js'),
  readAgentFile('pa-cockpit.js'),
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

/**
 * Simulates Cordis Service proxy (`ra()` / `rv()`):
 * - Every `get()` returns a fresh Proxy object (`proxyA !== proxyB`).
 * - Every property read of a function (`.subscribe`, `.getSnapshot`) returns a fresh bound function (`fnA !== fnB`).
 */
function createCordisProxyService(target) {
  const wrap = () => new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver)
      return typeof value === 'function' ? value.bind(obj) : value
    },
  })
  return { get: wrap }
}

/**
 * Strict React 19 hooks harness tracking BOTH subscribe churn AND getSnapshot identity churn
 * (which schedules React's `updateStoreInstance` layout effect on every render).
 */
function createStrictStoreHarness() {
  const slots = []
  let idx = 0
  let subscribes = 0
  let unsubscribes = 0
  let snapshotFnChurns = 0
  let renderPhaseSetStateCalls = 0
  let rendering = false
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
      slots[slot] = {
        kind: 'sync',
        subscribe,
        getSnapshot,
        value: first,
        unsubscribe: typeof unsub === 'function' ? unsub : () => {},
      }
    } else {
      if (prev.getSnapshot !== getSnapshot) snapshotFnChurns++
      prev.getSnapshot = getSnapshot
      prev.value = first
    }
    return first
  }

  const runRender = fn => {
    idx = 0
    rendering = true
    let result
    try {
      result = fn()
    } finally {
      rendering = false
    }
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
    stats: () => ({ subscribes, unsubscribes, snapshotFnChurns, renderPhaseSetStateCalls }),
  }
}

test('Cordis Service proxy churn fix: useSessionStatuses, SessionPendingBadge, LocalApprovals, useBotAvatarStatus stay 0-churn across renders', () => {
  const statusMap = new Map([['s1', { running: true, pendingInteraction: { kind: 'approval' } }]])
  const statusListeners = new Set()
  let rawSubscribes = 0
  const rawStatusService = {
    subscribe(fn) {
      rawSubscribes++
      statusListeners.add(fn)
      return () => statusListeners.delete(fn)
    },
    getSnapshot() {
      return statusMap
    },
  }
  const proxiedStatus = createCordisProxyService(rawStatusService)
  assert.notEqual(proxiedStatus.get(), proxiedStatus.get())
  assert.notEqual(proxiedStatus.get().subscribe, proxiedStatus.get().subscribe)

  const catalog = {
    subscribe: () => () => {},
    getSnapshot: () => ({ byId: { s1: { id: 's1', running: true } } }),
  }
  const avatarContext = {
    get: name => (name === 'uiSession' ? { sessionStatus: proxiedStatus.get() } : undefined),
    sessions: { list: catalog },
  }

  // 1) useSessionStatuses
  {
    const slice = between(botProfileSource, '  function useSessionStatuses(', '  /** Unread bot notifications')
    const hooks = createStrictStoreHarness()
    const useSessionStatuses = evalSlice(slice, 'useSessionStatuses', {
      ...hooks,
      avatarContext,
      emptyAvatarSubscribe: () => () => {},
      emptyAvatarSnapshot: () => new Map(),
    })
    const before = rawSubscribes
    const r1 = hooks.runRender(() => useSessionStatuses())
    const r2 = hooks.runRender(() => useSessionStatuses())
    const r3 = hooks.runRender(() => useSessionStatuses())
    assert.equal(Object.is(r1, r2), true)
    assert.equal(Object.is(r2, r3), true)
    assert.equal(rawSubscribes - before, 1, 'useSessionStatuses subscribes once despite Cordis proxy')
    assert.equal(hooks.stats().snapshotFnChurns, 0, 'useSessionStatuses has zero getSnapshot churn')
    hooks.unmount()
  }

  // 2) SessionPendingBadge
  {
    const slice = between(workspaceSidebarSource, '  function SessionPendingBadge(', '  function SessionStatusAvatars(')
    const hooks = createStrictStoreHarness()
    const SessionPendingBadge = evalSlice(slice, 'SessionPendingBadge', {
      ...hooks,
      h: hooks.React.createElement,
      PendingBadge: 'PendingBadge',
      avatarContext,
      emptyAvatarSubscribe: () => () => {},
      emptyAvatarSnapshot: () => new Map(),
    })
    const before = rawSubscribes
    hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    hooks.runRender(() => SessionPendingBadge({ sessionId: 's1' }))
    assert.equal(rawSubscribes - before, 1, 'SessionPendingBadge subscribes once despite Cordis proxy')
    assert.equal(hooks.stats().snapshotFnChurns, 0, 'SessionPendingBadge has zero getSnapshot churn')
    hooks.unmount()
  }

  // 3) LocalApprovals
  {
    const slice = between(sharedConversationSource, '  const emptyLocalStatuses =', '  function SharedConversation(')
    const hooks = createStrictStoreHarness()
    const LocalApprovals = evalSlice(slice, 'LocalApprovals', {
      ...hooks,
      h: hooks.React.createElement,
      SharedInteraction: 'SharedInteraction',
      transport: { current: 'local' },
      avatarContext,
      fetchHost: async () => ({ ok: false }),
      parseHostJson: async () => ({}),
    })
    const before = rawSubscribes
    const out1 = hooks.runRender(() => LocalApprovals({ sessionId: 's1' }))
    const out2 = hooks.runRender(() => LocalApprovals({ sessionId: 's1' }))
    assert.equal(out1, null, 'native approval suppresses duplicate LocalApprovals card')
    assert.equal(out2, null)
    assert.equal(rawSubscribes - before, 1, 'LocalApprovals subscribes once despite Cordis proxy')
    assert.equal(hooks.stats().snapshotFnChurns, 0, 'LocalApprovals has zero getSnapshot churn')
    hooks.unmount()
  }

  // 4) useBotAvatarStatus
  {
    const slice = between(botProfileSource, '  function useBotAvatarStatus(', '  function BotAvatar(')
    const hooks = createStrictStoreHarness()
    const bot = { id: 'b1', main_session_id: 's1', sessions: [] }
    const useBotAvatarStatus = evalSlice(slice, 'useBotAvatarStatus', {
      ...hooks,
      avatarContext,
      sessionTreeStore: { listeners: new Set(), links: [] },
      watchesListeners: new Set(),
      workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', hosts: [] }) },
      botsStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: { bots: [bot] } }) },
      watchesSnapshot: { data: null },
      botVisualState: () => 'running',
    })
    const before = rawSubscribes
    hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    hooks.runRender(() => useBotAvatarStatus(bot, true, 'local'))
    assert.equal(rawSubscribes - before, 1, 'useBotAvatarStatus subscribes once despite Cordis proxy')
    assert.equal(hooks.stats().snapshotFnChurns, 0, 'useBotAvatarStatus has zero getSnapshot churn')
    hooks.unmount()
  }
})

test('useDirectory stabilizes subscribe/getSnapshot, skips blank-scan when sessionId is known, and caches blank lookup by WeakMap', () => {
  const slice = between(composerSource, '  function useDirectory(', '')
  const hooks = createStrictStoreHarness()
  let listSubscribes = 0
  let storeLoads = 0
  const byId = {
    s1: { id: 's1', blank: false, projectionValues: { modelSelection: { next: { provider: 'p', model: 'm1' } } } },
    blank1: { id: 'blank1', blank: true, retainedBy: { mainView: 1 } },
  }
  const sessions = {
    list: {
      subscribe: () => { listSubscribes++; return () => {} },
      getSnapshot: () => ({ byId }),
    },
  }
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
  assert.equal(listSubscribes, 1, 'known sessionId only subscribes once to sessions.list (not twice)')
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

test('LocalSubagentsPill ignores unrelated sessions.list updates and avoids Cordis proxy churn', () => {
  const slice = between(subagentsPillSource, '  function LocalSubagentsPill(', '')
  const hooks = createStrictStoreHarness()
  let listState = {
    byId: {
      parent: { id: 'parent', title: 'Main', running: true, updatedAt: 1 },
      other: { id: 'other', title: 'Other', running: true, updatedAt: 1 },
    },
  }
  let listSubscribes = 0
  const list = {
    subscribe: () => { listSubscribes++; return () => {} },
    getSnapshot: () => listState,
  }
  const sessions = { list }
  const emptyLiveSessions = { byId: {} }
  const sandbox = {
    ...hooks,
    h: hooks.React.createElement,
    SubagentsPill: 'SubagentsPill',
    useLinkedSessions: () => [],
    sessionTreeChildLinks: () => [],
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
  }
  const LocalSubagentsPill = evalSlice(slice, 'LocalSubagentsPill', sandbox)

  const props = { sessionId: 'parent', sessions, useProjection: () => undefined }
  hooks.runRender(() => LocalSubagentsPill(props))
  const firstListedValue = hooks.runRender(() => LocalSubagentsPill(props))
  assert.equal(listSubscribes, 1)
  assert.equal(hooks.stats().snapshotFnChurns, 0)

  let capturedGetSnapshot
  const inspectHooks = createStrictStoreHarness()
  const origSync = inspectHooks.useSyncExternalStore
  let syncIndex = 0
  inspectHooks.useSyncExternalStore = (sub, getSnap) => {
    if (syncIndex === 0) capturedGetSnapshot = getSnap
    syncIndex++
    return origSync(sub, getSnap)
  }
  const InspectPill = evalSlice(slice, 'LocalSubagentsPill', { ...sandbox, ...inspectHooks })
  inspectHooks.runRender(() => InspectPill(props))
  const snapBefore = capturedGetSnapshot()
  listState = {
    byId: {
      parent: { id: 'parent', title: 'Main', running: true, updatedAt: 3 },
      other: { id: 'other', title: 'Other Streaming Chunk #100', running: true, updatedAt: 100 },
    },
  }
  const snapAfter = capturedGetSnapshot()
  assert.equal(Object.is(snapBefore, snapAfter), true, 'unrelated streaming updates do not invalidate LocalSubagentsPill snapshot')

  listState = {
    byId: {
      ...listState.byId,
      brandNew: { id: 'brandNew', title: 'New Child' },
    },
  }
  const snapExpanded = capturedGetSnapshot()
  assert.equal(Object.is(snapAfter, snapExpanded), false, 'new session in catalog updates snapshot')
  assert.equal(snapExpanded.size, 3)
  assert.ok(firstListedValue)
  hooks.unmount()
  inspectHooks.unmount()
})

test('PanelList never calls setState during render and still clamps when rows shrink', () => {
  const slice = between(sessionPanelSource, '  function PanelList(', '  function DisclosurePanelRows(')
  const hooks = createStrictStoreHarness()
  const PanelList = evalSlice(slice, 'PanelList', {
    ...hooks,
    kodeT: s => s,
    h: hooks.React.createElement,
  })

  const renderFold = (_name, props) => props
  const rows10 = Array.from({ length: 10 }, (_, i) => ({ id: `r${i}` }))
  const out1 = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(hooks.stats().renderPhaseSetStateCalls, 0)
  out1.children[out1.children.length - 1].onToggle()
  const out2 = hooks.runRender(() => PanelList({ rows: rows10, renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(out2.children.filter(c => typeof c === 'string').length, 8)
  const out3 = hooks.runRender(() => PanelList({ rows: rows10.slice(0, 2), renderFactorySlot: renderFold, renderRow: r => r.id, visibleLimit: 3 }))
  assert.equal(out3.children.filter(c => typeof c === 'string').length, 2)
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

test('Real React 19 runtime verification: 100 rapid [client-store] + Cordis-proxy emissions trigger zero React #185 errors on fixed hooks', async t => {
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

  let listSnap = { byId: { s1: { id: 's1', blank: false, title: 'T0', updatedAt: 0, projectionValues: { modelSelection: { next: { provider: 'p', model: 'm' } } } }, other: { id: 'other', title: 'O0', updatedAt: 0 } } }
  const listListeners = new Set()
  const sessions = {
    list: {
      subscribe: fn => { listListeners.add(fn); return () => listListeners.delete(fn) },
      getSnapshot: () => listSnap,
    },
  }
  let statusSnap = new Map([['s1', { running: true }]])
  const statusListeners = new Set()
  let statusSubCount = 0
  const rawStatus = {
    subscribe: fn => { statusSubCount++; statusListeners.add(fn); return () => statusListeners.delete(fn) },
    getSnapshot: () => statusSnap,
  }
  const proxiedStatus = createCordisProxyService(rawStatus)
  const dirSnap = { data: { profiles: [] }, busy: false, error: '' }
  const dirStore = { subscribe: () => () => {}, getSnapshot: () => dirSnap, load: () => Promise.resolve(), operate: () => Promise.resolve() }

  const hookEnv = {
    React,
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
    avatarContext: { get: name => (name === 'uiSession' ? { sessionStatus: proxiedStatus.get() } : undefined), sessions },
  }
  const useDirectory = evalSlice(between(composerSource, '  function useDirectory(', ''), 'useDirectory', hookEnv)
  const useSessionStatuses = evalSlice(between(botProfileSource, '  function useSessionStatuses(', '  /** Unread bot notifications'), 'useSessionStatuses', hookEnv)
  const SessionPendingBadge = evalSlice(between(workspaceSidebarSource, '  function SessionPendingBadge(', '  function SessionStatusAvatars('), 'SessionPendingBadge', hookEnv)

  function HarnessApp() {
    const dir = useDirectory('s1', sessions, 'local')
    const statuses = useSessionStatuses()
    return React.createElement(
      'div',
      null,
      String(dir.id),
      String(statuses.get('s1')?.running),
      React.createElement(SessionPendingBadge, { sessionId: 's1' }),
    )
  }

  const root = ReactDOMClient.createRoot(doc.createElement('div'))
  try {
    root.render(React.createElement(HarnessApp))
    await new Promise(resolve => setTimeout(resolve, 30))

    const caughtErrors = []
    for (let i = 1; i <= 100; i++) {
      listSnap = {
        byId: {
          ...listSnap.byId,
          other: { id: 'other', title: `Streaming ${i}`, updatedAt: i },
        },
      }
      for (const fn of [...listListeners]) {
        try { fn() } catch (err) { caughtErrors.push(err) }
      }
      statusSnap = new Map([['s1', { running: i % 2 === 0 }]])
      for (const fn of [...statusListeners]) {
        try { fn() } catch (err) { caughtErrors.push(err) }
      }
      await Promise.resolve()
    }
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(caughtErrors.length, 0, `expected 0 React #185 errors under 100 rapid bursts, got: ${caughtErrors.map(e => e.message).join('; ')}`)
    assert.equal(statusSubCount, 2, 'useSessionStatuses + SessionPendingBadge each subscribed exactly once despite 100 renders over Cordis proxy')
  } finally {
    root.unmount()
    for (const ch of openedChannels) {
      ch.port1.close()
      ch.port2.close()
    }
  }
})
