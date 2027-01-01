import { readSection } from '../scripts/client-section.js'
/** Regression suite for Settings IA V2 (Q1 pinnable import, Q2 merged Sessions & Worktrees, Q3 3-group nav, Q4 Path 1A DSH drill-down). */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { dictionaries, readTable } from '../scripts/i18n-table.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readAgentClientSource()

class MockLocaleRuntime {
  constructor(initial = 'zh') {
    this.active = initial
    this.revision = 1
    this.dicts = new Map()
    this.listeners = new Set()
  }
  register(_ns, id, dict) {
    this.dicts.set(id, dict)
    this.revision++
    for (const fn of this.listeners) fn()
    return () => { this.dicts.delete(id) }
  }
  bind() {
    return (key, params) => {
      const text = this.dicts.get(this.active)?.[key] ?? this.dicts.get('en')?.[key] ?? key
      return params ? text.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : text
    }
  }
  getSnapshot() {
    return { active: this.active, revision: this.revision }
  }
  subscribe(listener) {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  setLocale(next) {
    this.active = next
    this.revision++
    for (const fn of this.listeners) fn()
  }
}

function createHarness({ embedded = false, initialLocale = 'zh', accountSignIn } = {}) {
  let plugin
  const registry = []
  const listeners = new Map()
  const disposers = []
  const dispatched = []
  const selectedPanels = []
  const nativeHostRequests = []
  const locale = new MockLocaleRuntime(initialLocale)

  let stateSlots = []
  let stateCursor = 0
  let pendingEffects = []
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: initial => {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      const set = value => {
        stateSlots[idx] = typeof value === 'function' ? value(stateSlots[idx]) : value
      }
      return [stateSlots[idx], set]
    },
    useEffect: fn => { pendingEffects.push(fn) },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'settings-title-id',
    useSyncExternalStore: (subscribe, get) => {
      subscribe(() => {})
      return get()
    },
  }

  let modalLayerCalls = 0
  const primitives = new Proxy({}, {
    get: (_obj, key) => {
      if (key === 'useModalLayer') return () => { modalLayerCalls++ }
      return key
    },
  })

  const nativeSettingsRoot = props => ({ type: 'NativeSettingsRoot', props, children: [] })
  let storeState = { open: false, activeId: undefined }
  const shellActions = {
    open: () => { storeState = { ...storeState, open: true } },
    close: () => { storeState = { open: false, activeId: undefined } },
    select: id => { storeState = { ...storeState, activeId: id } },
    openSection: id => { storeState = { open: true, activeId: id } },
  }
  const settingsShell = {
    options: { name: 'sidebar.settings' },
    component: nativeSettingsRoot,
    store: { create: () => ({ actions: shellActions, getSnapshot: () => storeState }) },
  }

  const doc = {
    documentElement: { hasAttribute: name => embedded && name === 'data-kode-embed', classList: { toggle() {}, remove() {} } },
    createElement: () => ({ remove() {}, setAttribute() {} }),
    head: { append() {} },
    body: { append() {} },
    addEventListener() {},
    removeEventListener() {},
  }

