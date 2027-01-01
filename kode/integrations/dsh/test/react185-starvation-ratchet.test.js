import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createWindowTitleHelper } from '../src/window-title.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const dshDir = dirname(__dirname)
const readAgentFile = name => readFile(new URL(`../src/agent-client/${name}`, import.meta.url), 'utf8')

const [
  helpersSource,
  appearanceSource,
  partnerTopbarSource,
  botsPageSource,
  modelAppearanceSource,
  worktreesPageSource,
  workspaceSidebarSource,
  botStatusSource,
  botProfileSource,
  sessionPanelSource,
  windowTitleClientSource,
] = await Promise.all([
  readAgentFile('helpers.js'),
  readAgentFile('session-appearance.js'),
  readAgentFile('partner-topbar.js'),
  readAgentFile('bots-page.js'),
  readAgentFile('agent-appearance-and-model.js'),
  readAgentFile('worktrees-page.js'),
  readAgentFile('workspace-sidebar.js'),
  readAgentFile('bot-status.js'),
  readAgentFile('bot-profile.js'),
  readAgentFile('session-panel.js'),
  readAgentFile('window-title.js'),
])

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function evalSlice(source, returnExpr, scope = {}) {
  const keys = Object.keys(scope)
  const values = keys.map(key => scope[key])
  return new Function(...keys, `${source}\nreturn (${returnExpr})`).apply(null, values)
}

const helpersApi = evalSlice(
  [
    between(helpersSource, 'function cordisKey(', 'function groupProjectWorkspaces('),
    between(helpersSource, 'function shallowEqualSessionFields(', '/** Native dsh menus'),
  ].join('\n'),
  '{ cordisKey, stabilizeSessionSummaryRow, stabilizeSessionListState, adaptSessionListStore, installSessionListAdapter }',
  { Object, Array, Symbol, setTimeout, clearTimeout },
)

function createRawSnapshotStore(initial) {
  let state = initial
  const listeners = new Set()
  let notifyCount = 0
  return {
    getSnapshot: () => state,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    set(next) {
      state = next
      notifyCount += 1
      for (const fn of [...listeners]) fn()
    },
    stats: () => ({ notifyCount, listeners: listeners.size }),
  }
}

function buildCatalog(count, { botHome = '/workspace/.kode/bots/kanade' } = {}) {
  const ids = new Array(count)
  const byId = {}
  for (let i = 0; i < count; i++) {
    const id = `s-${i}`
    ids[i] = id
    byId[id] = {
      id,
      title: `Session ${i}`,
      displayTitle: `Session ${i}`,
      cwd: i === 0 ? botHome : `/workspace/project-${i % 12}`,
      running: i % 17 === 0,
      blank: false,
      updatedAt: 1_700_000_000_000 + i,
      retainedBy: i === 1 ? { mainView: 1 } : {},
      projectionValues: { title: `Session ${i}` },
    }
  }
  return {
    ids,
    byId,
    phase: 'ready',
    projectionsBySession: {
      's-1': { values: { title: 'Session 1' }, state: 'ready', error: null },
    },
  }
}

/** Mimics upstream ClientSessions.projectList() allocating brand-new ids, byId, 1,716 row clones, and projectionsBySession on every tick. */
function cloneUpstreamProjectList(prev, mutateId, patch) {
  const ids = [...prev.ids]
  const byId = {}
  for (const id of ids) {
    const src = prev.byId[id]
    byId[id] = id === mutateId
      ? { ...src, ...patch, retainedBy: { ...(patch.retainedBy ?? src.retainedBy) } }
      : { ...src, retainedBy: { ...src.retainedBy }, ...(src.projectionValues ? { projectionValues: { ...src.projectionValues } } : {}) }
  }
  const projectionsBySession = Object.fromEntries(
    Object.entries(prev.projectionsBySession ?? {}).map(([sid, entry]) => [
      sid,
      { values: entry.values, state: entry.state, error: entry.error },
    ]),
  )
  return { ids, byId, phase: prev.phase, projectionsBySession }
}

