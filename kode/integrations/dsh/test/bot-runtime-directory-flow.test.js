import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const partnerStatusSource = await readFile(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')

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

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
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
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    kodeT,
    window: { addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: () => {},
    clearTimeout,
    setTimeout,
    ProjectFlow: function ProjectFlow() { return null },
    transport: { current: 'local', path: p => p },
    Button: 'Button',
    Input: 'Input',
    Checkbox: 'Checkbox',
    KodeTextarea: 'KodeTextarea',
    KodeTag: 'KodeTag',
    KodeInlineAlert: 'KodeInlineAlert',
    KodeBanner: 'KodeBanner',
    CONNECTOR_FIELD_LABEL_STYLE: {},
    CONNECTOR_FIELD_TITLE_STYLE: {},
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
    partnerStatusSource,
    slice('var directoryBindingCache = new WeakMap()', 'async function parseHostJson('),
    slice('  // Use the shipped native/browse flow without recursing into our project dialog.', '  function RemoteHostForm('),
    slice('  function BotWorkspacePicker(', '  function WorkspaceAccessDetails('),
    slice('  function sortedBotWorkspaces', '  function storedBotFields'),
    slice('  const BOT_OUTBOUND = [', '  function BotAppearanceInline('),
    slice('  const BOT_WB_TAG_TONES =', '  const encodeBotSegVal ='),
    slice('  // Single unified partner settings page (Proposal A):', '  // Where bots without a chosen workspace keep their own folder.'),
    slice('  const BOT_SLUG =', '  // Profile card body shared by'),
    slice('  function BotQuickCreateForm(', '  async function wecomCall('),
    slice('  function BotConnectorEditor(', '  function WeComMembers('),
    'Object.assign(globalThis, { DirectoryFlow, BotWorkspacePicker, BotSettingsPage, BotSessionSettingsView, botProposal, BotQuickCreateForm, KodeBotsPage, BotConnectorEditor })',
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
        const callProps = node.children?.length
          ? { ...node.props, children: node.children.length === 1 ? node.children[0] : node.children }
          : node.props
        rendered = node.type(callProps)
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

  assert.equal(findAll(tree, n => n.type === 'SelectField' && n.props.label === '默认工作区').length, 0, 'runtime tab no longer offers a project default_cwd SelectField')
  const [homeTag] = findAll(tree, n => n.type === 'SettingsTag' && n.props.title === bot.home)
  assert.ok(homeTag, 'runtime tab displays read-only partner home space tag')
  assert.match(textOf(homeTag), /~\/\.kode\/plugins\/bots\/bot-1/)
  const runtimeText = textOf(tree)
  assert.match(runtimeText, /AGENTS\.md \/ CLAUDE\.md/)
  assert.match(runtimeText, /关联项目范围.*记忆召回.*派发子会话.*cwd/)
  assert.doesNotMatch(runtimeText, /默认工作区已改|旧主对话仍在原项目目录/)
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

test('Feat-BotHome UI: BotQuickCreateForm and botProposal always emit default_cwd: null while keeping workspaces', () => {
  const data = {
    root: '/Users/example/.kode/plugins/bots',
    bots: [],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [{ path: '/work/repo-a', title: 'repo-a' }, { path: '/work/repo-b', title: 'repo-b' }],
    templates: [],
    routines: [],
  }
  const submitted = []
  const harness = createHarness({
    CONNECTOR_TYPES: [{ type: 'github', name: 'GitHub', summary: 'GitHub' }],
    useBots: () => ({ data, error: '' }),
  })
  const renderForm = () => harness.renderNode(harness.h(harness.scope.BotQuickCreateForm, {
    data,
    busy: false,
    onSubmit: payload => submitted.push(payload),
    onCancel: () => {},
  }))

  let formTree = renderForm()
  assert.equal(findAll(formTree, n => n.type === 'SelectField' && n.props.label === '默认工作区').length, 0, 'create form must not offer default_cwd selector')
  assert.match(textOf(formTree), /AGENTS\.md.*CLAUDE\.md\(@AGENTS\.md\)/)

  // Fill name, associate repo-a, toggle GitHub connector, submit
  const nameInput = findAll(formTree, n => n.type === 'input' && n.props.required === true)[0]
  nameInput.props.onChange({ target: { value: '研发助手' } })
  const repoCheckbox = findAll(formTree, n => n.type === 'label' && n.props.title === '/work/repo-a')[0].children.find(c => c?.type === 'input')
  repoCheckbox.props.onChange({ target: { checked: true } })
  const ghBtn = findAll(formTree, n => n.type === 'button' && textOf(n).includes('GitHub'))[0]
  ghBtn.props.onClick()

  formTree = renderForm()
  const form = findAll(formTree, n => n.type === 'form')[0]
  form.props.onSubmit({ preventDefault() {} })

  assert.equal(submitted.length, 1)
  assert.equal(submitted[0].bot.default_cwd, null, 'new bot never binds default_cwd to a project path')
  assert.deepEqual([...submitted[0].bot.workspaces], ['/work/repo-a'])
  assert.deepEqual({ ...submitted[0].connectors[0].config }, { workspace: '/work/repo-a', watch_commits: true })

  // Proposal JSON with an absolute default_cwd still normalizes to default_cwd: null
  const proposed = harness.scope.botProposal(JSON.stringify({ name: '提案伙伴', backend_key: 'codex', default_cwd: '/work/repo-a' }), data.agents)
  assert.equal(proposed.bot.default_cwd, null)
})

test('Feat-BotHome UI: KodeBotsPage start dialog displays botHome as read-only dedicated space without project selector', async () => {
  const calls = []
  const opened = []
  const bot = {
    id: 'bot-1',
    name: '测试伙伴',
    backend_key: 'codex',
    agent: 'Codex',
    home: '/Users/example/.kode/plugins/bots/bot-1',
    default_cwd: null,
    workspace: '/Users/example/.kode/plugins/bots/bot-1',
    workspaces: ['/work/repo-a'],
  }
  const data = {
    root: '/Users/example/.kode/plugins/bots',
    bots: [bot],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [{ path: '/work/repo-a', title: 'repo-a' }],
    templates: [],
    routines: [],
  }
  const harness = createHarness({
    useBots: () => ({ data, error: '' }),
    greetPartner: async () => null,
    botsCall: async body => { calls.push(body); return { sessionId: 'sess-new' } },
  })
  const renderPage = () => harness.renderNode(harness.h(harness.scope.KodeBotsPage, {
    ui: () => ({ openSession: async id => opened.push(id) }),
  }))

  let page = renderPage()
  // Trigger fallback start dialog via 发消息 when greetPartner returns null
  const msgBtn = findAll(page, n => n.type === 'Button' && textOf(n) === '发消息')[0]
  msgBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  page = renderPage()

  const startForm = findAll(page, n => n.type === 'form' && n.props.className?.includes('kode-bot-start'))[0]
  assert.ok(startForm, 'start dialog renders')
  assert.equal(findAll(startForm, n => n.type === 'SelectField').length, 0, 'start dialog does not invite binding main chat to a project repo')
  const startText = textOf(startForm)
  assert.match(startText, /伙伴专属空间/)
  assert.match(startText, /~\/\.kode\/plugins\/bots\/bot-1/)
  assert.match(startText, /AGENTS\.md.*CLAUDE\.md\(@AGENTS\.md\)/)

  const textarea = findAll(startForm, n => n.type === 'textarea')[0]
  textarea.props.onChange({ target: { value: '你好，开始协作' } })
  page = renderPage()
  const updatedForm = findAll(page, n => n.type === 'form' && n.props.className?.includes('kode-bot-start'))[0]
  updatedForm.props.onSubmit({ preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'start')
  assert.equal(calls[0].workspace, bot.home)
  assert.deepEqual(opened, ['sess-new'])
})

test('Feat-BotHome UI: legacy bot with default_cwd != bot.home shows gentle migration notice and opens fresh main chat in botHome', async () => {
  const calls = []
  const opened = []
  const legacyBot = {
    id: 'bot-legacy',
    name: '旧伙伴',
    backend_key: 'codex',
    main_session_id: 'sess-old',
    home: '/Users/example/.kode/plugins/bots/bot-legacy',
    default_cwd: '/Users/example/work/repo-a',
    workspaces: ['/Users/example/work/repo-a'],
    permission_ceiling: 'default',
  }
  const sameHomeBot = {
    ...legacyBot,
    id: 'bot-same',
    default_cwd: '/Users/example/.kode/plugins/bots/bot-legacy/',
  }
  const data = {
    root: '/Users/example/.kode/plugins/bots',
    bots: [legacyBot, sameHomeBot],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [{ path: '/Users/example/work/repo-a', title: 'repo-a' }],
  }
  const harness = createHarness({
    useBots: () => ({ data, error: '' }),
    botsCall: async body => { calls.push(body); return { sessionId: 'sess-migrated' } },
  })

  let tree = harness.renderNode(harness.h(harness.scope.BotSettingsPage, {
    bot: legacyBot,
    data,
    initialTab: 'runtime',
    ui: () => ({ openSession: async id => opened.push(id) }),
  }))
  const migrationBanner = findAll(tree, n => n.props?.className?.includes?.('kode-bot-home-migration-notice'))[0]
  assert.ok(migrationBanner, 'legacy bot with external default_cwd shows migration banner')
  const bannerText = textOf(migrationBanner)
  assert.match(bannerText, /旧主对话仍在原项目目录/)
  assert.match(bannerText, /~\/work\/repo-a/)
  assert.match(bannerText, /~\/\.kode\/plugins\/bots\/bot-legacy/)
  assert.doesNotMatch(textOf(tree), /默认工作区已改/)

  const migrateBtn = findAll(migrationBanner, n => n.type === 'Button' && textOf(n) === '在伙伴专属空间新建主对话')[0]
  assert.ok(migrateBtn, 'migration banner offers action button to start main chat in botHome')
  migrateBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'greet')
  assert.equal(calls[0].fresh, true)
  assert.equal(calls[0].force, true)
  assert.equal(calls[0].workspace, legacyBot.home)
  assert.deepEqual(opened, ['sess-migrated'])

  // Bot whose default_cwd matches bot.home (even with trailing slash) does not show migration banner
  const cleanHarness = createHarness({ useBots: () => ({ data, error: '' }) })
  const cleanTree = cleanHarness.renderNode(cleanHarness.h(cleanHarness.scope.BotSettingsPage, {
    bot: sameHomeBot,
    data,
    initialTab: 'runtime',
  }))
  assert.equal(findAll(cleanTree, n => n.props?.className?.includes?.('kode-bot-home-migration-notice')).length, 0)
})

test('Feat-BotHome UI: BotConnectorEditor workspace prefers existing -> bot.workspaces[0] -> legacy default_cwd -> data.workspaces[0] and never picks bot.home', () => {
  const baseData = {
    workspaces: [{ path: '/work/fallback', title: 'fallback' }],
    mcp_app_catalog: [],
  }
  const pickWorkspace = ({ existing = null, bot }) => {
    const harness = createHarness({
      useBots: () => ({ data: baseData, error: '' }),
      connectorMeta: () => ({ type: 'github', name: 'GitHub', tone: 'slate', summary: '' }),
    })
    const tree = harness.renderNode(harness.h(harness.scope.BotConnectorEditor, {
      type: 'github',
      existing,
      bot,
      data: baseData,
      busy: false,
      onSave: () => {},
      onCancel: () => {},
    }))
    return findAll(tree, n => n.type === 'SelectField' && n.props.label === '监听本地 Git 工作区')[0]?.props.value
  }

  assert.equal(
    pickWorkspace({
      existing: { config: { workspace: '/work/existing' } },
      bot: { name: 'A', home: '/bots/a', workspaces: ['/work/assoc'], default_cwd: '/work/legacy' },
    }),
    '/work/existing',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a', workspaces: ['/work/assoc'], default_cwd: '/work/legacy' },
    }),
    '/work/assoc',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a', workspaces: [], default_cwd: '/work/legacy' },
    }),
    '/work/legacy',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a', workspaces: [], default_cwd: '/bots/a' },
    }),
    '/work/fallback',
    'never defaults connector workspace to bot.home',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a', workspaces: [], default_cwd: '/bots/a/' },
    }),
    '/work/fallback',
    'filters out default_cwd matching bot.home with trailing slash',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a/', workspaces: [], default_cwd: '/bots/x/../a' },
    }),
    '/work/fallback',
    'filters out default_cwd matching normalized bot.home',
  )
  assert.equal(
    pickWorkspace({
      bot: { name: 'A', home: '/bots/a', workspaces: [], default_cwd: null },
    }),
    '/work/fallback',
  )
})

