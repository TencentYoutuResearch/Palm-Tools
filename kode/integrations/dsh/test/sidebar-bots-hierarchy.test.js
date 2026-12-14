/** Scheme A: promote Partners to a top-level peer section above Workspaces + optional Workspace hide/restore. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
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

function loadClientHarness({ storage = new Map(), bots = [], sessionsById = {}, workspaces = [] } = {}) {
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
        ? { bots }
        : { current: 'local', hosts: [{ id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] }] },
    }),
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
  vm.runInNewContext(source, sandbox)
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

test('Scheme A: kode-bots is removed from sidebar.panellist and trailing while main management page stays registered', () => {
  const harness = loadClientHarness()
  const panellistIds = harness.ctx.slots.entries('sidebar.panellist').map(e => e.options.id)
  const trailingIds = harness.ctx.slots.entries('sidebar.panellist.trailing').map(e => e.options.id)
  assert.equal(panellistIds.includes('kode-bots'), false, 'Partners must not live in sidebar.panellist')
  assert.equal(trailingIds.includes('kode-bots'), false, 'Partners must not live in sidebar.panellist.trailing')
  assert.equal(panellistIds.includes('kode-memory'), true, 'Shared memory stays in panellist')
  assert.equal(panellistIds.includes('kode-worktrees'), true, 'Worktree stays in panellist')
  const mainBots = harness.ctx.slots.entries('main').find(e => e.options.key === 'kode-bots')
  assert.ok(mainBots, 'All Partners management page remains registered in main slot')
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

  // 1. Default state: Partners section renders ABOVE native WorkspaceBrowser with left collapse toggle
  const initial = renderBrowser()
  assert.equal(initial.props.className, 'kode-unified-workspaces')
  assert.equal(initial.props['data-workspaces-hidden'], undefined)
  const botsIndex = initial.children.findIndex(c => c?.type?.name === 'BotsSidebarSection')
  const wsIndex = initial.children.findIndex(c => c?.type?.name === 'nativeWorkspaceComponent')
  const collapseCtrlIndex = initial.children.findIndex(c => c?.type?.name === 'WorkspaceHeaderCollapseControl')
  assert.ok(botsIndex >= 0, 'BotsSidebarSection is rendered inside FederatedWorkspaceBrowser')
  assert.ok(wsIndex > botsIndex, 'Partners section renders ABOVE Workspaces')
  assert.ok(collapseCtrlIndex >= 0, 'WorkspaceHeaderCollapseControl is mounted')
  assert.equal(initial.children.some(c => c?.type?.name === 'WorkspaceHeaderHideControl'), false, 'old hide control is removed')
  assert.equal(findAll(initial, n => n.props?.className === 'kode-ws-hidden-bar').length, 0, 'old restore bar is removed')
  assert.equal(initial.children[wsIndex].props.useSectionScroller, useSectionScroller, 'native owns scroll handoff while expanded')

  // Verify BotsSidebarSection renders plain left-aligned label and right hover-reveal actions including rightmost collapse button
  const botsSectionNode = initial.children[botsIndex]
  harness.beginRender('bots-section')
  const botsSectionTree = botsSectionNode.type(botsSectionNode.props)
  const botsLabel = findAll(botsSectionTree, n => n.props?.className === 'kode-bots-section-label')[0]
  assert.ok(botsLabel, 'Partners header renders plain aligned label without left chevron')
  assert.equal(textOf(botsLabel), '伙伴')
  assert.equal(findAll(botsSectionTree, n => n.props?.className === 'kode-bots-section-toggle').length, 0)
  const actions = findAll(botsSectionTree, n => n.props?.className === 'kode-bots-header-actions')[0]
  assert.equal(actions.children.length, 4)
  assert.equal(actions.children[1].props['aria-label'], '全部伙伴')
  assert.equal(actions.children[2].props['aria-label'], '新建伙伴')
  assert.equal(actions.children[3].props['aria-label'], '折叠伙伴')
  assert.equal(actions.children[3].props['aria-expanded'], true)
  actions.children[1].props.onClick({ stopPropagation() {} })
  assert.deepEqual(harness.panelSelections, ['kode-bots'], '全部伙伴 button opens kode-bots management page')

  // 2. Build a fake workspace header DOM and test right-side collapse button portal + search auto-expand
  const headerListeners = new Map()
  let searchExpanded = false
  const fakeHeaderActions = { id: 'headerActions' }
  const fakeHeader = {
    addEventListener(type, fn) { headerListeners.set(type, fn) },
    removeEventListener(type, fn) { if (headerListeners.get(type) === fn) headerListeners.delete(type) },
    querySelector(sel) {
      if (sel.includes('searchLabelHidden') || sel.includes('sectionLabelHidden') || sel.includes('searchExpanded')) return searchExpanded ? { id: 'searchExpanded' } : null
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
  assert.equal(expandedPortal.target, fakeHeaderActions, 'collapse button portals into trailing headerActions')
  const toggleBtn = findAll(expandedPortal, n => n.props?.className === 'kode-ws-collapse-btn')[0]
  assert.ok(toggleBtn, 'right collapse button is rendered')
  assert.equal(toggleBtn.props['aria-expanded'], true)
  assert.equal(toggleBtn.props['aria-label'], '折叠工作区')
  const chevron = findAll(toggleBtn, n => n.props?.className === 'kode-ws-section-chevron')[0]
  assert.ok(chevron, 'chevron wrapper is rendered')
  assert.equal(chevron.children[0].props.size, 15, 'chevron uses 15px IconChevronDownOutlineRegular matching header action buttons')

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
  headerListeners.get('click')?.({ target: { nodeType: 1, closest: sel => sel.includes('searchSlot') ? {} : null } })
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

  // 4. KodeSettings → 个性化 reflects collapsed state with updated copy and toggles it in real time
  const KodeSettings = harness.ctx.slots.entries('settings.section').find(e => e.options.id === 'agent-presets').component
  const renderPersonalizationSwitch = () => {
    harness.beginRender('settings')
    const settingsTree = KodeSettings({ sessions: harness.services.sessions, slots: harness.ctx.slots })
    const tabBtn = findAll(settingsTree, n => n.props?.id === 'kode-settings-tab-personalization')[0]
    tabBtn.props.onClick()
    harness.beginRender('settings')
    const pTree = KodeSettings({ sessions: harness.services.sessions, slots: harness.ctx.slots })
    const layoutBody = findAll(pTree, n => n.type?.name === 'SidebarLayoutSettingsBody')[0]
    assert.ok(layoutBody, 'SidebarLayoutSettingsBody renders inside personalization tab')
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
  // Right collapse buttons live in trailing actions, widen headerActions to 92px, and hide by default until hover/focus/popup
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\] \[class\*="headerActions"\]:not\(\[class\*="headerActionsHidden"\]\):has\(\.kode-ws-collapse-btn\)\{max-width:92px\}/)
  assert.match(source, /\.kode-ws-collapse-btn\{[^}]*width:28px;height:28px;/)
  assert.match(source, /\.kode-ws-collapse-btn\[aria-expanded=false\] \.kode-ws-section-chevron,\.kode-bots-collapse-btn\[aria-expanded=false\] \.kode-bots-section-chevron\{transform:rotate\(-90deg\)\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\] \[class\*="searchSlot"\]:not\(\[class\*="searchSlotExpanded"\]\)\{opacity:0;pointer-events:none;transition:[^}]*opacity 120ms ease\}/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\] \[class\*="headerActions"\]:not\(\[class\*="headerActionsHidden"\]\)\{opacity:0;pointer-events:none;transition:[^}]*opacity 120ms ease/)
  assert.match(source, /\.kode-unified-workspaces:not\(\[data-sidebar-rail\]\) \[data-sidebar-workspace-header\]:is\(:hover,:focus-within,:has\(\[class\*="searchExpanded"\]\),:has\(\[class\*="searchSlot"\] :is\(\[aria-expanded="true"\],\[data-state="open"\]\)\),:has\(\[class\*="headerActions"\] :is\(\[aria-expanded="true"\],\[data-state="open"\]\):not\(\.kode-ws-collapse-btn\)\)\) :is\(\[class\*="searchSlot"\],\[class\*="headerActions"\]:not\(\[class\*="headerActionsHidden"\]\)\)/)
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