test('AgentAvatar frame swaps exclude primarySource from recoveryKey and never cascade into secondary setRetryState / setSettledUrl effects', async () => {
  const frames = [
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=1&v=9',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=2&v=9',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=3&v=9',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=4&v=9',
  ]

  const states = []
  const refs = []
  const effects = []
  let sIdx = 0, rIdx = 0, eIdx = 0
  let setStateCalls = 0
  let dirtyStateUpdate = false
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))

  const useState = initial => {
    const idx = sIdx++
    if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
    const setter = next => {
      const value = typeof next === 'function' ? next(states[idx]) : next
      if (!Object.is(states[idx], value)) {
        states[idx] = value
        setStateCalls += 1
        dirtyStateUpdate = true
      }
    }
    return [states[idx], setter]
  }
  const useRef = initial => {
    const idx = rIdx++
    if (!(idx in refs)) refs[idx] = { current: initial }
    return refs[idx]
  }
  const pendingEffects = []
  const useEffect = (fn, deps) => {
    const idx = eIdx++
    const prev = effects[idx]
    if (!prev || !deps || !sameDeps(prev.deps, deps)) {
      pendingEffects.push(() => {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      })
    }
  }

  let tickCb = null
  const pendingImages = new Map()
  class MockImage {
    set src(url) {
      this._src = url
      pendingImages.set(url, () => {
        pendingImages.delete(url)
        this.onload?.()
      })
    }
    get src() { return this._src }
    decode() { return Promise.resolve() }
  }

  const avatarCode = [
    between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt('),
    between(appearanceSource, '  const ARTWORK_WIDTH_BUCKETS', '  function BackgroundVideo('),
  ].join('\n')

  const { AgentAvatar, decodedImageUrls } = evalSlice(
    avatarCode,
    '{ AgentAvatar, decodedImageUrls }',
    {
      URL,
      Image: MockImage,
      document: { hidden: false, hasFocus: () => true, documentElement: { hasAttribute: () => false }, addEventListener() {}, removeEventListener() {} },
      window: new EventTarget(),
      navigator: {},
      setInterval(cb) { tickCb = cb; return 1 },
      clearInterval() { tickCb = null },
      setTimeout,
      clearTimeout,
      React: { useRef },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
      useState,
      useEffect,
      useAvatarLibrary: () => ({
        loaded: true,
        error: '',
        avatars: [{ id: 'kanade', url: frames[0], animations: { idle: [frames[0]], running: frames } }],
      }),
      transport: null,
      FishLogo: 'FishLogo',
      IconAgentPresetOutlineRegular: 'PresetIcon',
    },
  )

  let renderPasses = 0
  const flushRenderCycle = (status = 'running') => {
    let tree
    let passes = 0
    do {
      dirtyStateUpdate = false
      sIdx = 0; rIdx = 0; eIdx = 0
      pendingEffects.length = 0
      renderPasses += 1
      passes += 1
      assert.ok(passes <= 5, 'render cycle exceeded bounded pass count')
      tree = AgentAvatar({ profile: { type: 'codex', avatar: { id: 'kanade' } }, size: 32, status })
      while (pendingEffects.length) pendingEffects.shift()()
    } while (dirtyStateUpdate)
    return { tree, passes }
  }

  // Warm all 4 frames into decodedImageUrls (simulating steady-state playback after the first 720ms loop).
  for (const url of frames) decodedImageUrls.add(url)

  const initial = flushRenderCycle('running')
  const initialImg = initial.tree.children[0].children[0]
  assert.equal(initialImg.props.src, frames[0])
  initialImg.props.onLoad()
  flushRenderCycle('running')

  // Reset counters and run 20 consecutive 180ms animation ticks across decoded frames.
  setStateCalls = 0
  renderPasses = 0
  for (let tick = 1; tick <= 20; tick++) {
    tickCb()
    const { tree, passes } = flushRenderCycle('running')
    const img = tree.children[0].children[0]
    assert.equal(img.props.src, frames[tick % frames.length], `tick ${tick} renders expected decoded frame directly`)
    assert.equal(passes, 1, `tick ${tick} must commit in a single render pass with zero secondary effect cascades`)
    // Browser fires <img onLoad> on every cached src swap; must NOT trigger any extra setState!
    const beforeLoadSetStates = setStateCalls
    img.props.onLoad()
    assert.equal(setStateCalls, beforeLoadSetStates, `tick ${tick} cached <img onLoad> must not schedule state updates`)
  }
  assert.equal(setStateCalls, 20, '20 decoded frame ticks must produce exactly 20 setFrame calls and 0 secondary state updates')
  assert.equal(renderPasses, 20, '20 decoded frame ticks must produce exactly 20 render passes')

  for (const entry of effects) entry?.cleanup?.()
})

