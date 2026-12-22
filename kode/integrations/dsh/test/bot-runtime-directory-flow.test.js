import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()

function slice(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function findAll(node, predicate, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

function createHarness(overrides = {}) {
  const stateByInstance = new Map()
  const refByInstance = new Map()
  let activeKey = null
  let stateCursor = 0
  let refCursor = 0

  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity),
  })

  const useState = initial => {
    const bucket = stateByInstance.get(activeKey)
    const idx = stateCursor++
    if (!(idx in bucket)) bucket[idx] = typeof initial === 'function' ? initial() : initial
    const key = activeKey
    return [bucket[idx], next => {
      const store = stateByInstance.get(key)
      store[idx] = typeof next === 'function' ? next(store[idx]) : next
    }]
  }

  const useRef = initial => {
    const bucket = refByInstance.get(activeKey)
    const idx = refCursor++
    if (!(idx in bucket)) bucket[idx] = { current: initial }
    return bucket[idx]
  }

  const React = {
    Fragment: 'fragment',
    useRef,
    useState,
    useEffect: () => {},
    useMemo: fn => fn(),
    useCallback: fn => fn,
  }

  const kodeT = (key, params = {}) => key.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))

  const scope = {
    h,
    React,
    useState,
    useRef,
    useEffect: () => {},
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    kodeT,
    window: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: () => {},
    clearTimeout,
    setTimeout,
    ProjectFlow: function ProjectFlow() { return null },
    transport: { current: 'local', path: p => p },
    Button: 'Button',
    SelectField: 'SelectField',
    SettingsTag: 'SettingsTag',
    SettingsTitle: ({ action, note, children }) => h('div', { className: 'kode-settings-group-head' }, h('h3', { className: 'kode-settings-group-title' }, children), note && h('p', { className: 'kode-config-note' }, note), action),
    Failure: 'Failure',
    IconFolderCloseRegular: 'IconFolderCloseRegular',
    IconEditOutlineRegular: 'IconEditOutlineRegular',
    IconCloseOutlineRegular: 'IconCloseOutlineRegular',
    IconPlusOutlineRegular: 'IconPlusOutlineRegular',
    IconSettingsOutlineRegular: 'IconSettingsOutlineRegular',
    IconUsersOutlineRegular: 'IconUsersOutlineRegular',
    IconAgentPresetOutlineRegular: 'IconAgentPresetOutlineRegular',
    IconSparkleRegular: 'IconSparkleRegular',
    companionIcon: () => 'companionIcon',
    BotAvatar: 'BotAvatar',
    BotModelPicker: 'BotModelPicker',
    BotTonePicker: 'BotTonePicker',
    BotAppearanceInline: 'BotAppearanceInline',
    BotBannerCard: 'BotBannerCard',
    BotConnectorsPanel: 'BotConnectorsPanel',
    partnerBoardSummaries: () => [],
    BotsKanbanBoard: 'BotsKanbanBoard',
    BotWatches: 'BotWatches',
    BotSkillsPanel: 'BotSkillsPanel',
    BotsRail: 'BotsRail',
    BotProfilePopover: 'BotProfilePopover',
    BotSkillChips: 'BotSkillChips',
    ConnectorIcon: 'ConnectorIcon',
    BOT_CEILINGS: [{ value: 'default', label: '常规' }],
    BOT_BANNER_PRESETS: [{ id: 'preset:blurple', label: '靛蓝', css: 'linear-gradient(#111,#222)' }],
    DEFAULT_MCP_APPS: [],
    CONNECTOR_TYPES: [],
    connectorMeta: type => ({ name: type }),
    inboxItems: () => [],
    pendingBotSettings: null,
    requestedBotEdit: undefined,
    requestedBotWatches: undefined,
    requestedBotProfile: undefined,
    requestedBotConnectors: undefined,
    requestedBotTasks: undefined,
    requestedBotStart: undefined,
    useSessionCatalog: () => ({}),
    useSessionTreeLinks: () => [],
    useWatches: () => ({ data: { tasks: [], runs: [], unseen: {} } }),
    botOfSession: (data, sessionId) => data?.bots?.find(b => b.main_session_id === sessionId),
    storedBotFields: bot => bot,
    ceilingLabel: () => '常规',
    normalizeBotSettingsTab: tab => tab,
    botsCall: async () => ({ bots: [] }),
    publishBots: () => {},
    refreshBots: () => {},
    openBotSettings: () => {},
    createBot: async () => ({ bot: { id: 'new' }, failed: [] }),
    ...overrides,
  }

  const code = [
    slice('var directoryBindingCache = new WeakMap()', 'async function parseHostJson('),
    slice('  // Use the shipped native/browse flow without recursing into our project dialog.', '  function RemoteHostForm('),
    slice('  function BotWorkspacePicker(', '  function WorkspaceAccessDetails('),
    slice('  function sortedBotWorkspaces', '  function storedBotFields'),
    slice('  const BOT_OUTBOUND = [', '  function BotAppearanceInline('),
    slice('  // Single unified partner settings page (Proposal A):', '  // Where bots without a chosen workspace keep their own folder.'),
    slice('  function BotQuickCreateForm(', '  async function wecomCall('),
    'Object.assign(globalThis, { DirectoryFlow, BotWorkspacePicker, BotSettingsPage, BotSessionSettingsView, BotQuickCreateForm, KodeBotsPage })',
  ].join('\n')

  vm.runInNewContext(code, scope)

  function renderNode(node, path = 'root') {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((child, idx) => renderNode(child, `${path}[${idx}]`))
    if (typeof node.type === 'function') {
      const instanceKey = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      if (!stateByInstance.has(instanceKey)) stateByInstance.set(instanceKey, [])
      if (!refByInstance.has(instanceKey)) refByInstance.set(instanceKey, [])
      const prevKey = activeKey
      const prevState = stateCursor
      const prevRef = refCursor
      activeKey = instanceKey
      stateCursor = 0
      refCursor = 0
      let rendered
      try {
        rendered = node.type(node.props)
      } finally {
        activeKey = prevKey
        stateCursor = prevState
        refCursor = prevRef
      }
      return renderNode(rendered, instanceKey)
    }
    return {
      ...node,
      children: (node.children ?? []).map((child, idx) => renderNode(child, `${path}.${idx}`)),
    }
  }

  return { scope, h, renderNode }
}