test('BotSessionSettingsView keeps settings mounted across partial:true main_session_id:null roster snapshots', () => {
  const fullBot = { id: 'bot-1', name: '小奏', avatar: 'gallery/kanade', backend_key: 'codex', main_session_id: 'sess-1', permission_ceiling: 'default', sessions: [{ id: 'sess-1', title: 'Main' }] }
  let currentData = {
    root: '/tmp/bots',
    bots: [fullBot],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [],
  }
  const effectDeps = new Map()
  let effectCursor = 0
  const harness = createHarness({
    useEffect: (fn, deps) => {
      const idx = effectCursor++
      const prev = effectDeps.get(idx)
      const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, i) => !Object.is(d, prev[i]))
      if (changed) {
        effectDeps.set(idx, deps)
        fn()
      }
    },
    avatarContext: { slots: null, get: () => undefined },
    useBots: () => ({ data: currentData, error: '' }),
  })
  const render = (sessionId = 'sess-1') => {
    effectCursor = 0
    return harness.renderNode(harness.h(harness.scope.BotSessionSettingsView, { sessionId }))
  }
  // Render 1: full authoritative roster -> mounts BotSettingsPage and switch to appearance tab
  let tree = render('sess-1')
  assert.ok(tree, 'renders settings view for matched partner session')
  const appearanceBtn = findAll(tree, n => n.type === 'button' && n.children?.includes?.('外观'))[0]
  assert.ok(appearanceBtn, 'settings nav includes 外观 tab')
  appearanceBtn.props.onClick()
  tree = render('sess-1')
  assert.equal(findAll(tree, n => n.type === 'BotAppearanceInline').length, 1, 'appearance tab is active')

  // Render 2: cold/partial save response with main_session_id: null -> must NOT return null or reset active tab
  currentData = {
    root: '/tmp/bots',
    partial: true,
    bots: [{ ...fullBot, main_session_id: null, avatar: 'gallery/violet', sessions: [] }],
    agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }],
    workspaces: [],
  }
  const partialTree = render('sess-1')
  assert.ok(partialTree, 'BotSessionSettingsView must not unmount on partial:true main_session_id:null')
  const inline = findAll(partialTree, n => n.type === 'BotAppearanceInline')[0]
  assert.ok(inline, 'active appearance tab remains mounted without state reset')
  assert.equal(inline.props.bot.main_session_id, 'sess-1', 'preserves main_session_id from lastPartnerBot during partial snapshot')
  assert.equal(inline.props.bot.avatar, 'gallery/violet', 'merges freshly saved fields from partial bot row')

  // Render 3: switching to an unrelated session clears sticky cache
  const otherTree = render('sess-other')
  assert.equal(otherTree, null, 'different sessionId does not reuse previous session sticky bot')
})