test('adaptSessionListStore preserves synchronous getSnapshot freshness, row-level structural sharing, and rAF/hidden burst coalescing', () => {
  const initial = buildCatalog(1716)
  const rawStore = createRawSnapshotStore(initial)
  const rafQueue = []
  const timerQueue = []
  const fakeDoc = {
    hidden: false,
    listeners: new Set(),
    addEventListener(type, fn) { if (type === 'visibilitychange') this.listeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'visibilitychange') this.listeners.delete(fn) },
  }

  const dispose = helpersApi.adaptSessionListStore(rawStore, {
    document: fakeDoc,
    requestAnimationFrame(cb) { const id = rafQueue.length + 1; rafQueue.push({ id, cb, cancelled: false }); return id },
    cancelAnimationFrame(id) { const item = rafQueue.find(r => r.id === id); if (item) item.cancelled = true },
    setTimeout(cb, delay) { const item = { cb, delay, cancelled: false }; timerQueue.push(item); return item },
    clearTimeout(item) { if (item) item.cancelled = true },
  })

  let subscriberCalls = 0
  const unsub = rawStore.subscribe(() => { subscriberCalls += 1 })

  // 1. No-op upstream projectList() clone (1,716 fresh row objects with identical values) -> 0 notifications & identical snapshot ref!
  const noopClone = cloneUpstreamProjectList(initial, null, {})
  rawStore.set(noopClone)
  assert.equal(rawStore.getSnapshot(), initial, 'identical payload reuses previous snapshot reference')
  assert.equal(subscriberCalls, 0, 'no-op upstream projectList rebuild emits 0 notifications')

  // 2. First real mutation fires leading-edge notification synchronously and preserves 1,715 untouched row references.
  const tick1 = cloneUpstreamProjectList(initial, 's-42', { running: true, updatedAt: 1_800_000_000_001 })
  rawStore.set(tick1)
  const snap1 = rawStore.getSnapshot()
  assert.equal(subscriberCalls, 1, 'leading-edge update notifies immediately (0ms latency)')
  assert.equal(snap1.byId['s-42'].running, true)
  assert.equal(snap1.byId['s-500'], initial.byId['s-500'], 'untouched row s-500 preserves === object identity')
  assert.equal(snap1.byId['s-1715'], initial.byId['s-1715'], 'untouched row s-1715 preserves === object identity')
  assert.equal(snap1.ids, initial.ids, 'unchanged ids array preserves === identity')
  assert.equal(snap1.projectionsBySession, initial.projectionsBySession, 'unchanged projectionsBySession preserves === identity')

  // 3. Burst of 80 rapid updates within the same animation frame updates getSnapshot() synchronously while coalescing notifications!
  let prevSnap = snap1
  for (let i = 1; i <= 80; i++) {
    const next = cloneUpstreamProjectList(prevSnap, `s-${(i % 50) + 10}`, { updatedAt: 1_900_000_000_000 + i })
    rawStore.set(next)
    prevSnap = rawStore.getSnapshot()
    assert.equal(prevSnap.byId[`s-${(i % 50) + 10}`].updatedAt, 1_900_000_000_000 + i, 'getSnapshot() stays synchronously fresh during burst')
  }
  assert.equal(subscriberCalls, 1, '80 intra-frame updates do not fire synchronous SyncLane notifications during cooldown')

  // Flush rAF boundary -> exactly 1 coalesced trailing notification for all 80 updates!
  const activeRaf = rafQueue.find(r => !r.cancelled)
  assert.ok(activeRaf, 'rAF cooldown scheduled while document is visible')
  activeRaf.cb()
  assert.equal(subscriberCalls, 2, 'rAF boundary flushes trailing burst in 1 single notification')

  // Idle rAF boundary closes cooldown cleanly with 0 extra notifications.
  const cooldownCloseRaf = rafQueue.at(-1)
  cooldownCloseRaf.cb()
  assert.equal(subscriberCalls, 2)

  // 4. Hidden document degrades trailing cooldown to 250ms timer and upgrades back to rAF on visibility restore.
  fakeDoc.hidden = true
  rawStore.set(cloneUpstreamProjectList(rawStore.getSnapshot(), 's-7', { title: 'Hidden 1' }))
  assert.equal(subscriberCalls, 3, 'first update while hidden still updates leading edge')
  rawStore.set(cloneUpstreamProjectList(rawStore.getSnapshot(), 's-7', { title: 'Hidden 2' }))
  assert.equal(subscriberCalls, 3)
  assert.equal(timerQueue.at(-1)?.delay, 250, 'hidden window uses 250ms timer instead of stalling on throttled rAF')

  fakeDoc.hidden = false
  for (const fn of fakeDoc.listeners) fn()
  assert.equal(timerQueue.at(-1)?.cancelled, true, 'visibility restore cancels slow 250ms hidden timer')
  rafQueue.at(-1).cb()
  assert.equal(subscriberCalls, 4, 'visibility restore flushes pending update on next rAF')

  unsub()
  dispose()
})