  const win = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: event => dispatched.push(event),
    ...(embedded ? { kodeHost: { request: (...args) => nativeHostRequests.push(args) } } : {}),
    __ModuleLoader__: {
      load: def => {
        plugin = def.factory(name => (name === 'react' ? react : primitives))
      },
    },
  }

  const env = {
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    window: win,
    document: doc,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  }
  const envKeys = Object.keys(env)
  new Function('globalThis', ...envKeys, source)(env, ...envKeys.map(k => env[k]))

  const entries = name => [
    ...(name === 'sidebar.settings' ? [settingsShell] : []),
    ...registry.filter(row => row.options.name === name),
  ]

  const ctx = {
    locale,
    accountSignIn,
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    layout: { selectPanel: id => selectedPanels.push(id) },
    slots: {
      entries,
      subscribe(name, fn) {
        const set = listeners.get(name) ?? new Set()
        listeners.set(name, set)
        set.add(fn)
        return () => set.delete(fn)
      },
      inject(_name, callback) {
        const res = callback()
        if (res?.next) for (const _ of res) {}
        if (typeof res === 'function') disposers.push(res)
      },
      register(options, component) {
        const record = { options, component }
        registry.push(record)
        for (const fn of listeners.get(options.name) ?? []) fn()
        return () => {
          const i = registry.indexOf(record)
          if (i >= 0) registry.splice(i, 1)
          for (const fn of listeners.get(options.name) ?? []) fn()
        }
      },
    },
    inject(_names, callback) { return callback(ctx) },
    effect(callback) {
      const res = callback()
      if (typeof res === 'function') disposers.push(res)
    },
  }

  plugin.apply(ctx)

  function renderTree(fn) {
    stateCursor = 0
    pendingEffects = []
    const expandNode = node => {
      if (node == null || typeof node !== 'object' || typeof node === 'boolean') return node
      if (Array.isArray(node)) return node.map(expandNode)
      if (node.type === react.Fragment) return { ...node, children: (node.children ?? []).map(expandNode) }
      if (typeof node.type === 'function') {
        const children = node.children?.length === 1 ? node.children[0] : node.children
        return expandNode(node.type({ ...(node.props ?? {}), ...(node.children?.length ? { children } : {}) }))
      }
      return { ...node, children: (node.children ?? []).map(expandNode) }
    }
    const tree = expandNode(fn())
    const effects = pendingEffects.slice()
    pendingEffects = []
    for (const eff of effects) eff()
    return tree
  }

  return {
    ctx,
    locale,
    settingsShell,
    nativeSettingsRoot,
    shellActions,
    getStoreState: () => storeState,
    setStoreState: next => { storeState = next },
    dispatched,
    selectedPanels,
    nativeHostRequests,
    disposers,
    getModalLayerCalls: () => modalLayerCalls,
    renderTree,
    resetHooks: () => { stateSlots = []; stateCursor = 0 },
  }
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function visibleText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join(' ')
  return visibleText(node.children)
}

test('Q1: Import session registers as pinnable sidebar.panellist entry (order 5.9) in both Web and Desktop without kode-entries action', () => {
  for (const embedded of [false, true]) {
    const h = createHarness({ embedded })
    const panellist = h.ctx.slots.entries('sidebar.panellist').sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
    const ids = panellist.map(e => e.options.id)
    assert.deepEqual(ids, ['kode-activity', 'kode-memory', 'kode-hub', 'kode-resume'], `embedded=${embedded} panellist order`)
    const resumePanel = panellist.find(e => e.options.id === 'kode-resume')
    assert.equal(resumePanel.options.order, 5.9)
    assert.equal(resumePanel.options.label(), '导入会话')
    h.locale.setLocale('en')
    assert.equal(resumePanel.options.label(), 'Import session')
    assert.equal(
      h.ctx.slots.entries('sidebar.panellist.actions').some(e => e.options.id === 'kode-entries'),
      false,
      'kode-entries removed from sidebar.panellist.actions',
    )
    const mainResume = h.ctx.slots.entries('main').find(e => e.options.key === 'kode-resume')
    assert.ok(mainResume, `main kode-resume registered for embedded=${embedded}`)
    h.renderTree(() => mainResume.component())
    assert.equal(h.dispatched.length, 1)
    assert.equal(h.dispatched[0].type, 'kode-resume-session')
    assert.equal(h.dispatched[0].detail.global, true)
    assert.deepEqual(h.selectedPanels, [null], 'KodeResumePage resets active panel to preserve active session')
    if (embedded) {
      assert.deepEqual(h.nativeHostRequests, [['panels']], 'embedded mode still requests native extension panels')
    } else {
      assert.deepEqual(h.nativeHostRequests, [], 'Web mode does not touch kodeHost')
    }
    for (const d of h.disposers) d()
  }
})