/** Simulates DSH's real DirectoryFlowOutlet registered on sidebar.workspaces.directoryFlow. */
function makeSlotsWithOutlet(extraEntries = []) {
  function DirectoryFlowOutlet({ renderFactorySlot }) {
    // Mirrors the real outlet: calling renderFactorySlot without a function throws TypeError.
    return renderFactorySlot('directory.browser', {}, { fallback: null })
  }
  const outletEntry = {
    options: { name: 'sidebar.workspaces.directoryFlow', priority: 0 },
    component: DirectoryFlowOutlet,
    inject: () => ({}),
  }
  const entries = [outletEntry, ...extraEntries]
  return {
    subscribe: () => () => {},
    entries: name => (name === 'sidebar.workspaces.directoryFlow' ? entries : []),
  }
}

test('BotSessionSettingsView switching to runtime tab never crashes with or without renderFactorySlot and mounts DirectoryFlow when provided', () => {
  const slots = makeSlotsWithOutlet()
  const bot = { id: 'bot-1', name: '测试伙伴', backend_key: 'codex', main_session_id: 'sess-1', home: '/Users/example/.kode/plugins/bots/bot-1', permission_ceiling: 'default' }
  const data = {
    root: '/tmp/bots',
    bots: [bot],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [{ path: '/work/repo', title: 'repo' }],
  }

  // Case A: real DSH runtime passes renderFactorySlot -> mounts DirectoryFlow via renderFactorySlot
  const factoryCalls = []
  const renderFactorySlot = (name, props) => {
    factoryCalls.push({ name, props })
    return { type: 'DirectoryBrowserMock', props: { name, ...props }, children: [] }
  }
  const withFactory = createHarness({
    avatarContext: { slots, get: () => undefined },
    useBots: () => ({ data, error: '' }),
  })
  let tree = withFactory.renderNode(withFactory.h(withFactory.scope.BotSessionSettingsView, { sessionId: 'sess-1', renderFactorySlot }))
  const runtimeTabBtn = findAll(tree, n => n.type === 'button' && n.children?.includes?.('模型与运行'))[0]
  assert.ok(runtimeTabBtn, 'settings nav includes 模型与运行 tab')
  runtimeTabBtn.props.onClick()
  tree = withFactory.renderNode(withFactory.h(withFactory.scope.BotSessionSettingsView, { sessionId: 'sess-1', renderFactorySlot }))

  const [defaultWorkspace] = findAll(tree, n => n.type === 'SelectField' && n.props.label === '默认工作区')
  assert.match(defaultWorkspace.props.options[0].label, /~\/\.kode\/plugins\/bots\/bot-1/)
  assert.equal(defaultWorkspace.props.options[0].title, bot.home)
  assert.ok(findAll(tree, n => n.type === 'fieldset' && n.props.className?.includes('kode-bot-workspaces-field')).length === 1)
  assert.ok(findAll(tree, n => n.type === 'Button' && n.children?.includes?.('添加文件夹')).length === 1)
  assert.ok(findAll(tree, n => n.type === 'DirectoryBrowserMock' && n.props.name === 'directory.browser').length === 1)
  assert.ok(factoryCalls.some(call => call.name === 'directory.browser' && call.props.open === false))

  // Case B: missing renderFactorySlot with DirectoryFlowOutlet registered -> must NOT crash
  const withoutFactory = createHarness({
    avatarContext: { slots, get: () => undefined },
    useBots: () => ({ data, error: '' }),
  })
  let safeTree = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.BotSessionSettingsView, { sessionId: 'sess-1' }))
  findAll(safeTree, n => n.type === 'button' && n.children?.includes?.('模型与运行'))[0].props.onClick()
  safeTree = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.BotSessionSettingsView, { sessionId: 'sess-1' }))

  assert.ok(findAll(safeTree, n => n.type === 'fieldset' && n.props.className?.includes('kode-bot-workspaces-field')).length === 1)
  assert.equal(findAll(safeTree, n => n.type === 'Button' && n.children?.includes?.('添加文件夹')).length, 0)

  // Defense in depth: calling DirectoryFlow directly without renderFactorySlot must return null instead of invoking DirectoryFlowOutlet
  const direct = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.DirectoryFlow, { slots, open: false }))
  assert.equal(direct, null)

  // Legacy slot fallback still works when an entry actually provides bindings.pick
  const legacyPick = () => {}
  const legacySlots = makeSlotsWithOutlet([{
    options: { name: 'sidebar.workspaces.directoryFlow', priority: 1 },
    component: ({ pick, open }) => ({ type: 'LegacyPicker', props: { hasPick: typeof pick === 'function', open }, children: [] }),
    inject: () => ({ pick: legacyPick }),
  }])
  const legacyResult = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.DirectoryFlow, { slots: legacySlots, open: true }))
  assert.equal(legacyResult?.type, 'LegacyPicker')
  assert.equal(legacyResult?.props.hasPick, true)
  assert.equal(legacyResult?.props.open, true)
})