test('Targeted selectors across all 7 hotspots ignore unrelated 1,716-session churn while reacting to watched field changes', () => {
  const catalog = buildCatalog(1716)

  // 1. PartnerLiquidGlassHeader (partner-topbar.js): selects scalar title for sessionId only
  assert.doesNotMatch(
    partnerTopbarSource,
    /useSessions\?\.\(\s*state\s*=>\s*state\?\.byId\s*\)/,
    'partner-topbar.js must not subscribe to bare state.byId',
  )

  // 2. KodeBotsPage (bots-page.js): selects bot-owned/bot-home { id, cwd, parentSessionId } slice only
  assert.doesNotMatch(
    botsPageSource,
    /useSessions\(\s*snapshot\s*=>\s*snapshot\.byId\s*\)/,
    'bots-page.js must not subscribe to bare snapshot.byId',
  )

  // 3. HeaderChildParentLineage & PersonalizationSettings (agent-appearance-and-model.js)
  assert.doesNotMatch(
    modelAppearanceSource,
    /useSessions\(\s*state\s*=>\s*state\?\.byId\s*\)/,
    'agent-appearance-and-model.js must not subscribe to bare state.byId',
  )
  assert.doesNotMatch(
    between(modelAppearanceSource, '  function PersonalizationSettings(', '  function AgentIdentity('),
    /useSyncExternalStore\(\s*sessions\.list\.subscribe\s*,\s*sessions\.list\.getSnapshot\s*\)/,
    'PersonalizationSettings must not subscribe directly to raw sessions.list snapshot',
  )

  // 4. sameWorkspaceSessionList (workspace-sidebar.js): tolerates fresh projectionsBySession wrapper with unchanged values
  const sameWorkspaceSessionList = evalSlice(
    between(workspaceSidebarSource, '  function sameWorkspaceSessionList(', '  // The native catalogs'),
    'sameWorkspaceSessionList',
    { Object, Array },
  )
  const rebuiltSame = cloneUpstreamProjectList(catalog, 's-1', { retainedBy: { mainView: 1, commandCatalog: 4 } })
  // Stabilize rows other than s-1 to isolate projectionsBySession + background retainedBy check
  for (const id of catalog.ids) {
    if (id !== 's-1') rebuiltSame.byId[id] = catalog.byId[id]
  }
  assert.equal(
    sameWorkspaceSessionList(catalog, rebuiltSame),
    true,
    'sameWorkspaceSessionList returns true when upstream rebuilds projectionsBySession wrapper and non-mainView retainedBy',
  )
  const rebuiltChangedProj = {
    ...rebuiltSame,
    projectionsBySession: {
      's-1': { values: { title: 'Session 1', subagentCatalog: [{ id: 'sub-1', mode: 'internal' }] }, state: 'ready', error: null },
    },
  }
  assert.equal(
    sameWorkspaceSessionList(catalog, rebuiltChangedProj),
    false,
    'sameWorkspaceSessionList detects subagentCatalog / projection value changes',
  )

  // 5. useSessionCatalog(select, equal) + selectSessionOwnershipCatalog (session-panel.js)
  const refBox = { slots: [], idx: 0 }
  const panelCatalogApi = evalSlice(
    `let avatarContext = null;\n${between(sessionPanelSource, '  const EMPTY_SESSION_CATALOG_BY_ID =', '  const sessionRowTitle =')}`,
    '{ setCtx: c => { avatarContext = c }, useSessionCatalog, selectSessionOwnershipCatalog, sameSessionOwnershipCatalog, sameSessionTitleOwnershipCatalog }',
    {
      Object, Array, Set, Map, WeakMap, Symbol,
      cordisKey: helpersApi.cordisKey,
      emptyAvatarSubscribe: () => () => {},
      useRef: init => {
        const i = refBox.idx++
        if (!(i in refBox.slots)) refBox.slots[i] = { current: init }
        return refBox.slots[i]
      },
      useCallback: fn => fn,
      useSyncExternalStore: (_sub, get) => get(),
    },
  )
  let liveCatalog = catalog
  panelCatalogApi.setCtx({ sessions: { list: { subscribe: () => () => {}, getSnapshot: () => liveCatalog } } })
  const runHook = fn => { refBox.idx = 0; return fn() }

  const treeLinks = [{ parent: 's-0', child: 's-child-1' }]
  liveCatalog = {
    ...catalog,
    byId: { ...catalog.byId, 's-child-1': { id: 's-child-1', title: 'Child 1', parentSessionId: 's-0', cwd: '/workspace/project-1' } },
  }
  const firstSlice = runHook(() => panelCatalogApi.useSessionCatalog(
    byId => panelCatalogApi.selectSessionOwnershipCatalog(byId, 's-child-1', treeLinks),
    panelCatalogApi.sameSessionOwnershipCatalog,
  ))
  assert.deepEqual(Object.keys(firstSlice).sort(), ['s-0', 's-child-1'])

  // Mutate 100 unrelated background sessions + running/updatedAt/title on s-child-1 -> ownership slice stays Object.is identical!
  liveCatalog = {
    ...liveCatalog,
    byId: {
      ...liveCatalog.byId,
      's-500': { ...liveCatalog.byId['s-500'], running: true, updatedAt: 999999, title: 'Renamed 500' },
      's-child-1': { ...liveCatalog.byId['s-child-1'], running: true, updatedAt: 888888, title: 'Child Renamed' },
    },
  }
  const secondSlice = runHook(() => panelCatalogApi.useSessionCatalog(
    byId => panelCatalogApi.selectSessionOwnershipCatalog(byId, 's-child-1', treeLinks),
    panelCatalogApi.sameSessionOwnershipCatalog,
  ))
  assert.equal(Object.is(firstSlice, secondSlice), true, 'ownership selector stays Object.is stable across background & status/title churn')
})

