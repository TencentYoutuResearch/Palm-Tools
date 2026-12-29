/** Scheme A: promote Partners to a top-level peer section above Workspaces + optional Workspace hide/restore. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const findAll = (node, predicate, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}
const textOf = node => {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function loadClientHarness({ storage = new Map(), bots = [], botsRoot = null, sessionsById = {}, workspaces = [] } = {}) {
  const registered = new Map()
  const panelSelections = []
  const openedSessions = []
  const listeners = new Map()
  const nativeWorkspaceComponent = props => h('native-workspace-browser', props)
  const nativeWorkspaceEntry = { options: { name: 'sidebar.workspaces' }, component: nativeWorkspaceComponent, store: {} }

  const slots = {
    inject(name, register) { return register() },
    register(options, component) {
      const list = registered.get(options.name) ?? []
      const entry = { options, component }
      list.push(entry)
      registered.set(options.name, list)
      return () => {
        const current = registered.get(options.name) ?? []
        const idx = current.indexOf(entry)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
    entries(name) {
      if (name === 'sidebar.workspaces') return [nativeWorkspaceEntry, ...(registered.get(name) ?? [])]
      return registered.get(name) ?? []
    },
    subscribe(name, fn) {
      const set = listeners.get(name) ?? new Set()
      set.add(fn)
      listeners.set(name, set)
      return () => set.delete(fn)
    },
  }

  let effects = []
  let activeStateMap = new Map()
  let stateCursor = 0
  let refMap = new Map()
  let refCursor = 0
  let renderKey = 'default'
  const beginRender = (key = 'default') => {
    renderKey = key
    stateCursor = 0
    refCursor = 0
    effects = []
  }

  const React = {
    Fragment: 'fragment',
    createElement: h,
    useState(initial) {
      const slot = `${renderKey}:s:${stateCursor++}`
      if (!activeStateMap.has(slot)) activeStateMap.set(slot, typeof initial === 'function' ? initial() : initial)
      return [activeStateMap.get(slot), value => {
        const next = typeof value === 'function' ? value(activeStateMap.get(slot)) : value
        activeStateMap.set(slot, next)
      }]
    },
    useEffect(fn) { effects.push(fn) },
    useMemo(fn) { return fn() },
    useRef(initial) {
      const slot = `${renderKey}:r:${refCursor++}`
      if (!refMap.has(slot)) refMap.set(slot, { current: initial })
      return refMap.get(slot)
    },
    useCallback(fn) { return fn },
    useSyncExternalStore(_sub, get) { return get() },
  }

  const primitives = new Proxy({}, { get: (_, prop) => String(prop) })
  const sessionListListeners = new Set()
  const sessionStatusListeners = new Set()
  let currentSessionsById = { ...sessionsById }
  let currentStatuses = new Map()

  const services = {
    slots,
    locale: { bind: () => kodeT, register() {}, subscribe: () => () => {}, getSnapshot: () => ({ language: 'zh' }), t: kodeT },
    sessions: {
      list: {
        subscribe: fn => { sessionListListeners.add(fn); return () => sessionListListeners.delete(fn) },
        getSnapshot: () => ({ ids: Object.keys(currentSessionsById), byId: currentSessionsById, projectionsBySession: {}, phase: 'ready' }),
      },
    },
    remote: { agentPresets: {} },
    kodeNotifications: {},
    uiSession: {
      sessionStatus: {
        subscribe: fn => { sessionStatusListeners.add(fn); return () => sessionStatusListeners.delete(fn) },
        getSnapshot: () => currentStatuses,
      },
    },
    workspaces: {
      list: {
        subscribe: () => () => {},
        getSnapshot: () => ({ items: workspaces, archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
      },
    },
    uiWorkspace: { openSession: async id => { openedSessions.push(id) } },
    layout: { selectPanel: id => panelSelections.push(id), panelInfo: { subscribe: () => () => {}, getSnapshot: () => ({ activePanelId: null }) } },
  }

  let mod
  const ctx = {
    ...services,
    get: name => services[name],
    provide(name, value) { services[name] = value },
    effect(fn) { return fn() },
    inject(deps, fn) {
      const scope = { ...ctx }
      for (const dep of deps) scope[dep] = services[dep]
      fn(scope)
    },
  }

  let observerCallback = null
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; observerCallback = cb }
    observe() {}
    disconnect() { if (observerCallback === this.cb) observerCallback = null }
  }
  const sandbox = {
    window: {
      __ModuleLoader__: { load(entry) { mod = entry } },
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      location: { hash: '', pathname: '/', search: '' },
      history: { replaceState() {} },
    },
    document: {
      hidden: false,
      head: { append() {} },
      body: { append() {} },
      documentElement: { classList: { toggle() {}, remove() {} } },
      createElement: tag => ({ tagName: tag, className: '', parentNode: null, setAttribute() {}, remove() { this.parentNode = null }, style: {} }),
      addEventListener() {},
      removeEventListener() {},
    },
    MutationObserver: FakeMutationObserver,
    localStorage: {
      getItem: key => storage.has(key) ? storage.get(key) : null,
      setItem: (key, value) => storage.set(key, String(value)),
    },
    fetch: async url => ({
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => String(url).includes('/api/kode/bots')
        ? { bots, ...(botsRoot ? { root: botsRoot } : {}) }
        : { current: 'local', hosts: [{ id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] }] },
    }),
    AbortController,
    setInterval: () => 0,
    clearInterval() {},
    setTimeout,
    clearTimeout,
    requestAnimationFrame: fn => { fn(); return 1 },
    cancelAnimationFrame() {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    EventTarget,
    console,
  }
  const client = source.replace('  function hidePaWorkspace(', '  globalThis.hidePaWorkspace = hidePaWorkspace;\n  function hidePaWorkspace(')
  vm.runInNewContext(client, sandbox)
  const plugin = mod.factory(id => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: (child, target, key) => ({ type: '__portal__', child, target, key, props: {}, children: [child] }) }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${id}`)
  })
  plugin.apply(ctx)

  return {
    ctx,
    services,
    registered,
    nativeWorkspaceEntry,
    hidePaWorkspace: sandbox.hidePaWorkspace,
    panelSelections,
    openedSessions,
    beginRender,
    triggerMutation: (records = [{ target: { nodeType: 1, closest: () => null } }]) => observerCallback?.(records),
    flushEffects: () => { const pending = [...effects]; effects = []; for (const fn of pending) fn?.() },
    publishSessions: (nextById, nextStatuses) => {
      if (nextById) currentSessionsById = nextById
      if (nextStatuses) currentStatuses = nextStatuses
      for (const fn of sessionListListeners) fn()
      for (const fn of sessionStatusListeners) fn()
    },
  }
}

test('Scheme A: kode-bots and kode-worktrees move from sidebar.panellist into peer sidebar sections while main pages stay registered', () => {
  const harness = loadClientHarness()
  const panellistIds = harness.ctx.slots.entries('sidebar.panellist').map(e => e.options.id)
  const trailingIds = harness.ctx.slots.entries('sidebar.panellist.trailing').map(e => e.options.id)
  assert.equal(panellistIds.includes('kode-bots'), false, 'Partners must not live in sidebar.panellist')
  assert.equal(trailingIds.includes('kode-bots'), false, 'Partners must not live in sidebar.panellist.trailing')
  assert.equal(panellistIds.includes('kode-worktrees'), false, 'Worktree must not live in sidebar.panellist')
  assert.equal(trailingIds.includes('kode-worktrees'), false, 'Worktree must not live in sidebar.panellist.trailing')
  assert.equal(panellistIds.includes('kode-memory'), true, 'Shared memory stays in panellist')
  const mainBots = harness.ctx.slots.entries('main').find(e => e.options.key === 'kode-bots')
  const mainWorktrees = harness.ctx.slots.entries('main').find(e => e.options.key === 'kode-worktrees')
  assert.ok(mainBots, 'All Partners management page remains registered in main slot')
  assert.ok(mainWorktrees, 'All Worktrees management page remains registered in main slot')
})

test('Scheme A: FederatedWorkspaceBrowser renders BotsSidebarSection above Workspaces, collapses Workspaces in place via left toggle, auto-expands on search, and syncs with KodeSettings', () => {
  const storage = new Map()
  const bots = [
    { id: 'b1', name: '小奏', main_session_id: 's-bot-1', last_active_at: 200, notification_unread: 1 },
    { id: 'b2', name: '芙莉莲', main_session_id: 's-bot-2', last_active_at: 100 },
  ]
  const harness = loadClientHarness({ storage, bots })
  const bindCalls = []
  const scrollerApi = { bindScrollerRef: el => bindCalls.push(el) }
  const useSectionScroller = () => scrollerApi
  const baseBrowserProps = {
    wide: true,
    useSessions: sel => sel({ ids: ['s-ws-1'], byId: { 's-ws-1': { id: 's-ws-1', title: 'Workspace task' } }, projectionsBySession: {}, phase: 'ready' }),
    useWorkspaces: sel => sel({ items: [{ workspaceId: 'w1', title: 'kode', path: '/tmp/kode', sessionIds: ['s-ws-1'] }], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    useSectionScroller,
    actions: {},
    open() {},
    startSession() {},
    renderSlot: () => null,
    requestSessionRename() {},
    renameWorkspace() {},
    deleteWorkspace() {},
    insertWorkspaceBefore() {},
    unarchiveSession() {},
  }

  const renderBrowser = (override = {}) => {
    harness.beginRender('browser')
    const wrapperTree = harness.nativeWorkspaceEntry.component({ ...baseBrowserProps, ...override })
    return wrapperTree.type(wrapperTree.props)
  }

  // 1. Default state: Partners & Worktrees peer sections render alongside Workspaces in default order
  const initial = renderBrowser()
  assert.equal(initial.props.className, 'kode-unified-workspaces')
  assert.equal(initial.props['data-workspaces-hidden'], undefined)
  assert.equal(initial.props.style['--kode-bots-section-order'], '0')
  assert.equal(initial.props.style['--kode-worktrees-section-order'], '1')
  assert.equal(initial.props.style['--kode-ws-section-order'], '2')
  const botsIndex = initial.children.findIndex(c => c?.type?.name === 'BotsSidebarSection')
  const wtIndex = initial.children.findIndex(c => c?.type?.name === 'WorktreesSidebarSection')
  const wsIndex = initial.children.findIndex(c => c?.type?.name === 'nativeWorkspaceComponent')
  const collapseCtrlIndex = initial.children.findIndex(c => c?.type?.name === 'WorkspaceHeaderCollapseControl')
  assert.ok(botsIndex >= 0, 'BotsSidebarSection is rendered inside FederatedWorkspaceBrowser')
  assert.ok(wtIndex > botsIndex, 'WorktreesSidebarSection renders beside BotsSidebarSection')
  assert.ok(wsIndex > wtIndex, 'Peer sections render ABOVE Workspaces')
  assert.ok(collapseCtrlIndex >= 0, 'WorkspaceHeaderCollapseControl is mounted')
  assert.equal(initial.children.some(c => c?.type?.name === 'WorkspaceHeaderHideControl'), false, 'old hide control is removed')
  assert.equal(findAll(initial, n => n.props?.className === 'kode-ws-hidden-bar').length, 0, 'old restore bar is removed')
  assert.equal(initial.children[wsIndex].props.useSectionScroller, useSectionScroller, 'native owns scroll handoff while expanded')

  // Verify BotsSidebarSection renders collapse chevron right beside label and 3 hover-reveal action buttons
  const botsSectionNode = initial.children[botsIndex]
  harness.beginRender('bots-section')
  const botsSectionTree = botsSectionNode.type(botsSectionNode.props)
  const botsHeader = findAll(botsSectionTree, n => n.props?.className === 'kode-bots-section-header')[0]
  const botsLabel = findAll(botsHeader, n => n.props?.className === 'kode-bots-section-label')[0]
  const botsCollapseBtn = findAll(botsHeader, n => n.props?.className?.includes?.('kode-bots-collapse-btn'))[0]
  assert.ok(botsLabel, 'Partners header renders plain aligned label')
  assert.equal(textOf(botsLabel), '伙伴')
  assert.equal(botsHeader.children[1], botsCollapseBtn, 'Partners collapse button sits right beside title label')
  assert.equal(botsCollapseBtn.props['aria-label'], '折叠伙伴')
  assert.equal(botsCollapseBtn.props['aria-expanded'], true)
  assert.equal(findAll(botsSectionTree, n => n.props?.className === 'kode-bots-section-toggle').length, 0)
  const actions = findAll(botsSectionTree, n => n.props?.className === 'kode-bots-header-actions')[0]
  assert.equal(actions.children.length, 3)
  assert.equal(actions.children[1].props['aria-label'], '全部伙伴')
  assert.equal(actions.children[2].props['aria-label'], '新建伙伴')
  actions.children[1].props.onClick({ stopPropagation() {} })
  assert.deepEqual(harness.panelSelections, ['kode-bots'], '全部伙伴 button opens kode-bots management page')

  // 2. Build a fake workspace header DOM with sectionLabel + collapse slot + whole-header click toggle
  const headerListeners = new Map()
  let searchExpanded = false
  const fakeHeaderActions = { id: 'headerActions' }
  const fakeCollapseSlot = { className: '', isConnected: true, remove() { this.isConnected = false } }
  const fakeSectionLabel = { after(slot) { fakeSectionLabel.nextSibling = slot } }
  const fakeHeader = {
    ownerDocument: { createElement: () => fakeCollapseSlot },
    addEventListener(type, fn, capture) { headerListeners.set(`${type}:${capture ? 'cap' : 'bub'}`, fn) },
    removeEventListener(type, fn, capture) { const k = `${type}:${capture ? 'cap' : 'bub'}`; if (headerListeners.get(k) === fn) headerListeners.delete(k) },
    querySelector(sel) {
      if (sel.includes('searchLabelHidden') || sel.includes('sectionLabelHidden') || sel.includes('searchExpanded')) return searchExpanded ? { id: 'searchExpanded' } : null
      if (sel.includes('kode-ws-collapse-slot')) return fakeSectionLabel.nextSibling === fakeCollapseSlot ? fakeCollapseSlot : null
      if (sel.includes('sectionLabel')) return fakeSectionLabel
      if (sel.includes('headerActions')) return fakeHeaderActions
      return null
    },
  }
  const fakeRoot = { current: { querySelector: sel => sel.includes('data-sidebar-workspace-header') ? fakeHeader : null } }
  const renderCollapseControl = browserTree => {
    const node = browserTree.children.find(c => c?.type?.name === 'WorkspaceHeaderCollapseControl')
    harness.beginRender('ws-collapse-ctrl')
    return node.type({ ...node.props, root: fakeRoot })
  }

  renderCollapseControl(initial)
  harness.flushEffects()
  const expandedPortal = renderCollapseControl(initial)
  assert.equal(expandedPortal.target, fakeCollapseSlot, 'collapse button portals directly after workspace sectionLabel')
  assert.equal(fakeSectionLabel.nextSibling, fakeCollapseSlot)
  const toggleBtn = findAll(expandedPortal, n => n.props?.className === 'kode-ws-collapse-btn')[0]
  assert.ok(toggleBtn, 'title-adjacent collapse button is rendered')
  assert.equal(toggleBtn.props['aria-expanded'], true)
  assert.equal(toggleBtn.props['aria-label'], '折叠工作区')
  const chevron = findAll(toggleBtn, n => n.props?.className === 'kode-ws-section-chevron')[0]
  assert.ok(chevron, 'chevron wrapper is rendered')
  assert.equal(chevron.children[0].props.size, 15, 'chevron uses 15px IconChevronDownOutlineRegular matching header action buttons')

  // Clicking non-action area on workspace header toggles collapse; clicking headerActions does not
  headerListeners.get('click:bub')?.({ target: { nodeType: 1, closest: () => null } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1', 'clicking workspace header toggles collapse')
  headerListeners.get('click:bub')?.({ target: { nodeType: 1, closest: sel => sel.includes('headerActions') ? fakeHeaderActions : null } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1', 'clicking right headerActions icon does not toggle collapse')
  headerListeners.get('click:bub')?.({ target: { nodeType: 1, closest: () => null } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '0')

  // Click toggle -> persists collapsed state, keeps native mounted in place, hands scroll to BotsSidebarSection
  toggleBtn.props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1')
  const collapsedTree = renderBrowser()
  assert.equal(collapsedTree.props['data-workspaces-hidden'], 'true')
  const collapsedNative = collapsedTree.children.find(c => c?.type?.name === 'nativeWorkspaceComponent')
  assert.ok(collapsedNative, 'native WorkspaceBrowser stays mounted in place while collapsed')
  assert.notEqual(collapsedNative.props.useSectionScroller, useSectionScroller, 'native yields scroll handoff while collapsed')
  const collapsedBotsSection = collapsedTree.children.find(c => c?.type?.name === 'BotsSidebarSection')
  assert.equal(collapsedBotsSection.props.workspacesHidden, true)
  assert.equal(collapsedBotsSection.props.bindScrollerRef, scrollerApi.bindScrollerRef, 'Partners section takes scroll handoff when workspaces are collapsed')
  assert.equal(findAll(collapsedTree, n => n.props?.className === 'kode-ws-hidden-bar').length, 0)

  const collapsedPortal = renderCollapseControl(collapsedTree)
  const collapsedToggle = findAll(collapsedPortal, n => n.props?.className === 'kode-ws-collapse-btn')[0]
  assert.equal(collapsedToggle.props['aria-expanded'], false)
  assert.equal(collapsedToggle.props['aria-label'], '展开工作区')

  // Clicking search button in collapsed state auto-expands workspaces
  headerListeners.get('click:cap')?.({ target: { nodeType: 1, closest: sel => sel.includes('searchSlot') ? {} : null } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '0', 'clicking search auto-expands collapsed workspaces')

  // Programmatic / shortcut search expansion (searchExpanded class mutation) in collapsed state auto-expands workspaces
  collapsedToggle.props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1')
  renderCollapseControl(renderBrowser())
  searchExpanded = true
  harness.triggerMutation()
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '0', 'activating search via shortcut auto-expands collapsed workspaces')
  searchExpanded = false
  harness.triggerMutation()

  // 3. Narrow rail (!wide) does NOT inject wide collapse button and keeps native WorkspaceBrowser mounted
  collapsedToggle.props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1')
  const railTree = renderBrowser({ wide: false })
  assert.equal(railTree.props['data-sidebar-rail'], 'true')
  assert.ok(railTree.children.find(c => c?.type?.name === 'nativeWorkspaceComponent'), 'native WorkspaceBrowser stays mounted in narrow rail')
  assert.equal(railTree.children.find(c => c?.type?.name === 'BotsSidebarSection').props.workspacesHidden, false, 'narrow rail keeps divider before native workspace icons')
  assert.equal(renderCollapseControl(railTree), null, 'narrow rail does not inject wide collapse button')

  // 4. Personalization settings section reflects collapsed state with updated copy and toggles it in real time
  const PersonalizationSection = harness.ctx.slots.entries('settings.section').find(e => e.options.id === 'kode-personalization').component
  const renderPersonalizationSwitch = () => {
    harness.beginRender('settings')
    const pTree = PersonalizationSection({ sessions: harness.services.sessions, slots: harness.ctx.slots })
    const layoutBody = findAll(pTree, n => n.type?.name === 'SidebarLayoutSettingsBody')[0]
    assert.ok(layoutBody, 'SidebarLayoutSettingsBody renders inside personalization section')
    const bodyTree = layoutBody.type(layoutBody.props)
    const bodyText = textOf(bodyTree)
    assert.match(bodyText, /在侧边栏展开工作区/)
    assert.doesNotMatch(bodyText, /伙伴列表下方/, 'settings note no longer mentions removed restore bar')
    return findAll(bodyTree, n => n.props?.role === 'switch')[0]
  }
  const switchWhileCollapsed = renderPersonalizationSwitch()
  assert.equal(switchWhileCollapsed.props.checked, false, 'settings switch reflects collapsed workspaces')
  switchWhileCollapsed.props.onChange({ target: { checked: true } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '0')

  const expandedAgain = renderBrowser()
  assert.equal(expandedAgain.props['data-workspaces-hidden'], undefined)
  assert.equal(expandedAgain.children.find(c => c?.type?.name === 'nativeWorkspaceComponent').props.useSectionScroller, useSectionScroller)

  // 5. Collapse via settings switch and expand back via right workspace collapse button
  renderPersonalizationSwitch().props.onChange({ target: { checked: false } })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '1')
  const collapsedAgain = renderBrowser()
  const portalAgain = renderCollapseControl(collapsedAgain)
  findAll(portalAgain, n => n.props?.className === 'kode-ws-collapse-btn')[0].props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.sidebarWorkspacesHidden'), '0')
  assert.equal(renderBrowser().props['data-workspaces-hidden'], undefined)

  // 6. Underlying globalActivity still updates while workspaces are collapsed
  renderPersonalizationSwitch().props.onChange({ target: { checked: false } })
  harness.publishSessions(
    { live: { id: 'live', running: true } },
    new Map([['live', { running: true }]]),
  )
  assert.equal(harness.services.kodeActivity.getSnapshot().state, 'ongoing', 'global activity stays live even when sidebar workspaces are collapsed')
})

test('Sidebar headers align right hover-reveal collapse controls, zero-gap partner list spacing, and in-place collapse geometry', () => {
  // Removed legacy hide button, bottom restore bar, and left-side section toggle styles
  assert.doesNotMatch(source, /\.kode-ws-hide-btn\b|\.kode-ws-hidden-bar\b|\.kode-ws-restore-btn\b|\.kode-ws-toggle-slot\b|\.kode-ws-section-toggle\b|\.kode-bots-section-toggle\b/)
  // In-place collapse shrinks WorkspaceBrowser root to 30px header and hides list area
  assert.match(source, /\.kode-unified-workspaces\[data-workspaces-hidden="true"\]:not\(\[data-sidebar-rail\]\)>:has\(>\[data-sidebar-workspace-header\]\)\{flex:none;height:auto;min-height:0\}/)
  assert.match(source, /\.kode-unified-workspaces\[data-workspaces-hidden="true"\]:not\(\[data-sidebar-rail\]\) \[data-sidebar-list-area\]\{display:none\}/)
  assert.match(source, /\.kode-bots-section\.is-solo\.is-collapsed\{flex:none;margin-bottom:2px\}/)
  // Partners section removes inherited 10px BotsPage gap and sits flush beneath its aligned 12px/30px header
  assert.match(source, /\.kode-bots-page \.kode-bots-section\{display:flex;flex-direction:column;gap:10px;min-width:0\}/)
  assert.match(source, /\.kode-bots-section\{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px\}/)
  assert.match(source, /\.kode-bots-list\{display:flex;flex-direction:column;gap:4px;padding:0 2px 6px 4px\}/)
  assert.match(source, /\.kode-bots-section-label\{position:relative;left:-1px;flex:none;white-space:nowrap;font-size:12px;font-weight:500;line-height:16px;/)
  // Title-adjacent collapse slot and chevron transitions for Bots, Worktree, and Workspaces (hidden at rest, revealed on hover/focus-within)
  assert.match(source, /\.kode-ws-collapse-slot\{flex:none;display:inline-flex;align-items:center;margin-left:2px;margin-right:auto;pointer-events:none\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]:has\(\[class\*="searchExpanded"\],\[class\*="sectionLabelHidden"\]\) \.kode-ws-collapse-slot\{display:none\}/)
  assert.match(source, /\.kode-ws-collapse-btn\{[^}]*width:28px;height:28px;[^}]*opacity:0;pointer-events:none;transition:opacity 120ms ease,background 120ms ease,color 120ms ease\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]:is\(:hover,:focus-within\) \.kode-ws-collapse-btn,\.kode-ws-collapse-btn:focus-visible\{opacity:1;pointer-events:auto\}/)
  assert.match(source, /\.kode-bots-collapse-btn,\.kode-worktrees-collapse-btn\{[^}]*width:0;min-width:0;margin-left:-4px;overflow:hidden;opacity:0;pointer-events:none;transition:width 120ms ease,margin-left 120ms ease,opacity 120ms ease,background 120ms ease,color 120ms ease\}/)
  assert.match(source, /\.kode-bots-section-header:hover \.kode-bots-collapse-btn,\.kode-bots-section-header:focus-within \.kode-bots-collapse-btn,\.kode-bots-collapse-btn:focus-visible,\.kode-worktrees-section-header:hover \.kode-worktrees-collapse-btn,\.kode-worktrees-section-header:focus-within \.kode-worktrees-collapse-btn,\.kode-worktrees-collapse-btn:focus-visible\{width:28px;margin-left:0;opacity:1;pointer-events:auto\}/)
  assert.match(source, /@media\(prefers-reduced-motion:reduce\)\{[^}]*\.kode-bots-collapse-btn,\.kode-worktrees-collapse-btn,[^}]*\.kode-ws-collapse-slot,\.kode-ws-collapse-btn,[^}]*transition:none\}/)
  assert.match(source, /\.kode-ws-collapse-btn\[aria-expanded=false\] \.kode-ws-section-chevron,\.kode-bots-collapse-btn\[aria-expanded=false\] \.kode-bots-section-chevron,\.kode-worktrees-collapse-btn\[aria-expanded=false\] \.kode-worktrees-section-chevron\{transform:rotate\(-90deg\)\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\] \[class\*="searchSlot"\]:not\(\[class\*="searchSlotExpanded"\]\)\{opacity:0;pointer-events:none;transition:[^}]*opacity 120ms ease\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\] \[class\*="headerActions"\]:not\(\[class\*="headerActionsHidden"\]\)\{opacity:0;pointer-events:none;transition:[^}]*opacity 120ms ease/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]:is\(:hover,:focus-within,:has\(\[class\*="searchExpanded"\]\),:has\(\[class\*="searchSlot"\] :is\(\[aria-expanded="true"\],\[data-state="open"\]\)\),:has\(\[class\*="headerActions"\] :is\(\[aria-expanded="true"\],\[data-state="open"\]\):not\(\.kode-ws-collapse-btn\)\)\) :is\(\[class\*="searchSlot"\],\[class\*="headerActions"\]:not\(\[class\*="headerActionsHidden"\]\)\)/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\)>\.kode-worktrees-section\{order:var\(--kode-worktrees-section-order,1\)\}/)
  assert.match(source, /\[data-kode-section-dragging="true"\]/)
  assert.match(source, /\[data-kode-drop-edge="before"\]::before/)
})

test('Scheme A: narrow rail (!wide) renders compact partner avatars both when workspaces are shown and hidden', () => {
  const storage = new Map()
  const opened = []
  const botsPages = []
  const scope = {
    kodeT,
    h,
    IconChevronDownOutlineRegular: 'chevron',
    IconPlusOutlineRegular: 'plus',
    BotsNest: 'roster',
    BotAvatar: 'avatar',
    companionIcon: () => 'heart',
    pendingBadges: { approval: { label: '待确认', title: '等待你确认操作' } },
    PendingBadge: 'pending',
    openBotsPage: () => botsPages.push(true),
    openBotStart: () => {},
    botsCall: async () => ({ bots: [] }),
    publishBots: () => {},
    useSyncExternalStore: (_, read) => read(),
    useBots: () => ({ data: { bots: currentBots } }),
    useWatches: () => ({ data: { runs: [] } }),
    emptyAvatarStatuses: new Map(),
    avatarContext: {
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { m1: { retainedBy: { mainView: 1 } } } }) } },
      get: () => ({ sessionStatus: { subscribe: () => () => {}, getSnapshot: () => new Map() } }),
    },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
  }
  let currentBots = [
    { id: 'b1', name: '小奏', main_session_id: 'm1', last_active_at: 20, notification_unread: 3 },
    { id: 'b2', name: '芙莉莲', main_session_id: 'm2', last_active_at: 10 },
  ]
  vm.runInNewContext([
    statusSource,
    source.slice(source.indexOf('  const BOTS_COLLAPSED_KEY'), source.indexOf('  function botBannerStyle(')),
    source.slice(source.indexOf('  function useCurrentSessionId()'), source.indexOf('  function botChildSessions(')),
    'Object.assign(globalThis, { BotsSidebarSection })',
  ].join('\n'), scope)

  // Narrow rail with workspaces visible -> avatars + 全部伙伴 hub button + hairline divider
  const withWs = scope.BotsSidebarSection({ wide: false, workspacesHidden: false, openSession: id => opened.push(id) })
  assert.equal(withWs.props.className, 'kode-bots-section is-rail-compact')
  const btnsWithWs = findAll(withWs, n => n.props?.className?.includes?.('kode-bots-rail-avatar-btn'))
  assert.equal(btnsWithWs.length, 2)
  assert.equal(btnsWithWs[0].props['aria-label'], '小奏')
  assert.equal(btnsWithWs[0].props.className, 'kode-bots-rail-avatar-btn is-selected')
  assert.equal(textOf(findAll(btnsWithWs[0], n => n.props?.className === 'kode-bot-badge')[0]), '3')
  const hubWithBots = findAll(withWs, n => n.props?.className === 'kode-bots-rail-hub')[0]
  assert.ok(hubWithBots, '全部伙伴 hub button stays accessible in narrow rail when bots exist')
  hubWithBots.props.onClick()
  assert.equal(botsPages.length, 1)
  assert.equal(findAll(withWs, n => n.props?.className === 'kode-bots-rail-divider').length, 1)

  // Narrow rail with workspaces hidden -> avatars + 全部伙伴 hub button, no trailing workspace divider
  const withoutWs = scope.BotsSidebarSection({ wide: false, workspacesHidden: true, openSession: id => opened.push(id) })
  assert.equal(withoutWs.props['data-workspaces-hidden'], 'true')
  const btnsHidden = findAll(withoutWs, n => n.props?.className?.includes?.('kode-bots-rail-avatar-btn'))
  assert.equal(btnsHidden.length, 2)
  assert.equal(findAll(withoutWs, n => n.props?.className === 'kode-bots-rail-hub').length, 1)
  assert.equal(findAll(withoutWs, n => n.props?.className === 'kode-bots-rail-divider').length, 0)
  btnsHidden[1].props.onClick()
  assert.deepEqual(opened, ['m2'])

  // Empty roster in narrow rail falls back to 全部伙伴 hub button
  currentBots = []
  const emptyRail = scope.BotsSidebarSection({ wide: false, workspacesHidden: true, openSession: id => opened.push(id) })
  const hubBtn = findAll(emptyRail, n => n.props?.className === 'kode-bots-rail-hub')[0]
  assert.ok(hubBtn)
  assert.equal(hubBtn.props['aria-label'], '全部伙伴')
  hubBtn.props.onClick()
  assert.equal(botsPages.length, 2)
})

test('Sidebar peer sections support long-press drag reordering, drop-edge preview, click suppression, and localStorage persistence', () => {
  const storage = new Map()
  const timers = []
  const listenersByEl = new WeakMap()
  const makeEl = (key, top, height = 100) => {
    const attrs = new Map(key ? [['data-kode-section-key', key]] : [])
    const el = {
      nodeType: 1,
      parentElement: null,
      children: [],
      attrs,
      hasAttribute: name => attrs.has(name),
      getAttribute: name => attrs.get(name) ?? null,
      setAttribute: (name, val) => attrs.set(name, String(val)),
      removeAttribute: name => attrs.delete(name),
      getBoundingClientRect: () => ({ top, bottom: top + height, height }),
      addEventListener(type, fn, capture) {
        const list = listenersByEl.get(el) ?? []
        list.push({ type, fn, capture: Boolean(capture) })
        listenersByEl.set(el, list)
      },
      removeEventListener(type, fn, capture) {
        const list = listenersByEl.get(el) ?? []
        const idx = list.findIndex(item => item.type === type && item.fn === fn && item.capture === Boolean(capture))
        if (idx >= 0) list.splice(idx, 1)
      },
      dispatch(type, event, capture = false) {
        for (const item of [...(listenersByEl.get(el) ?? [])]) {
          if (item.type === type && item.capture === capture) item.fn(event)
        }
      },
    }
    return el
  }

  const root = makeEl(null, 0, 400)
  const botsSec = makeEl('bots', 0, 100)
  const wtSec = makeEl('worktrees', 100, 100)
  const wsSec = makeEl('workspaces', 200, 120)
  for (const child of [botsSec, wtSec, wsSec]) { child.parentElement = root; root.children.push(child) }
  root.querySelectorAll = sel => sel.includes('data-kode-section-key') ? root.children : []

  const botsHeader = {
    nodeType: 1,
    parentElement: botsSec,
    hasAttribute: attr => attr === 'data-sidebar-bots-header',
    closest: sel => sel.includes('data-kode-section-key') ? botsSec : null,
  }
  const win = makeEl(null, 0, 0)
  root.ownerDocument = { defaultView: win }

  const dragSlice = source.slice(
    source.indexOf('  const SIDEBAR_SECTION_ORDER_KEY ='),
    source.indexOf('  function WorkspaceHeaderCollapseControl('),
  )
  const scope = {
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    useSyncExternalStore: (_, read) => read(),
    setTimeout: (fn, ms) => { const entry = { fn, ms, cleared: false }; timers.push(entry); return entry },
    clearTimeout: entry => { if (entry) entry.cleared = true },
  }
  vm.runInNewContext(`${dragSlice}\nObject.assign(globalThis, { attachSidebarSectionDrag, sidebarSectionOrderStore, setSidebarSectionOrder, shouldSuppressSidebarSectionClick })`, scope)

  assert.deepEqual([...scope.sidebarSectionOrderStore.getSnapshot()], ['bots', 'worktrees', 'workspaces'])
  const detach = scope.attachSidebarSectionDrag({
    root: { current: root },
    getOrder: () => scope.sidebarSectionOrderStore.getSnapshot(),
    onReorder: next => scope.setSidebarSectionOrder(next),
    holdMs: 220,
  })

  // 1. Short move >= 6px before 220ms cancels hold drag
  root.dispatch('pointerdown', {
    button: 0,
    clientX: 40,
    clientY: 12,
    target: { nodeType: 1, closest: sel => sel.includes('data-sidebar-bots-header') ? botsHeader : null },
  })
  assert.equal(timers[0].ms, 220)
  win.dispatch('pointermove', { clientX: 40, clientY: 20 }, true)
  assert.equal(timers[0].cleared, true, 'moving before hold threshold cancels drag')

  // 2. Holding 220ms activates drag, previews drop edge on Workspaces, reorders to [worktrees, workspaces, bots], and suppresses trailing click
  root.dispatch('pointerdown', {
    button: 0,
    clientX: 40,
    clientY: 12,
    target: { nodeType: 1, closest: sel => sel.includes('data-sidebar-bots-header') ? botsHeader : null },
  })
  const holdTimer = timers[1]
  holdTimer.fn()
  assert.equal(root.getAttribute('data-kode-dragging-section'), 'bots')
  assert.equal(botsSec.getAttribute('data-kode-section-dragging'), 'true')

  win.dispatch('pointermove', { clientX: 40, clientY: 295, preventDefault() {} }, true)
  assert.equal(wsSec.getAttribute('data-kode-drop-edge'), 'after')

  win.dispatch('pointerup', { clientX: 40, clientY: 295 }, true)
  assert.equal(root.getAttribute('data-kode-dragging-section'), null)
  assert.equal(wsSec.getAttribute('data-kode-drop-edge'), null)
  assert.deepEqual([...scope.sidebarSectionOrderStore.getSnapshot()], ['worktrees', 'workspaces', 'bots'])
  assert.equal(storage.get('kode.dsh.sidebarSectionOrder'), JSON.stringify(['worktrees', 'workspaces', 'bots']))
  assert.equal(scope.shouldSuppressSidebarSectionClick(botsHeader), true, 'release click right after drag is suppressed')
  detach()
})

test('Feat-BotHome UI: workspace sidebar folds bot.home (and root/id fallback) out of Workspaces while keeping legacy default_cwd project folders', () => {
  const bots = [
    { id: 'b-home', name: '新伙伴', home: '/Users/example/.kode/plugins/bots/b-home/', default_cwd: null, workspace: '/Users/example/.kode/plugins/bots/b-home' },
    { id: 'b-legacy', name: '旧伙伴', home: '/Users/example/.kode/plugins/bots/b-legacy', default_cwd: '/work/repo', workspace: '/work/repo' },
    { id: 'b-cold', name: '冷启动伙伴', home: null, default_cwd: null, workspace: null },
  ]
  const harness = loadClientHarness({ bots, botsRoot: '/Users/example/.kode/plugins/bots' })
  const baseBrowserProps = {
    wide: true,
    useSessions: sel => sel({
      ids: ['s-home', 's-legacy-home', 's-cold-home', 's-repo'],
      byId: {
        's-home': { id: 's-home', title: 'home chat' },
        's-legacy-home': { id: 's-legacy-home', title: 'legacy home chat' },
        's-cold-home': { id: 's-cold-home', title: 'cold home chat' },
        's-repo': { id: 's-repo', title: 'repo chat' },
      },
      projectionsBySession: {},
      phase: 'ready',
    }),
    useWorkspaces: sel => sel({
      items: [
        { workspaceId: 'w-home', title: 'b-home', path: '/Users/example/.kode/plugins/bots/b-home', sessionIds: ['s-home'] },
        { workspaceId: 'w-legacy-home', title: 'b-legacy', path: '/Users/example/.kode/plugins/bots/b-legacy/', sessionIds: ['s-legacy-home'] },
        { workspaceId: 'w-cold-home', title: 'b-cold', path: '/Users/example/.kode/plugins/bots/b-cold', sessionIds: ['s-cold-home'] },
        { workspaceId: 'w-repo', title: 'repo', path: '/work/repo', sessionIds: ['s-repo'] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      phase: 'ready',
      state: 'idle',
    }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    useSectionScroller: () => ({ bindScrollerRef() {} }),
    actions: {},
    open() {},
    startSession() {},
    renderSlot: () => null,
    requestSessionRename() {},
    renameWorkspace() {},
    deleteWorkspace() {},
    insertWorkspaceBefore() {},
    unarchiveSession() {},
  }
  // Seed botsSnapshot via fetch returning root + bots
  const renderWithRoot = async () => {
    harness.beginRender('bot-home-filter')
    const wrapper = harness.nativeWorkspaceEntry.component(baseBrowserProps)
    const tree = wrapper.type(wrapper.props)
    harness.flushEffects()
    await new Promise(resolve => setImmediate(resolve))
    harness.beginRender('bot-home-filter')
    const wrapper2 = harness.nativeWorkspaceEntry.component(baseBrowserProps)
    return wrapper2.type(wrapper2.props)
  }
  // Verify source handles bot.home + bots.data.root fallback cleanly
  assert.match(source, /const botRoot = normalizeBotFolder\(bots\.data\?\.root\)/)
  assert.match(source, /!bot\.home && botRoot && bot\.id \? `\$\{botRoot\}\/\$\{bot\.id\}` : null/)
  return renderWithRoot().then(tree => {
    const nativeWs = tree.children.find(c => c?.type?.name === 'nativeWorkspaceComponent')
    assert.ok(nativeWs)
    const visiblePaths = nativeWs.props.useWorkspaces(s => s.items.map(w => w.path))
    assert.equal(visiblePaths.includes('/Users/example/.kode/plugins/bots/b-home'), false, 'bot.home is folded out of Workspaces')
    assert.equal(visiblePaths.includes('/Users/example/.kode/plugins/bots/b-legacy/'), false, 'legacy bot.home is folded out of Workspaces')
    assert.equal(visiblePaths.includes('/Users/example/.kode/plugins/bots/b-cold'), false, 'cold bot without bot.home still folds root/id out of Workspaces')
    assert.equal(visiblePaths.includes('/work/repo'), true, 'legacy default_cwd project repository stays visible in Workspaces')
  })
})

test('PA cursor, runtime and marked aliases stay outside ordinary workspaces', () => {
  const { hidePaWorkspace: hide } = loadClientHarness()
  const folders = new Set(), sessions = new Set()
  hide({ config: { home_dir: '/custom/pa/' }, state: { pa_state: { active_session_cursor: '7', runtime_session_id: 'native' } } },
    { legacy: { sharedSessionId: 7 }, marked: { pa_main: true, session_uuid: 'uuid' }, sibling: {} }, folders, sessions)
  assert.deepEqual([...folders], ['/custom/pa'])
  assert.deepEqual([...sessions], ['native', 'legacy', 'marked', 'uuid'])
})