test('BotAppearanceInline optimistically updates botsSnapshot & session avatar hint and rolls back cleanly on failure', async () => {
  const inlineSlice = slice('  function BotAppearanceInline(', '  /** 资料卡横幅:')
  const bot = { id: 'bot-1', name: '小奏', avatar: 'gallery/kanade', main_session_id: 'sess-1', agent_type: 'codex' }
  const published = []
  const hints = []
  let activeHint = { avatarId: 'gallery/kanade', partnerMain: true, botId: 'bot-1', source: 'bot' }
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useRef: v => ({ current: v }),
    useAvatarLibrary: () => ({
      loaded: true,
      avatars: [
        { id: 'gallery/kanade', name: '小奏', url: '/a.png', background: '/a-bg.png' },
        { id: 'gallery/violet', name: '薇尔莉特', url: '/b.png', background: '/b-bg.png' },
      ],
    }),
    useBackgroundPreference: () => ['still', () => {}],
    botProfile: d => ({ type: d.agent_type || 'codex', avatar: null }),
    botArtwork: (lib, d) => lib.avatars.find(a => a.id === d.avatar) ?? null,
    localArtworkUrl: u => u ?? null,
    kodeT: s => s,
    AgentAvatar: 'AgentAvatar',
    SettingsTag: 'SettingsTag',
    BackgroundVideo: 'BackgroundVideo',
    Button: 'Button',
    Failure: 'Failure',
    IconPlusOutlineRegular: 'IconPlusOutlineRegular',
    transport: { current: 'local' },
    botsSnapshot: { data: { bots: [{ ...bot }] }, error: '' },
    publishBots: next => { scope.botsSnapshot.data = next.data; published.push(next.data.bots[0].avatar) },
    peekSessionAvatarHint: () => activeHint,
    setSessionAvatarHint: (host, sid, id, meta) => {
      activeHint = { avatarId: id, ...meta }
      hints.push({ host, sid, id, meta })
    },
    clearSessionAvatarHint: () => { activeHint = null; hints.push({ cleared: true }) },
  }
  const keys = Object.keys(scope)
  const BotAppearanceInline = new Function(...keys, `${inlineSlice}\nreturn BotAppearanceInline`)(...keys.map(k => scope[k]))

  let rejectSave
  const tree = BotAppearanceInline({
    bot,
    draft: { ...bot },
    busy: false,
    onChange: () => new Promise((_resolve, reject) => { rejectSave = reject }),
  })
  const violetBtn = findAll(tree, n => n.type === 'button' && textOf(n).includes('薇尔莉特'))[0]
  assert.ok(violetBtn, 'avatar picker renders target avatar button')

  // Clicking avatar updates botsSnapshot & setSessionAvatarHint synchronously BEFORE save settles
  violetBtn.props.onClick()
  assert.deepEqual(published, ['gallery/violet'], 'optimistically updates botsSnapshot immediately')
  assert.equal(hints.length, 1)
  assert.equal(hints[0].host, 'local')
  assert.equal(hints[0].sid, 'sess-1')
  assert.equal(hints[0].id, 'gallery/violet')
  assert.equal(hints[0].meta.partnerMain, true)
  assert.equal(hints[0].meta.botId, 'bot-1')

  // Save failure rolls back both botsSnapshot and session avatar hint
  rejectSave(new Error('save failed'))
  await new Promise(r => setTimeout(r, 10))
  assert.deepEqual(published, ['gallery/violet', 'gallery/kanade'], 'rolls back botsSnapshot on save failure')
  assert.equal(hints.length, 2)
  assert.equal(hints[1].id, 'gallery/kanade', 'rolls back session avatar hint on save failure')
})