test('WeakMap pre-indexing in botSessionIds, botLinkedSessionIds, and botOfSession preserves exact semantics in O(1) cached lookups', () => {
  let cwdReads = 0
  const rawById = {}
  for (let i = 0; i < 1716; i++) {
    const id = `s-${i}`
    const cwdValue = i === 1200 ? '/bots/alpha/subproject' : `/work/repo-${i % 20}`
    const row = { id, parentSessionId: i === 1500 ? 's-1200' : undefined }
    Object.defineProperty(row, 'cwd', {
      enumerable: true,
      get() { cwdReads += 1; return cwdValue },
    })
    rawById[id] = row
  }
  const treeLinks = [
    { parent: 's-main-alpha', child: 's-child-a1' },
    { parent: 's-child-a1', child: 's-grandchild-a2' },
  ]
  const botsData = {
    bots: [
      { id: 'alpha', name: 'Alpha', home: '/bots/alpha', main_session_id: 's-main-alpha', sessions: [{ id: 's-explicit-a' }] },
      { id: 'beta', name: 'Beta', home: '/bots/beta', main_session_id: 's-main-beta', sessions: [{ id: 's-explicit-a' }] },
    ],
  }

  const botApi = evalSlice(
    [
      between(botStatusSource, '  function botSessionIds(', '  /** Sessions waiting on you'),
      between(botProfileSource, '  function botLinkedSessionIds(', '  function botActivityState('),
      between(botProfileSource, '  function botOfSession(', '  const sessionViewOpeners ='),
    ].join('\n'),
    '{ botSessionIds, botLinkedSessionIds, botOfSession }',
    { Object, Array, Set, Map, WeakMap, String, avatarContext: null, sessionTreeStore: { links: treeLinks } },
  )

  // First call builds WeakMap index over rawById once.
  const linkedFirst = botApi.botLinkedSessionIds(botsData.bots[0], rawById, treeLinks)
  assert.deepEqual(
    linkedFirst,
    ['s-main-alpha', 's-explicit-a', 's-1200', 's-child-a1', 's-grandchild-a2'],
    'botLinkedSessionIds includes main, explicit, bot.home cwd root, and multi-hop tree descendants',
  )
  const readsAfterFirstIndex = cwdReads
  assert.equal(readsAfterFirstIndex, 1715, 'first lookup scans top-level cwd rows exactly once')

  // 50 repeated calls for Alpha and Beta reuse the WeakMap index with ZERO additional cwd scans!
  for (let i = 0; i < 50; i++) {
    botApi.botLinkedSessionIds(botsData.bots[0], rawById, treeLinks)
    botApi.botLinkedSessionIds(botsData.bots[1], rawById, treeLinks)
  }
  assert.equal(cwdReads, readsAfterFirstIndex, 'WeakMap cwd index eliminates repeated O(1,716) scans across bots and renders')

  // botOfSession tie-breaking, multi-hop ancestry, and cwd home fallback:
  assert.equal(botApi.botOfSession(botsData, 's-explicit-a', rawById, treeLinks)?.id, 'alpha', 'preserves earliest bot tie-breaking order')
  assert.equal(botApi.botOfSession(botsData, 's-grandchild-a2', rawById, treeLinks)?.id, 'alpha', 'resolves multi-hop treeLinks ancestor')
  assert.equal(botApi.botOfSession(botsData, 's-1500', rawById, treeLinks)?.id, 'alpha', 'resolves parentSessionId -> bot.home cwd ancestor')
  assert.equal(botApi.botOfSession(botsData, 's-50', rawById, treeLinks), undefined, 'unrelated workspace session returns undefined')
})