test('KodeBotsPage opening BotQuickCreateForm forwards slots and renderFactorySlot and never crashes when omitted', () => {
  const slots = makeSlotsWithOutlet()
  const data = {
    root: '/tmp/bots',
    bots: [],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [{ path: '/work/repo', title: 'repo' }],
    templates: [],
    routines: [],
  }

  // Case A: slots + renderFactorySlot provided -> forwarded all the way through BotQuickCreateForm -> BotWorkspacePicker -> DirectoryFlow
  const factoryCalls = []
  const renderFactorySlot = (name, props) => {
    factoryCalls.push({ name, props })
    return { type: 'DirectoryBrowserMock', props: { name, ...props }, children: [] }
  }
  const withFactory = createHarness({
    avatarContext: { slots, get: () => undefined },
    useBots: () => ({ data, error: '' }),
  })
  let page = withFactory.renderNode(withFactory.h(withFactory.scope.KodeBotsPage, { slots, renderFactorySlot, ui: () => ({}) }))
  const quickCreateBtn = findAll(page, n => n.type === 'Button' && n.children?.includes?.('快速创建'))[0]
  assert.ok(quickCreateBtn, 'KodeBotsPage exposes 快速创建 button')
  quickCreateBtn.props.onClick()
  page = withFactory.renderNode(withFactory.h(withFactory.scope.KodeBotsPage, { slots, renderFactorySlot, ui: () => ({}) }))

  assert.equal(findAll(page, n => n.type === 'form' && n.props.className?.includes('kode-bot-quick-create')).length, 1)
  assert.equal(findAll(page, n => n.type === 'Button' && n.children?.includes?.('添加文件夹')).length, 1)
  assert.equal(findAll(page, n => n.type === 'DirectoryBrowserMock' && n.props.name === 'directory.browser').length, 1)
  assert.ok(factoryCalls.some(call => call.name === 'directory.browser'))

  // Case B: neither slots nor renderFactorySlot passed (with DirectoryFlowOutlet registered on avatarContext.slots) -> no crash
  const withoutFactory = createHarness({
    avatarContext: { slots, get: () => undefined },
    useBots: () => ({ data, error: '' }),
  })
  let safePage = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.KodeBotsPage, { ui: () => ({}) }))
  findAll(safePage, n => n.type === 'Button' && n.children?.includes?.('快速创建'))[0].props.onClick()
  safePage = withoutFactory.renderNode(withoutFactory.h(withoutFactory.scope.KodeBotsPage, { ui: () => ({}) }))

  assert.equal(findAll(safePage, n => n.type === 'form' && n.props.className?.includes('kode-bot-quick-create')).length, 1)
  assert.equal(findAll(safePage, n => n.type === 'fieldset' && n.props.className?.includes('kode-bot-workspaces-field')).length, 1)
  assert.equal(findAll(safePage, n => n.type === 'Button' && n.children?.includes?.('添加文件夹')).length, 0)
})