test('Q2: Sessions & Worktrees merges into kode-sessions with dual cards, legacy deep-link compat, and intact singular 会话', async () => {
  const table = await readTable()
  const dicts = dictionaries(table)
  const expectedMerged = {
    en: 'Sessions & Worktrees',
    ja: 'セッションと Worktree',
    es: 'Sesiones y Worktrees',
    fr: 'Sessions et Worktrees',
    de: 'Sitzungen & Worktrees',
    ru: 'Сессии и Worktree',
    pt: 'Sessões e Worktrees',
  }
  assert.deepEqual(table.messages['会话与 Worktree'], expectedMerged)
  assert.equal(dicts.en['会话'], 'Session', 'shared singular key 会话 must remain Session')
  assert.equal(dicts.de['会话'], 'Sitzung', 'shared singular key 会话 must remain Sitzung')

  const h = createHarness()
  assert.equal(h.ctx.slots.entries('settings.section').find(e => e.options.id === 'kode-worktrees'), undefined)
  assert.equal(h.ctx.slots.entries('settings.section.icon').find(e => e.options.id === 'kode-worktrees'), undefined)
  const sessionsEntry = h.ctx.slots.entries('settings.section').find(e => e.options.id === 'kode-sessions')
  assert.ok(sessionsEntry)
  assert.equal(sessionsEntry.options.label(), '会话与 Worktree')
  h.locale.setLocale('en')
  assert.equal(sessionsEntry.options.label(), 'Sessions & Worktrees')
  for (const d of h.disposers) d()
})