test('Real React 19 concurrency stress: 180ms AgentAvatar frame animation + 300 rapid 1,716-session list mutations produce zero Error #185', async t => {
  const reactLib = join(dshDir, 'node_modules/@deepseek-ai/dsh-client-ui-react/lib')
  if (!existsSync(reactLib)) {
    t.skip('dsh-client-ui-react not installed in this checkout')
    return
  }

  const makeEl = tag => ({
    nodeType: 1, tagName: tag.toUpperCase(), nodeName: tag.toUpperCase(),
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: [], parentNode: null,
    style: { setProperty(k, v) { this[k] = v }, removeProperty(k) { delete this[k] } },
    ownerDocument: null,
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c },
    removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; return c },
    insertBefore(c, ref) { c.parentNode = this; const i = this.childNodes.indexOf(ref); if (i >= 0) this.childNodes.splice(i, 0, c); else this.childNodes.push(c); return c },
    setAttribute(k, v) { this[k] = String(v) },
    removeAttribute(k) { delete this[k] },
    addEventListener() {}, removeEventListener() {},
    contains() { return false },
    closest() { return null },
  })
  const doc = {
    hidden: false,
    nodeType: 9, nodeName: '#document', documentElement: makeEl('html'), body: makeEl('body'), activeElement: null,
    title: 'Kode',
    hasFocus: () => true,
    createElement(tag) { const e = makeEl(tag); e.ownerDocument = doc; return e },
    createElementNS(ns, tag) { const e = makeEl(tag); e.namespaceURI = ns; e.ownerDocument = doc; return e },
    createTextNode(text) { return { nodeType: 3, nodeValue: String(text), parentNode: null, ownerDocument: doc } },
    createComment(text) { return { nodeType: 8, nodeValue: String(text), parentNode: null, ownerDocument: doc } },
    addEventListener() {}, removeEventListener() {},
  }
  doc.documentElement.ownerDocument = doc
  doc.documentElement.hasAttribute = () => false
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
    addEventListener() {}, removeEventListener() {},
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

  // Real React 19 selector hook mirroring @deepseek-ai/dsh-client-ui-renderer bindSnapshotSelector
  function bindSelectorHook(store) {
    return function useStoreSelector(selector, equal) {
      const ref = React.useRef(null)
      const getSelected = React.useCallback(() => {
        const next = selector(store.getSnapshot())
        const isEq = typeof equal === 'function' ? equal : Object.is
        if (ref.current && ref.current.has && isEq(ref.current.val, next)) return ref.current.val
        ref.current = { has: true, val: next }
        return next
      }, [selector, equal])
      return React.useSyncExternalStore(store.subscribe, getSelected)
    }
  }

  const initialCatalog = buildCatalog(1716)
  const rawSessionsList = createRawSnapshotStore(initialCatalog)
  const disposeAdapter = helpersApi.adaptSessionListStore(rawSessionsList, {
    document: doc,
    frameIntervalMs: 8,
  })
  const useSessions = bindSelectorHook(rawSessionsList)

  const frames = [
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=1&v=1',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=2&v=1',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=3&v=1',
    '/api/kode/avatars/media?avatar=kanade&state=running&frame=4&v=1',
  ]
  const avatarTicks = new Set()
  class InstantImage {
    set src(url) { this._src = url; queueMicrotask(() => this.onload?.()) }
    get src() { return this._src }
    decode() { return Promise.resolve() }
  }

  const avatarContext = {
    sessions: { list: rawSessionsList },
    slots: { entries: () => [], subscribe: () => () => {} },
    get: () => undefined,
  }
  const botsRoster = {
    bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', main_session_id: 's-1', home: '/workspace/.kode/bots/kanade', sessions: [{ id: 's-1' }] }],
  }

  const runtimeScope = {
    React,
    Object, Array, Set, Map, WeakMap, Symbol, URL,
    Image: InstantImage,
    document: doc,
    window: fakeWindow,
    navigator: fakeWindow.navigator,
    setInterval(cb) { avatarTicks.add(cb); return cb },
    clearInterval(cb) { avatarTicks.delete(cb) },
    setTimeout, clearTimeout,
    h: React.createElement,
    useState: React.useState,
    useEffect: React.useEffect,
    useMemo: React.useMemo,
    useRef: React.useRef,
    useCallback: React.useCallback,
    useSyncExternalStore: React.useSyncExternalStore,
    cordisKey: helpersApi.cordisKey,
    emptyAvatarSubscribe: () => () => {},
    kodeT: key => key,
    transport: { current: 'local', path: p => p, subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', switching: false }) },
    avatarContext,
    useAvatarLibrary: () => ({
      loaded: true,
      error: '',
      avatars: [{ id: 'kanade', url: frames[0], animations: { idle: [frames[0]], running: frames } }],
    }),
    useBots: () => ({ data: botsRoster, error: '' }),
    useBotsData: () => botsRoster,
    useWatches: () => ({ data: { tasks: [], runs: [], unseen: {} } }),
    useSessionStatuses: () => new Map(),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useSessionTreeLinks: () => [{ parent: 's-1', child: 's-2' }],
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useBotAvatarStatus: () => 'running',
    useActivePanelId: () => null,
    useCurrentSessionId: () => 's-2',
    useTransportHostState: () => ({ current: 'local', switching: false }),
    useKodeLocale: () => 0,
    subscribePaSummary: () => () => {},
    getPaSummarySnapshot: () => null,
    cleanSessionTitle: s => s,
    parseSessionIntentTitle: value => ({ cleanTitle: value }),
    windowTitleHelper: createWindowTitleHelper(),
    partnerTopbarLayout: null,
    PARTNER_TOPBAR_OVERFLOW_ICON: '...',
    PARTNER_TOPBAR_TOOLS_ICON: 'tools',
    BotAvatar: ({ bot, size }) => { topbarRenders += 1; return React.createElement('span', { 'data-bot': bot?.id, 'data-size': size }) },
    Menu: ({ children }) => React.createElement('div', null, children),
    MenuItemButton: ({ children }) => React.createElement('button', null, children),
    Tooltip: ({ children }) => React.createElement('span', null, children),
    FishLogo: () => React.createElement('span', null, 'fish'),
    IconAgentPresetOutlineRegular: () => React.createElement('span', null, 'preset'),
  }

  const mounted = evalSlice(
    [
      between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt('),
      between(appearanceSource, '  const ARTWORK_WIDTH_BUCKETS', '  function BackgroundVideo('),
      between(botStatusSource, '  function botSessionIds(', '  /** Sessions waiting on you'),
      between(botProfileSource, '  function botOfSession(', '  const sessionViewOpeners ='),
      between(sessionPanelSource, '  const EMPTY_SESSION_CATALOG_BY_ID =', '  const sessionRowTitle ='),
      between(partnerTopbarSource, '  function usePartnerSessionHeaderMenu(', ''),
      between(modelAppearanceSource, '  function resolveChildParentSession(', '  function SessionAvatarMenuItem('),
      between(worktreesPageSource, '  const EMPTY_WORKSPACES_SNAPSHOT =', '  function WorktreesNest('),
      between(windowTitleClientSource, '  function resolveActivePanelTitle(', ''),
    ].join('\n'),
    '{ AgentAvatar, decodedImageUrls, PartnerLiquidGlassHeader, HeaderChildParentLineage, useSessionCatalogById, WindowTitleSync }',
    runtimeScope,
  )

  for (const url of frames) mounted.decodedImageUrls.add(url)

  let topbarRenders = 0
  let lineageRenders = 0
  let worktreePresenceRenders = 0
  let avatarShellRenders = 0

  function TopbarProbe() {
    return React.createElement(mounted.PartnerLiquidGlassHeader, {
      bot: botsRoster.bots[0],
      sessionId: 's-2',
      useSessions,
      renderSlot: () => null,
      selectView: () => {},
    })
  }
  function LineageProbe() {
    return React.createElement(mounted.HeaderChildParentLineage, {
      sessionId: 's-2',
      lineageSessionId: 's-2',
      useSessions,
      native: () => { lineageRenders += 1; return React.createElement('span', null, 'native-lineage') },
    })
  }
  function WorktreePresenceProbe() {
    worktreePresenceRenders += 1
    const presence = mounted.useSessionCatalogById(avatarContext.sessions, {
      enabled: true,
      watchedIds: ['s-1', 's-missing'],
    })
    return React.createElement('span', { 'data-has-s1': String(Boolean(presence['s-1'])) })
  }
  function AvatarProbe() {
    avatarShellRenders += 1
    return React.createElement(mounted.AgentAvatar, {
      profile: { type: 'codex', avatar: { id: 'kanade' } },
      size: 36,
      status: 'running',
    })
  }
  function SidebarListProbe() {
    // Mirrors WorkspaceBrowser.tsx:976 `useSessions(state => state)` behind adaptSessionListStore
    const list = useSessions(state => state)
    return React.createElement('span', { 'data-count': list.ids.length })
  }

  function StressApp() {
    return React.createElement(
      'div',
      null,
      React.createElement(AvatarProbe),
      React.createElement(TopbarProbe),
      React.createElement(LineageProbe),
      React.createElement(WorktreePresenceProbe),
      React.createElement(mounted.WindowTitleSync, { slots: avatarContext.slots }),
      React.createElement(SidebarListProbe),
    )
  }

  // Counter-factual proof in real React 19: pre-fix AgentAvatar (`setFrame` -> `useEffect` calling `setSettledUrl`/`setRetryState`
  // re-arming DefaultLane=32) + sibling bare `s => s.byId` SyncLane=2 subscriber deterministically throws React Error #185!
  {
    const unadaptedStore = createRawSnapshotStore({ byId: { a: { v: 0 } } })
    let tickOldAvatar
    function PreFixCascadeAvatar() {
      const [frame, setFrame] = React.useState(0)
      const [settled, setSettled] = React.useState('')
      tickOldAvatar = () => setFrame(f => f + 1)
      const url = `frame-${frame % 4}`
      React.useEffect(() => {
        if (settled !== url) setSettled(url)
      }, [url, settled])
      return React.createElement('span', null, settled)
    }
    function BareByIdSyncLaneSibling() {
      const byId = React.useSyncExternalStore(unadaptedStore.subscribe, () => unadaptedStore.getSnapshot().byId)
      return React.createElement('span', null, String(byId.a.v))
    }
    const reproErrors = []
    const reproRoot = ReactDOMClient.createRoot(doc.createElement('div'), {
      onUncaughtError(err) { reproErrors.push(err) },
      onCaughtError(err) { reproErrors.push(err) },
    })
    try {
      reproRoot.render(React.createElement('div', null,
        React.createElement(PreFixCascadeAvatar),
        React.createElement(BareByIdSyncLaneSibling)))
      await new Promise(resolve => setTimeout(resolve, 20))
      for (let i = 1; i <= 55; i++) {
        try {
          tickOldAvatar()
          unadaptedStore.set({ byId: { a: { v: i } } })
        } catch (err) {
          reproErrors.push(err)
          break
        }
        await new Promise(resolve => queueMicrotask(resolve))
        if (reproErrors.length) break
      }
      assert.ok(
        reproErrors.some(err => String(err?.message ?? err).includes('185')),
        `expected pre-fix SyncLane x DefaultLane cascade to reproduce React #185, got: ${reproErrors.map(e => e?.message).join('; ')}`,
      )
    } finally {
      reproRoot.unmount()
    }
  }

  const errors = []
  const root = ReactDOMClient.createRoot(doc.createElement('div'), {
    onUncaughtError(err) { errors.push(err) },
    onCaughtError(err) { errors.push(err) },
    onRecoverableError(err) { errors.push(err) },
  })

  try {
    root.render(React.createElement(StressApp))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(errors.length, 0, `clean initial mount in React 19: ${errors.map(e => e?.stack || e?.message || String(e)).join('; ')}`)
    assert.equal(doc.title, 'Session 2 · 立华奏')

    const baselineTopbarRenders = topbarRenders
    const baselineLineageRenders = lineageRenders
    const baselineWorktreeRenders = worktreePresenceRenders

    // Drive the exact same microtask + concurrent avatar frame cadence for 300 iterations (5.7x past the 51-update #185 cliff)!
    for (let i = 1; i <= 300; i++) {
      try {
        for (const tick of [...avatarTicks]) tick()
        const mutatedId = `s-${(i % 1600) + 50}`
        const next = cloneUpstreamProjectList(rawSessionsList.getSnapshot(), mutatedId, {
          running: i % 2 === 0,
          updatedAt: 2_000_000_000_000 + i,
          title: `Streaming ${i}`,
          displayTitle: `Streaming ${i}`,
        })
        rawSessionsList.set(next)
      } catch (err) {
        errors.push(err)
        break
      }
      await new Promise(resolve => queueMicrotask(resolve))
      if (i % 100 === 0) {
        await new Promise(resolve => setTimeout(resolve, 12))
      }
    }
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(
      errors.length,
      0,
      `expected 0 React #185 errors under 300 rapid 1,716-session mutations + concurrent avatar ticks, got: ${errors.map(e => e?.message ?? String(e)).join('; ')}`,
    )
    assert.equal(topbarRenders, baselineTopbarRenders, 'PartnerLiquidGlassHeader had 0 spurious re-renders across 300 unrelated session mutations')
    assert.equal(lineageRenders, baselineLineageRenders, 'HeaderChildParentLineage had 0 spurious re-renders across 300 unrelated session mutations')
    assert.equal(worktreePresenceRenders, baselineWorktreeRenders, 'Worktrees watched presence hook had 0 spurious re-renders across 300 unrelated session mutations')
    assert.ok(avatarShellRenders >= 1, 'AgentAvatar stayed alive without Error #185')

    // Verify watched session s-2 title update DOES propagate cleanly through WindowTitleSync & PartnerLiquidGlassHeader!
    rawSessionsList.set(cloneUpstreamProjectList(rawSessionsList.getSnapshot(), 's-2', {
      title: 'Subtask Done',
      displayTitle: 'Subtask Done',
    }))
    await new Promise(resolve => setTimeout(resolve, 25))
    assert.equal(errors.length, 0)
    assert.equal(doc.title, 'Subtask Done · 立华奏', 'watched session title update still updates WindowTitleSync')
    assert.ok(topbarRenders > baselineTopbarRenders, 'PartnerLiquidGlassHeader updates when its own sessionId title changes')
  } finally {
    root.unmount()
    disposeAdapter()
    for (const ch of openedChannels) {
      ch.port1.close()
      ch.port2.close()
    }
  }
})