test('Q3 & Q4: wrapSlot(sidebar.settings) renders 3-group rail, hides account/models without unregistering, intercepts deep links, avoids SlotOwnershipError, and handles signed-out fallback', async () => {
  const table = await readTable()
  for (const key of ['基础（设置分组）', '工作流（设置分组）', '扩展（设置分组）']) {
    assert.ok(table.messages[key], `${key} exists in messages.json`)
    for (const lang of table.$languages.filter(l => l !== 'zh')) {
      assert.ok(table.messages[key][lang], `${key} has ${lang}`)
    }
  }

  let signInOpened = 0
  const h = createHarness({ accountSignIn: { open: () => { signInOpened++ } } })

  // Register upstream DSH sections (including account & models — must NOT be unregistered!).
  h.ctx.slots.register({ name: 'settings.section', id: 'account', order: -10, label: () => '账号与余额' }, () => ({ type: 'NativeAccountSection', props: {}, children: [] }))
  h.ctx.slots.register({ name: 'settings.section', id: 'general', order: 0, label: () => '通用设置' }, () => ({ type: 'NativeGeneralSection', props: {}, children: [] }))
  h.ctx.slots.register({ name: 'settings.section', id: 'models', order: 10, label: () => '模型' }, () => ({ type: 'NativeModelsSection', props: {}, children: [] }))
  h.ctx.slots.register({ name: 'settings.section', id: 'plugins', order: 15, label: () => '插件管理' }, () => ({ type: 'NativePluginsSection', props: {}, children: [] }))

  // Hard constraint: account and models stay registered on settings.section so PluginManagerPage can still read them.
  assert.ok(h.ctx.slots.entries('settings.section').some(e => e.options.id === 'account'), 'account slot stays registered')
  assert.ok(h.ctx.slots.entries('settings.section').some(e => e.options.id === 'models'), 'models slot stays registered')

  // Simulate upstream FactoryAncestryContext recursion guard (throws SlotOwnershipError on nested settings.section.view).
  const activeFactories = new Set()
  const factoryCalls = []
  const renderFactorySlot = (name, inputProps) => {
    if (activeFactories.has(name)) {
      throw new Error(`SlotOwnershipError: recursive render of factory '${name}'`)
    }
    activeFactories.add(name)
    try {
      factoryCalls.push({ name, id: inputProps.id })
      return { type: 'FactoryRendered', props: { factory: name, id: inputProps.id }, children: [] }
    } finally {
      activeFactories.delete(name)
    }
  }
  const renderSlot = (name, _props, opts) => ({ type: 'SlotRendered', props: { name, only: opts?.only }, children: [] })
  const Portal = ({ children }) => ({ type: 'SettingsPortal', props: {}, children: Array.isArray(children) ? children : [children] })

  const buildRows = ({ includeAccount = true, includeRemote = false } = {}) => [
    ...(includeAccount ? [{ id: 'account', order: -10, label: h.locale.active === 'en' ? 'Account' : '账号与余额' }] : []),
    { id: 'general', order: 0, label: h.locale.active === 'en' ? 'General' : '通用设置' },
    ...h.ctx.slots.entries('settings.section')
      .filter(e => String(e.options.id).startsWith('kode-'))
      .map(e => ({ id: e.options.id, order: e.options.order, label: e.options.label() })),
    { id: 'models', order: 10, label: h.locale.active === 'en' ? 'Models' : '模型' },
    { id: 'plugins', order: 15, label: h.locale.active === 'en' ? 'Plugins' : '插件管理' },
    ...(includeRemote ? [{ id: 'remote-connection', order: 25, label: h.locale.active === 'en' ? 'Remote connection' : '远程连接' }] : []),
  ].sort((a, b) => a.order - b.order)

  const renderShell = ({ includeAccount = true, includeRemote = false } = {}) => h.renderTree(() => h.settingsShell.component({
    wide: true,
    useStore: sel => sel(h.getStoreState()),
    useSections: sel => sel(buildRows({ includeAccount, includeRemote })),
    useDocumentPortal: () => Portal,
    actions: h.shellActions,
    renderSlot,
    renderFactorySlot,
  }))

  // 1. Open settings normally: 3 groups, 8 desktop items, account & models filtered out, native panel suppressed.
  h.shellActions.open()
  let tree = renderShell({ includeAccount: true, includeRemote: false })
  const nativeEl = findAll(tree, n => n.type === 'NativeSettingsRoot')[0]
  assert.ok(nativeEl, 'native SettingsRoot stays mounted for trigger/notices/connection/onboarding')
  assert.equal(nativeEl.props.useDocumentPortal()({ children: 'x' }), null, 'native duplicate panel suppressed via NullPortal')

  const groups = findAll(tree, n => n.props?.['data-settings-group'])
  assert.deepEqual(groups.map(g => g.props['data-settings-group']), ['general', 'workflow', 'extensions'])
  assert.deepEqual(
    groups.map(g => visibleText(findAll(g, n => n.props?.className === 'kode-settings-rail-group-label')[0]).trim()),
    ['基础', '工作流', '扩展'],
  )
  const navIds = findAll(tree, n => n.props?.['data-settings-section']).map(n => n.props['data-settings-section'])
  assert.deepEqual(navIds, [
    'general', 'kode-personalization', 'kode-account',
    'kode-agents', 'kode-collab', 'kode-memory', 'kode-sessions',
    'plugins',
  ], 'desktop rail renders exact 8 items in 3 groups with account & models hidden')
  assert.equal(navIds.includes('account'), false)
  assert.equal(navIds.includes('models'), false)
  assert.equal(factoryCalls.at(-1)?.id, 'general', 'default open lands on general rather than hidden account')
  assert.ok(h.getModalLayerCalls() > 0, 'KodeSettingsPanel registers useModalLayer')

  // Web mode includes remote-connection (9 items total) and English group titles switch cleanly.
  h.locale.setLocale('en')
  tree = renderShell({ includeAccount: true, includeRemote: true })
  const enGroups = findAll(tree, n => n.props?.['data-settings-group'])
  assert.deepEqual(
    enGroups.map(g => visibleText(findAll(g, n => n.props?.className === 'kode-settings-rail-group-label')[0]).trim()),
    ['General', 'Workflow', 'Extensions'],
  )
  assert.deepEqual(
    findAll(tree, n => n.props?.['data-settings-section']).map(n => n.props['data-settings-section']),
    ['general', 'kode-personalization', 'kode-account', 'kode-agents', 'kode-collab', 'kode-memory', 'kode-sessions', 'plugins', 'remote-connection'],
    'web rail renders exact 9 items in 3 groups',
  )
  h.locale.setLocale('zh')

  // 2. Deep-link interception: balance notice calls openSection('account') -> routes to Agents -> DeepSeek Harness Account tab.
  factoryCalls.length = 0
  h.shellActions.openSection('account')
  tree = renderShell({ includeAccount: true })
  assert.equal(h.getStoreState().activeId, 'kode-agents', 'activeId normalized to kode-agents')
  const dshSubAccount = findAll(tree, n => n.props?.['data-kode-dsh-sub'])[0]
  assert.ok(dshSubAccount, 'drills down into DeepSeek Harness sub-settings')
  assert.equal(dshSubAccount.props['data-kode-dsh-sub'], 'account')
  assert.ok(findAll(tree, n => n.props?.['data-kode-dsh-breadcrumb'] === 'true').length === 1, 'renders breadcrumb back to Agent 与模型')
  const activeNavBtn = findAll(tree, n => n.props?.['data-settings-section'] === 'kode-agents')[0]
  assert.equal(activeNavBtn.props['aria-current'], 'true', 'left rail highlights kode-agents while in DSH drill-down')
  assert.deepEqual(factoryCalls.at(-1), { name: 'settings.section.view', id: 'account' }, 'safely renders native account via Factory outside settings.section.view')

  // 3. Switch tab inside DSH drill-down to 'models' -> safely renders native models via Factory with zero SlotOwnershipError.
  const subtabsCtrl = findAll(tree, n => n.type === 'SegmentedControl' && n.props?.id === 'kode-dsh-sub')[0]
  assert.ok(subtabsCtrl, 'renders DSH SegmentedControl for DeepSeek Harness subtabs')
  assert.equal(subtabsCtrl.props.value, 'account')
  const accountPanel = findAll(tree, n => n.props?.role === 'tabpanel')[0]
  assert.equal(accountPanel?.props?.id, 'kode-dsh-sub-account-panel', 'tabpanel id matches SegmentedControl aria-controls')
  assert.equal(accountPanel?.props?.['aria-labelledby'], 'kode-dsh-sub-account', 'tabpanel aria-labelledby matches SegmentedControl tab id')
  subtabsCtrl.props.onChange('models')
  tree = renderShell({ includeAccount: true })
  assert.equal(findAll(tree, n => n.props?.['data-kode-dsh-sub'])[0].props['data-kode-dsh-sub'], 'models')
  const modelsPanel = findAll(tree, n => n.props?.role === 'tabpanel')[0]
  assert.equal(modelsPanel?.props?.id, 'kode-dsh-sub-models-panel', 'tabpanel id updates with active tab')
  assert.equal(modelsPanel?.props?.['aria-labelledby'], 'kode-dsh-sub-models', 'tabpanel aria-labelledby updates with active tab')
  assert.deepEqual(factoryCalls.at(-1), { name: 'settings.section.view', id: 'models' })

  // 4. Signed-out DeepSeek state (upstream unregistered 'account'): Account tab renders sign-in fallback card calling ctx.accountSignIn.open().
  const subtabsModels = findAll(tree, n => n.type === 'SegmentedControl' && n.props?.id === 'kode-dsh-sub')[0]
  subtabsModels.props.onChange('account')
  factoryCalls.length = 0
  tree = renderShell({ includeAccount: false })
  const fallbackCard = findAll(tree, n => n.props?.['data-dsh-account-fallback'] === 'signed-out')[0]
  assert.ok(fallbackCard, 'renders graceful signed-out fallback card when account slot is unregistered')
  assert.equal(factoryCalls.length, 0, 'does not call settings.section.view for unregistered account')
  const signInBtn = findAll(fallbackCard, n => n.props?.['data-dsh-signin-action'] === 'open')[0]
  assert.ok(signInBtn, 'renders sign-in CTA when ctx.accountSignIn.open is available')
  signInBtn.props.onClick()
  assert.equal(signInOpened, 1, 'sign-in button invokes ctx.accountSignIn.open()')

  // 5. Unavailable accountSignIn service: honest degraded guidance + jump to models tab.
  h.ctx.accountSignIn = undefined
  tree = renderShell({ includeAccount: false })
  assert.ok(findAll(tree, n => n.props?.['data-dsh-signin-unavailable'] === 'true').length === 1, 'shows honest unavailable message when accountSignIn is missing')
  const goModelsBtn = findAll(tree, n => n.type === 'Button' && visibleText(n).includes('前往模型配置'))[0]
  assert.ok(goModelsBtn)
  goModelsBtn.props.onClick()
  tree = renderShell({ includeAccount: false })
  assert.equal(findAll(tree, n => n.props?.['data-kode-dsh-sub'])[0].props['data-kode-dsh-sub'], 'models')

  // 6. Clicking back breadcrumb exits DSH sub-settings back to kode-agents.
  const backBtn = findAll(tree, n => n.props?.className === 'kode-settings-back-btn')[0]
  backBtn.props.onClick()
  tree = renderShell({ includeAccount: false })
  assert.equal(findAll(tree, n => n.props?.['data-kode-dsh-sub']).length, 0, 'exited DSH drill-down')
  assert.deepEqual(factoryCalls.at(-1), { name: 'settings.section.view', id: 'kode-agents' })

  // 7. Deep-link openSection('models') from DeepSeek Harness row re-enters DSH sub-settings on models tab.
  h.shellActions.openSection('models')
  tree = renderShell({ includeAccount: false })
  assert.equal(findAll(tree, n => n.props?.['data-kode-dsh-sub'])[0].props['data-kode-dsh-sub'], 'models')
  assert.deepEqual(factoryCalls.at(-1), { name: 'settings.section.view', id: 'models' })

  for (const d of h.disposers) d()
})

test('Chromium visual layout: Settings IA V2 left rail has zero overflow/truncation in dark/light & zh/en and drill-down tabs switch cleanly', async t => {
  const chrome = resolveChrome()
  if (!chrome) { t.skip('headless Chrome unavailable'); return }
  const stylesSrc = readSection('styles.js')
  const cssStart = stylesSrc.indexOf('style.textContent = `')
  const cssEnd = stylesSrc.lastIndexOf('`')
  const css = stylesSrc.slice(cssStart + 'style.textContent = `'.length, cssEnd)
  const table = await readTable()
  const dicts = dictionaries(table)

  const dir = await mkdtemp(join(tmpdir(), 'kode-settings-ia-v2-'))
  try {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>
      :root{--dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-2:#ffffff;--dsw-alias-settings-card-fill:#f7f9fc;--dsw-alias-bg-module-platform:#f2f5fa;--dsw-alias-interactive-bg-hover:rgba(15,23,42,.05);--dsw-specific-sidebar-nav-item-active:#ebeef4;--dsw-alias-label-primary:#141926;--dsw-alias-label-secondary:#4a556c;--dsw-alias-label-tertiary:#75829b;--dsw-alias-border-l2:rgba(15,23,42,.10);--dsw-alias-settings-card-stroke:rgba(15,23,42,.09);--dsw-alias-bg-mask-1:rgba(0,0,0,.24);--dsw-radius-panel:18px;--dsw-radius-md:10px;--dsw-radius-sm:6px;--dsw-radius-xl:14px;--dsw-elevation-prominent:0 20px 50px rgba(16,28,53,.14);--dsw-alias-state-business-primary:#3b71e8}
      body[data-ds-dark-theme]{--dsw-alias-bg-base:#131722;--dsw-alias-bg-layer-2:#161b27;--dsw-alias-settings-card-fill:#1a2030;--dsw-alias-bg-module-platform:#131824;--dsw-alias-interactive-bg-hover:rgba(255,255,255,.06);--dsw-specific-sidebar-nav-item-active:rgba(255,255,255,.095);--dsw-alias-label-primary:#eef2f9;--dsw-alias-label-secondary:#9ea8be;--dsw-alias-label-tertiary:#6f7a94;--dsw-alias-border-l2:rgba(255,255,255,.10);--dsw-alias-settings-card-stroke:rgba(255,255,255,.09);--dsw-alias-bg-mask-1:rgba(0,0,0,.48);--dsw-alias-state-business-primary:#5596ff}
      body{margin:0;font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Segoe UI",sans-serif;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
      ${css}
    </style></head><body><div id="mount"></div><pre id="report"></pre><script>
      const DICTS = ${JSON.stringify({ zh: dicts.zh, en: dicts.en })};
      const iconSvg = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3"><circle cx="8" cy="8" r="5.5"/></svg>';
      function renderPanel({ theme, lang, web, dshTab }) {
        document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
        const tr = key => (lang === 'en' ? (DICTS.en[key] || key) : key.replace(/（[^（）]+）$/, ''));
        const groups = [
          { id: 'general', label: tr('基础（设置分组）'), items: [
            { id: 'general', label: lang === 'en' ? 'General' : '通用设置' },
            { id: 'kode-personalization', label: tr('个性化') },
            { id: 'kode-account', label: tr('设备与账号') },
          ]},
          { id: 'workflow', label: tr('工作流（设置分组）'), items: [
            { id: 'kode-agents', label: tr('Agent 与模型'), active: true },
            { id: 'kode-collab', label: tr('委派') },
            { id: 'kode-memory', label: tr('记忆') },
            { id: 'kode-sessions', label: tr('会话与 Worktree') },
          ]},
          { id: 'extensions', label: tr('扩展（设置分组）'), items: [
            { id: 'plugins', label: lang === 'en' ? 'Plugins' : '插件管理', ext: true },
            ...(web ? [{ id: 'remote-connection', label: lang === 'en' ? 'Remote connection' : '远程连接' }] : []),
          ]},
        ];
        document.getElementById('mount').innerHTML = \`
          <div class="kode-settings-overlay">
            <div class="kode-settings-mask"></div>
            <div class="kode-settings-panel" role="dialog">
              <div class="kode-settings-nav-title">\${lang === 'en' ? 'Settings' : '设置'}</div>
              <nav class="kode-settings-rail"><div class="kode-settings-rail-list">
                \${groups.map(g => \`<div class="kode-settings-rail-group" data-settings-group="\${g.id}">
                  <div class="kode-settings-rail-group-label">\${g.label}</div>
                  \${g.items.map(it => \`<button type="button" class="kode-settings-rail-cell\${it.active ? ' is-active' : ''}" data-settings-section="\${it.id}">
                    <span class="kode-settings-rail-icon">\${iconSvg}</span>
                    <span class="kode-settings-rail-label">\${it.label}</span>
                    \${it.ext ? '<span class="kode-settings-rail-ext">↗</span>' : ''}
                  </button>\`).join('')}
                </div>\`).join('')}
              </div></nav>
              <div class="kode-settings-shell-header">
                <div class="kode-settings-breadcrumb">
                  <button type="button" class="kode-settings-back-btn">‹ <span>\${tr('Agent 与模型')}</span></button>
                  <span class="kode-settings-crumb-sep">/</span>
                  <span class="kode-settings-crumb-current">DeepSeek Harness</span>
                </div>
                <div class="kode-settings-shell-actions"></div>
                <button type="button" class="kode-settings-shell-close">✕</button>
              </div>
              <div class="kode-settings-shell-options">
                <div class="kode-settings-dsh-sub" data-kode-dsh-sub="\${dshTab}">
                  <div class="kode-settings-dsh-head">
                    <div class="kode-settings-dsh-head-copy">
                      <h2 class="kode-settings-section-title">DeepSeek Harness</h2>
                      <p class="kode-config-note">\${tr('管理 DeepSeek Harness 内置模型提供商、API Key 与 DeepSeek 账号余额。')}</p>
                    </div>
                    <div class="kode-settings-subtabs" role="tablist">
                      <button type="button" role="tab" class="kode-settings-subtab" aria-selected="\${dshTab === 'models'}">\${lang === 'en' ? 'Models' : '模型'}</button>
                      <button type="button" role="tab" class="kode-settings-subtab" aria-selected="\${dshTab === 'account'}">\${lang === 'en' ? 'Account' : '账号与余额'}</button>
                    </div>
                  </div>
                  <div class="kode-settings-dsh-body">
                    <div class="kode-settings-card kode-settings-card-padded kode-settings-dsh-signin-card">
                      <span class="kode-settings-tag" data-tone="warning">\${tr('尚未登录 DeepSeek 账号')}</span>
                      <strong class="kode-settings-dsh-signin-title">\${tr('登录后可在此查看余额并免配 API Key 使用 DeepSeek 官方模型。')}</strong>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>\`;
        const railList = document.querySelector('.kode-settings-rail-list');
        const labels = [...document.querySelectorAll('.kode-settings-rail-label')].map(el => ({
          text: el.textContent,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          truncated: el.scrollWidth > el.clientWidth,
        }));
        const subtabs = [...document.querySelectorAll('.kode-settings-subtab')].map(el => ({
          text: el.textContent,
          selected: el.getAttribute('aria-selected'),
          lines: Math.round(el.getBoundingClientRect().height),
        }));
        return {
          theme, lang, web, dshTab,
          railScrollOverflow: railList.scrollHeight - railList.clientHeight,
          itemCount: labels.length,
          truncatedLabels: labels.filter(l => l.truncated),
          panelBg: getComputedStyle(document.querySelector('.kode-settings-panel')).backgroundColor,
          groupLabelFontSize: getComputedStyle(document.querySelector('.kode-settings-rail-group-label')).fontSize,
          subtabs,
        };
      }
      const results = [];
      for (const theme of ['dark', 'light']) {
        for (const lang of ['zh', 'en']) {
          for (const web of [false, true]) {
            results.push(renderPanel({ theme, lang, web, dshTab: web ? 'account' : 'models' }));
          }
        }
      }
      document.getElementById('report').textContent = JSON.stringify(results);
    </script></body></html>`
    const file = join(dir, 'settings-ia-v2.html')
    await writeFile(file, html)
    const dom = execFileSync(chrome, [...headlessArgs, '--no-sandbox', `--user-data-dir=${join(dir, 'chrome-profile')}`, '--window-size=1280,900', '--dump-dom', `file://${file}`], {
      encoding: 'utf8',
      timeout: 30000,
      maxBuffer: 16 * 1024 * 1024,
    })
    const match = dom.match(/<pre id="report">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome produced layout report')
    const results = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
    assert.equal(results.length, 8)
    for (const row of results) {
      assert.equal(row.itemCount, row.web ? 9 : 8, `${row.theme}/${row.lang}/web=${row.web} item count`)
      assert.ok(row.railScrollOverflow <= 0, `${row.theme}/${row.lang}/web=${row.web} rail zero vertical scroll (overflow=${row.railScrollOverflow})`)
      assert.deepEqual(row.truncatedLabels, [], `${row.theme}/${row.lang}/web=${row.web} zero truncated nav labels`)
      assert.equal(row.groupLabelFontSize, '11px', 'group heading is 11px')
      assert.equal(row.subtabs.length, 2)
      assert.equal(row.subtabs.filter(s => s.selected === 'true').length, 1)
    }
    const darkBg = results.find(r => r.theme === 'dark').panelBg
    const lightBg = results.find(r => r.theme === 'light').panelBg
    assert.notEqual(darkBg, lightBg, 'dark and light themes resolve distinct panel surfaces')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
