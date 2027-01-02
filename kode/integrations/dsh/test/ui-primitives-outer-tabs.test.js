import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const agentClientDir = fileURLToPath(new URL('../src/agent-client', import.meta.url))

function createRenderer() {
  let slots = []
  let cursor = 0
  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(child => child !== null && child !== undefined && child !== false),
    }),
    useState: initial => {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], next => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useEffect: () => {},
    useRef: value => {
      const idx = cursor++
      return (slots[idx] ??= { current: value })
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'pr4-id',
    useSyncExternalStore: (_sub, get) => get(),
  }
  const h = (type, props, ...children) => react.createElement(type, props, ...children)
  const expand = node => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand).filter(item => item != null)
    if (node.type === react.Fragment) return (node.children ?? []).map(expand).filter(item => item != null)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap(child => {
        const res = expand(child)
        return Array.isArray(res) ? res : (res != null ? [res] : [])
      }),
    }
  }
  return {
    react,
    h,
    expand,
    reset() { cursor = 0 },
    clear() { slots = []; cursor = 0 },
  }
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

const hasClass = (node, token) => String(node?.props?.className ?? '').split(/\s+/).includes(token)

function loadOuterTabModules(overrides = {}) {
  const renderer = createRenderer()
  const { react, h } = renderer
  const mockIcon = name => function MockIcon(props) {
    return h('svg', { 'data-icon': name, ...props })
  }
  const DshTag = function Tag({ tone = 'outline', className, children }) {
    return h('span', { 'data-dsh-primitive': 'Tag', 'data-tone': tone, className }, children)
  }
  const DshSegmentedControl = function SegmentedControl({ id, label, value, options, disabled, className, onChange }) {
    return h('div', {
      'data-dsh-primitive': 'SegmentedControl',
      id,
      role: 'tablist',
      'aria-label': label,
      'data-value': value,
      className,
    }, ...(options ?? []).map(opt => h('button', {
      key: opt.value,
      id: `${id}-${opt.value}`,
      type: 'button',
      role: 'tab',
      'aria-selected': opt.value === value,
      'aria-controls': `${id}-${opt.value}-panel`,
      disabled: Boolean(disabled || opt.disabled),
      onClick: () => { if (opt.value !== value) onChange?.(opt.value) },
    }, opt.label)))
  }
  const DshButton = function Button({ variant = 'ghost', size = 'md', icon, className, children, ...rest }) {
    return h('button', {
      'data-dsh-primitive': 'Button',
      'data-variant': variant,
      'data-btn-size': size,
      className,
      ...rest,
    }, icon, children)
  }
  const DshTooltip = function Tooltip({ label, children }) {
    if (children && typeof children === 'object') {
      return { ...children, props: { ...(children.props ?? {}), 'data-tooltip-label': label } }
    }
    return children
  }
  const DshPill = function Pill({ active = false, className, children, onClick, ...rest }) {
    return h('button', {
      type: 'button',
      'data-dsh-primitive': 'Pill',
      'data-active': active ? 'true' : 'false',
      className,
      onClick,
      ...rest,
    }, children)
  }
  const DshInput = function Input({ icon, className, ...rest }) {
    return h('span', { 'data-dsh-primitive': 'Input', className: `dsh-input-wrap${className ? ` ${className}` : ''}` },
      icon != null && h('span', { className: 'dsh-input-icon' }, icon),
      h('input', { className: 'dsh-input-el', ...rest }))
  }
  const DshCheckbox = function Checkbox({ checked, onChange, label, disabled = false, title, className }) {
    return h('label', { 'data-dsh-primitive': 'Checkbox', className: `dsh-checkbox${className ? ` ${className}` : ''}`, title },
      h('input', { type: 'checkbox', checked: Boolean(checked), disabled: Boolean(disabled), onChange: e => onChange?.(Boolean(e?.target?.checked)) }),
      h('span', null, label))
  }
  const DshSwitch = function Switch({ checked, onChange, label, disabled = false, className }) {
    return h('button', { type: 'button', role: 'switch', 'aria-checked': Boolean(checked), 'aria-label': label, disabled: Boolean(disabled), className, onClick: () => onChange?.(!checked) })
  }
  const DshMenu = function Menu({ anchor }) {
    return h('div', { 'data-dsh-primitive': 'Menu' }, anchor)
  }

  let watchesState = overrides.watchesState ?? { data: { watches: [], runs: [], tasks: [], unseen: {} }, error: '' }
  const watchActCalls = []
  const botsCalls = []
  const taskActCalls = []

  const scope = {
    React: react,
    h,
    useState: react.useState,
    useEffect: react.useEffect,
    useRef: react.useRef,
    useMemo: react.useMemo,
    useCallback: react.useCallback,
    useSyncExternalStore: react.useSyncExternalStore,
    kodeT: (key, params) => (params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key),
    kodeDshPrimitives: Object.freeze({
      Tag: DshTag,
      SegmentedControl: DshSegmentedControl,
      Pill: DshPill,
      Input: DshInput,
      Checkbox: DshCheckbox,
      Switch: DshSwitch,
    }),
    Tag: DshTag,
    SegmentedControl: DshSegmentedControl,
    Pill: DshPill,
    Button: DshButton,
    Tooltip: DshTooltip,
    Input: DshInput,
    Checkbox: DshCheckbox,
    Switch: DshSwitch,
    Menu: DshMenu,
    IconWarningOutlineRegular: mockIcon('warning'),
    IconInfoOutlineRegular: mockIcon('info'),
    IconCheckCircleOutlineRegular: mockIcon('check-circle'),
    IconCheckOutlineRegular: mockIcon('check'),
    IconLoadingOutlineRegular: mockIcon('loading'),
    IconSearchOutlineRegular: mockIcon('search'),
    IconCloseOutlineRegular: mockIcon('close'),
    IconChevronDownOutlineRegular: mockIcon('chevron-down'),
    IconClockOutlineRegular: mockIcon('clock'),
    IconPlusOutlineRegular: mockIcon('plus'),
    BotAvatar: ({ bot, size }) => h('span', { 'data-bot-avatar': bot?.id, 'data-size': size }),
    WorkspaceAccessDetails: ({ task }) => h('div', { 'data-workspace-access': task?.id }),
    LoadingStatus: ({ label }) => h('div', { 'data-loading-status': label }),
    SkeletonBar: ({ width }) => h('span', { 'data-skeleton-bar': width }),
    TASK_STATUS_OPTIONS: [
      { value: 'needs_user', label: '待你处理' },
      { value: 'in_progress', label: '进行中' },
      { value: 'waiting', label: '等待中' },
      { value: 'done', label: '已完成' },
    ],
    pendingBadges: { question: true, approval: true, 'plan-review': true },
    botsSnapshot: { data: { workspaces: [] } },
    shortTime: v => `t:${v}`,
    fetchHost: async () => ({ ok: true, json: async () => ({}) }),
    parseHostJson: async r => r.json(),
    openPeerSession: async () => {},
    botsCall: async body => { botsCalls.push(body); return { bots: [] } },
    publishBots: () => {},
    taskAct: async body => { taskActCalls.push(body); return {} },
    navigator: { clipboard: { writeText: async () => {} } },
    window: { location: { origin: 'http://127.0.0.1:4123' } },
    setTimeout: fn => { fn(); return 0 },
    clearTimeout: () => {},
    ...overrides.scope,
  }

  const body = `
    ${readSection('ui-primitives.js')}
    ${readSection('agent-controls.js')}
    ${readSection('bot-status.js')}
    ${readSection('bot-watches.js')}
    ${readSection('bot-connectors.js')}
    ${readSection('bot-board.js')}
    return {
      KodeTag, KodeSegmentedChoice, KodeInlineAlert, KodeBanner,
      KodeInlineConfirm, KodeIconButton, KodeFilterChips, KodeEmptyState,
      KodeSearchInput, KodeTextarea,
      WatchEditor, RunRow, BotWatches, watchSpec, watchDraft, routineDraft,
      BotConnectorChips, BotConnectorEditor, WeComMembers, BotConnectorsPanel,
      PartnerBoardAvatarStrip, KanbanCard, BotsKanbanBoard,
      publishWatches,
      setMockWatchAct(fn) { watchAct = fn },
      setMockWatchesCall(fn) { watchesCall = fn },
    }
  `
  const keys = Object.keys(scope)
  const mod = new Function(...keys, body)(...keys.map(k => scope[k]))
  mod.publishWatches(watchesState)
  mod.setMockWatchAct(async body => { watchActCalls.push(body); return watchesState.data })
  mod.setMockWatchesCall(async () => watchesState.data)

  return {
    ...mod,
    renderer,
    watchActCalls,
    botsCalls,
    taskActCalls,
    setWatchesState(next) {
      watchesState = next
      mod.publishWatches(next)
    },
    render(fn) {
      renderer.reset()
      return renderer.expand(fn())
    },
  }
}

test('source hygiene: outer tab modules eliminate raw inputs, checkboxes, alerts, confirms, and search boxes', () => {
  const connectors = readFileSync(join(agentClientDir, 'bot-connectors.js'), 'utf8')
  const watches = readFileSync(join(agentClientDir, 'bot-watches.js'), 'utf8')
  const board = readFileSync(join(agentClientDir, 'bot-board.js'), 'utf8')

  for (const [name, src] of [['bot-connectors.js', connectors], ['bot-watches.js', watches], ['bot-board.js', board]]) {
    assert.doesNotMatch(src, /h\('input'/, `${name} has zero raw h('input') calls`)
    assert.doesNotMatch(src, /h\('textarea'/, `${name} has zero raw h('textarea') calls`)
    assert.doesNotMatch(src, /h\(Failure\b/, `${name} replaces legacy Failure with KodeInlineAlert`)
    assert.doesNotMatch(src, /kode-inline-confirm\b/, `${name} replaces legacy .kode-inline-confirm with KodeInlineConfirm`)
    assert.doesNotMatch(src, /kode-banner-chip\b/, `${name} replaces hand-rolled .kode-banner-chip`)
    assert.doesNotMatch(src, /kode-kanban-search'\b/, `${name} replaces hand-rolled .kode-kanban-search with KodeSearchInput`)
  }
  assert.doesNotMatch(watches, /kode-wt-confirm-bar/, 'bot-watches.js uses KodeInlineConfirm instead of legacy .kode-wt-confirm-bar')
  assert.doesNotMatch(board, /kode-kanban-pill/, 'bot-board.js uses KodeTag instead of legacy .kode-kanban-pill')
  assert.doesNotMatch(connectors, /kode-connector-status/, 'bot-connectors.js uses KodeTag instead of legacy .kode-connector-status')
})

test('bot-connectors.js: BotConnectorEditor uses DSH Input/Checkbox/KodeTextarea/KodeBanner/KodeInlineAlert and preserves exact payloads', async () => {
  const ctx = loadOuterTabModules()
  const bot = { id: 'b1', name: '值班伙伴', workspaces: ['/work/app'] }
  const data = {
    workspaces: [{ path: '/work/app', title: 'App' }],
    connector_env: {
      github: { authenticated: true, account: 'octo' },
      tapd: { configured: false },
    },
    mcp_app_catalog: [],
  }

  // 1. WeCom new bot binding payload parity
  {
    ctx.renderer.clear()
    const saved = []
    const render = () => ctx.render(() => ctx.renderer.h(ctx.BotConnectorEditor, {
      type: 'wecom',
      bot,
      data,
      busy: false,
      error: '示例错误',
      onSave: c => saved.push(c),
      onCancel: () => {},
    }))
    let tree = render()
    assert.ok(findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Input').length >= 4, 'WeCom editor renders DSH Inputs')
    assert.equal(findAll(tree, n => hasClass(n, 'kode-ui-banner')).length, 1, 'WeCom editor renders KodeBanner')
    assert.equal(findAll(tree, n => hasClass(n, 'kode-ui-alert--error')).length, 1, 'WeCom editor renders KodeInlineAlert for error')
    assert.equal(findAll(tree, n => n.type === 'textarea' && hasClass(n, 'kode-textarea')).length, 1, 'WeCom editor renders KodeTextarea')

    const inputs = findAll(tree, n => n.type === 'input')
    inputs[1].props.onChange({ target: { value: ' aib_bot_1 ' } })
    inputs[2].props.onChange({ target: { value: ' sec_123 ' } })
    inputs[3].props.onChange({ target: { value: 'alice, bob' } })
    tree = render()
    findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.equal(saved.length, 1)
    assert.deepEqual(saved[0], {
      type: 'wecom',
      name: '企业微信',
      enabled: true,
      config: {
        bot_id: 'aib_bot_1',
        secret: 'sec_123',
        allowed_senders: 'alice, bob',
        instructions: '',
        permission: 'default',
      },
    })
  }

  // 2. GitHub Checkbox + payload parity
  {
    ctx.renderer.clear()
    const saved = []
    const render = () => ctx.render(() => ctx.renderer.h(ctx.BotConnectorEditor, {
      type: 'github',
      bot,
      data,
      busy: false,
      onSave: c => saved.push(c),
      onCancel: () => {},
    }))
    let tree = render()
    const checks = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Checkbox')
    assert.equal(checks.length, 1, 'GitHub editor uses DSH Checkbox for watch_commits')
    checks[0].children[0].props.onChange({ target: { checked: false } })
    tree = render()
    findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.equal(saved[0].config.watch_commits, false)
    assert.equal(saved[0].config.workspace, '/work/app')
  }

  // 3. Google 3 Checkboxes + TAPD Checkbox
  {
    ctx.renderer.clear()
    const saved = []
    const render = () => ctx.render(() => ctx.renderer.h(ctx.BotConnectorEditor, {
      type: 'google',
      bot,
      data,
      busy: false,
      onSave: c => saved.push(c),
      onCancel: () => {},
    }))
    let tree = render()
    const checks = findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Checkbox')
    assert.equal(checks.length, 3, 'Google editor uses 3 DSH Checkboxes')
    // Toggle Drive on
    checks[2].children[0].props.onChange({ target: { checked: true } })
    tree = render()
    findAll(tree, n => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
    assert.deepEqual(saved[0].config.services, ['gmail', 'calendar', 'drive'])
  }

  // 4. BotConnectorsPanel uses KodeFilterChips, KodeSearchInput, KodeTag, KodeEmptyState
  {
    ctx.renderer.clear()
    const panelBot = {
      id: 'b1',
      name: '值班伙伴',
      connectors: [{ id: 'c1', type: 'webhook', name: 'CI Hook', enabled: true, webhook_path: '/hook/c1', secret: 'abcdef1234567890' }],
    }
    const render = () => ctx.render(() => ctx.renderer.h(ctx.BotConnectorsPanel, { bot: panelBot, data }))
    let tree = render()
    const filterGroup = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-filter-chips'))[0]
    assert.ok(filterGroup, 'BotConnectorsPanel renders KodeFilterChips')
    assert.equal(filterGroup.props.role, 'group')
    assert.ok(findAll(filterGroup, n => n.props?.['data-dsh-primitive'] === 'Pill').length >= 8)

    const searchInput = findAll(tree, n => n.type === 'input' && n.props?.type === 'search')[0]
    assert.ok(searchInput, 'BotConnectorsPanel renders KodeSearchInput')
    searchInput.props.onChange({ target: { value: 'zzzz-no-match' } })
    tree = render()
    const empty = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-empty'))[0]
    assert.ok(empty, 'BotConnectorsPanel renders KodeEmptyState when catalog search matches nothing')
    // Click Clear button resets search
    const clearBtn = findAll(empty, n => n.type === 'button' && textOf(n).trim() === '清除')[0]
    assert.ok(clearBtn)
    clearBtn.props.onClick()
    tree = render()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-empty')).length, 0)
  }
})

test('bot-watches.js: WatchEditor, RunRow, and BotWatches unify segmented/search/tags/confirm/empty/alerts without regressions', async () => {
  const watches = [
    { id: 'w1', bot: 'b1', enabled: true, spec: { name: '每日站会', on: { topic: 'schedule', match: { cron: '0 9 * * 1-5' } }, do: '写站会' } },
    { id: 'w2', bot: 'b1', enabled: false, spec: { name: '代码巡检', on: { topic: 'git.commit', match: { workspace: '/repo' } }, do: '查提交' } },
  ]
  const runs = [
    { id: 'r1', bot: 'b1', watch_id: 'w1', status: 'failed', started: Date.now(), finished: true, seen: false, error: '连接超时' },
  ]
  const ctx = loadOuterTabModules({ watchesState: { data: { watches, runs, tasks: [], unseen: {} }, error: '' } })

  // 1. WatchEditor uses Input, KodeTextarea, Checkbox, KodeSegmentedChoice, KodeInlineAlert
  {
    ctx.renderer.clear()
    let draft = ctx.routineDraft({ id: 'standup', name: '每日站会', cron: '0 9 * * 1-5', instructions: '写站会' })
    const renderEd = () => ctx.render(() => ctx.renderer.h(ctx.WatchEditor, {
      draft,
      workspaces: [{ path: '/repo', title: 'Repo' }],
      busy: false,
      onChange: next => { draft = next },
      onSave: () => {},
      onCancel: () => {},
    }))
    const edTree = renderEd()
    assert.ok(findAll(edTree, n => n.props?.['data-dsh-primitive'] === 'Input').length >= 3)
    assert.equal(findAll(edTree, n => n.type === 'textarea' && String(n.props?.className ?? '').includes('kode-textarea')).length, 1)
    assert.equal(findAll(edTree, n => n.props?.['data-dsh-primitive'] === 'Checkbox').length, 1)
    assert.equal(findAll(edTree, n => n.props?.['data-dsh-primitive'] === 'SegmentedControl').length, 1)
    assert.equal(findAll(edTree, n => String(n.props?.className ?? '').includes('kode-ui-alert--info')).length, 1)
    // Toggle permission via SegmentedControl
    const acceptTab = findAll(edTree, n => n.props?.role === 'tab' && textOf(n).includes('可以改文件'))[0]
    assert.ok(acceptTab)
    acceptTab.props.onClick()
    assert.equal(draft.permission, 'acceptEdits')
    // Toggle report_to_main via Checkbox
    findAll(edTree, n => n.props?.['data-dsh-primitive'] === 'Checkbox')[0].children[0].props.onChange({ target: { checked: false } })
    assert.equal(draft.report_to_main, false)
  }

  // 2. RunRow uses KodeTag for status + new badge and KodeInlineAlert for error
  {
    ctx.renderer.clear()
    const runTree = ctx.render(() => ctx.renderer.h(ctx.RunRow, { run: runs[0], watch: watches[0], ui: () => null }))
    const tags = findAll(runTree, n => String(n.props?.className ?? '').includes('kode-ui-tag'))
    assert.ok(tags.some(t => t.props['data-kode-tone'] === 'danger' && textOf(t) === '没完成'))
    assert.ok(tags.some(t => t.props['data-kode-tone'] === 'danger' && textOf(t) === '新'))
    // Expand run row to see error alert
    findAll(runTree, n => n.props?.className === 'kode-run-head')[0].props.onClick()
    const openTree = ctx.render(() => ctx.renderer.h(ctx.RunRow, { run: runs[0], watch: watches[0], ui: () => null }))
    const errAlert = findAll(openTree, n => String(n.props?.className ?? '').includes('kode-ui-alert--error'))[0]
    assert.ok(errAlert && textOf(errAlert).includes('连接超时'))
  }

  // 3. BotWatches filter segmented + search + inline confirm + loading/empty states
  {
    ctx.renderer.clear()
    const bot = { id: 'b1', name: 'Alpha', connectors: [] }
    const render = () => ctx.render(() => ctx.renderer.h(ctx.BotWatches, { bot, workspaces: [], ui: () => null }))
    let tree = render()
    assert.equal(findAll(tree, n => String(n.props?.className ?? '').includes('kode-watch-row')).length, 2)

    // Filter to paused via KodeSegmentedChoice
    const pausedTab = findAll(tree, n => n.props?.role === 'tab' && textOf(n).trim() === '已暂停')[0]
    assert.ok(pausedTab)
    pausedTab.props.onClick()
    tree = render()
    const rows = findAll(tree, n => String(n.props?.className ?? '').includes('kode-watch-row'))
    assert.equal(rows.length, 1)
    assert.match(textOf(rows[0]), /代码巡检/)
    assert.ok(findAll(rows[0], n => String(n.props?.className ?? '').includes('kode-ui-tag') && textOf(n) === '已暂停').length === 1)

    // Search miss -> KodeEmptyState with Clear
    findAll(tree, n => n.type === 'input' && n.props?.type === 'search')[0].props.onChange({ target: { value: 'no-such-watch' } })
    tree = render()
    assert.equal(findAll(tree, n => hasClass(n, 'kode-ui-empty')).length, 1)
    findAll(tree, n => n.type === 'button' && textOf(n).trim() === '清除')[0].props.onClick()
    tree = render()
    assert.equal(findAll(tree, n => hasClass(n, 'kode-watch-row')).length, 2)

    // Loading state -> KodeEmptyState(loading)
    ctx.setWatchesState({ data: null, error: '' })
    tree = render()
    assert.equal(findAll(tree, n => hasClass(n, 'kode-ui-empty--loading')).length, 1)

    // Load error -> KodeInlineAlert(standalone)
    ctx.setWatchesState({ data: null, error: '网络不可用' })
    tree = render()
    const loadAlert = findAll(tree, n => hasClass(n, 'kode-ui-alert--standalone'))[0]
    assert.ok(loadAlert && textOf(loadAlert).includes('网络不可用'))
  }
})

test('bot-board.js: KanbanCard and BotsKanbanBoard unify tags, filter chips, search, inputs, confirm, icon buttons, and empty states', async () => {
  const tasks = [
    { id: 't1', bot: 'b1', kind: 'task', status: 'in_progress', title: '修复样式', updated: 10 },
    { id: 't2', bot: 'b2', kind: 'plan', status: 'needs_user', title: '发布计划', detail: '执行发布', updated: 20 },
    { id: 't3', bot: 'b1', kind: 'outbound', status: 'needs_user', title: '草稿', payload: { content: '你好', chat_id: 'wr1' }, updated: 15 },
  ]
  const ctx = loadOuterTabModules({ watchesState: { data: { watches: [], runs: [], tasks, unseen: {} }, error: '' } })
  const bots = [{ id: 'b1', name: '伙伴甲' }, { id: 'b2', name: '伙伴乙' }]

  const renderBoard = (props = {}) => ctx.render(() => ctx.renderer.h(ctx.BotsKanbanBoard, {
    data: { bots },
    ui: () => null,
    ...props,
  }))

  let tree = renderBoard()
  // Partner filter uses KodeFilterChips + Pill
  const filterGroup = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-filter-chips'))[0]
  assert.ok(filterGroup && filterGroup.props.role === 'group')
  const pills = findAll(filterGroup, n => n.props?.['data-dsh-primitive'] === 'Pill')
  assert.equal(pills.length, 3, 'All + 2 partner pills')

  // Search uses KodeSearchInput and Add task uses DSH Input
  assert.equal(findAll(tree, n => n.type === 'input' && n.props?.type === 'search').length, 1)
  assert.ok(findAll(tree, n => n.props?.['data-dsh-primitive'] === 'Input').length >= 2)

  // Column counts and status pills use KodeTag
  const tags = findAll(tree, n => String(n.props?.className ?? '').includes('kode-ui-tag'))
  assert.ok(tags.some(t => textOf(t) === '计划待批准' && t.props['data-kode-tone'] === 'warning'))
  assert.ok(tags.some(t => textOf(t).includes('待发送') && t.props['data-kode-tone'] === 'warning'))

  // Empty columns render KodeEmptyState
  assert.equal(findAll(tree, n => hasClass(n, 'kode-ui-empty')).length, 2, 'waiting & done columns render KodeEmptyState')

  // Delete trigger uses KodeIconButton and transitions to KodeInlineConfirm
  const removeBtn = findAll(tree, n => hasClass(n, 'kode-ui-icon-btn') && hasClass(n, 'kode-task-remove'))[0]
  assert.ok(removeBtn)
  removeBtn.props.onClick()
  tree = renderBoard()
  const confirmBox = findAll(tree, n => hasClass(n, 'kode-ui-confirm'))[0]
  assert.ok(confirmBox && confirmBox.props['data-danger'] === 'true')
  findAll(confirmBox, n => n.type === 'button' && textOf(n).trim() === '确认删除')[0].props.onClick()
  assert.deepEqual(ctx.taskActCalls, [{ action: 'task_delete', id: 't1' }])

  // Legacy backend without tasks renders KodeBanner
  ctx.renderer.clear()
  ctx.setWatchesState({ data: { watches: [], runs: [] }, error: '' })
  const legacyTree = renderBoard()
  assert.equal(findAll(legacyTree, n => hasClass(n, 'kode-ui-banner--warning')).length, 1)
})

test('Headless Chrome real CSS regression: zero double-borders on DSH Input inside outer tabs and clean focus/layout across light & dark themes', { skip: !CHROME_PATH }, async t => {
  const stylesJs = readSection('styles.js')
  const start = stylesJs.indexOf('style.textContent = `')
  const end = stylesJs.lastIndexOf('`')
  const bundledCss = stylesJs.slice(start + 'style.textContent = `'.length, end)
  const dshInputCss = `
    .dsh-input-wrap{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 8px;border:0.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-1)}
    .dsh-input-wrap:focus-within{border-color:var(--dsw-alias-state-business-primary)}
    .dsh-input-el{flex:1;min-width:0;border:none;outline:none;background:transparent;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
  `

  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    :root{
      --dsw-radius-xs:4px;--dsw-radius-sm:6px;--dsw-radius-md:8px;--dsw-radius-lg:12px;
      --dsw-alias-bg-base:#ffffff;--dsw-alias-bg-layer-1:#ffffff;--dsw-alias-bg-layer-2:#f8fafc;
      --dsw-alias-bg-module-platform:#f3f4f6;--dsw-alias-interactive-bg-hover:#e5e7eb;
      --dsw-alias-border-l1:#9ca3af;--dsw-alias-border-l2:#d1d5db;--dsw-alias-border-l3:#e5e7eb;--dsw-alias-border-l4:#d1d5db;
      --dsw-alias-label-primary:#111827;--dsw-alias-label-secondary:#4b5563;--dsw-alias-label-tertiary:#6b7280;
      --dsw-alias-state-business-primary:#2563eb;--dsw-alias-state-warn-primary:#d97706;--dsw-alias-state-error-primary:#dc2626;
      --dsw-focus-ring-width:2px;--dsw-focus-ring-color:#2563eb;
    }
    body[data-ds-dark-theme]{
      --dsw-alias-bg-base:#0f172a;--dsw-alias-bg-layer-1:#111827;--dsw-alias-bg-layer-2:#1e293b;
      --dsw-alias-bg-module-platform:#1f2937;--dsw-alias-interactive-bg-hover:#374151;
      --dsw-alias-border-l2:#374151;--dsw-alias-border-l3:#374151;--dsw-alias-border-l4:#4b5563;
      --dsw-alias-label-primary:#f8fafc;--dsw-alias-label-secondary:#cbd5e1;--dsw-alias-label-tertiary:#94a3b8;
    }
    ${bundledCss}
    ${dshInputCss}
  </style></head><body style="padding:20px;max-width:720px">
    <form class="kode-agent-editor kode-connector-editor">
      <label class="kode-connector-field" style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:0;max-width:100%">
        <span style="color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;text-align:left">Bot ID</span>
        <span id="conn-wrap" class="dsh-input-wrap"><input id="conn-input" class="dsh-input-el" value="aib_123" /></span>
      </label>
    </form>
    <form class="kode-agent-editor kode-watch-editor">
      <label class="kode-watch-field" style="display:grid;grid-template-columns:minmax(0,1fr);gap:6px;min-width:0;max-width:100%;margin-bottom:14px">
        <span style="color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;text-align:left">名字</span>
        <span id="watch-wrap" class="dsh-input-wrap"><input id="watch-input" class="dsh-input-el" value="每日站会" /></span>
      </label>
    </form>
    <div id="board-add" class="kode-kanban-add-input" style="display:flex;align-items:center;gap:8px;min-width:0">
      <span style="flex:1 1 auto;min-width:0;display:grid"><span id="board-wrap" class="dsh-input-wrap"><input id="board-input" class="dsh-input-el" value="新任务" /></span></span>
      <button type="submit">添加</button>
    </div>
  </body></html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=720,900'],
    prefix: 'kode-pr4-css-',
  })
  let ws
  t.after(async () => {
    try { ws?.close() } catch {}
    await chrome.close()
  })
  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()
  const pageTarget = targets.find(item => item.type === 'page') ?? targets[0]
  ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  let seq = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const msg = JSON.parse(String(event.data))
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  })
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  const ev = async expression => {
    const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
    return res.result.value
  }
  await cdp('Page.enable')
  await cdp('Emulation.setDeviceMetricsOverride', { width: 720, height: 900, deviceScaleFactor: 1, mobile: false })
  await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

  for (const dark of [false, true]) {
    const snap = await ev(`(() => {
      if (${dark}) document.body.setAttribute('data-ds-dark-theme', 'true');
      else document.body.removeAttribute('data-ds-dark-theme');
      const inspect = (wrapId, inputId) => {
        const w = document.getElementById(wrapId);
        const i = document.getElementById(inputId);
        const ws = getComputedStyle(w);
        const is = getComputedStyle(i);
        const wr = w.getBoundingClientRect();
        const ir = i.getBoundingClientRect();
        return {
          wrapDisplay: ws.display,
          wrapHeight: Math.round(wr.height),
          wrapWidth: Math.round(wr.width),
          inputBorderTop: is.borderTopWidth,
          inputHeight: Math.round(ir.height),
          fitsInsideWrap: ir.height <= wr.height && ir.right <= wr.right + 1,
        };
      };
      return {
        conn: inspect('conn-wrap', 'conn-input'),
        watch: inspect('watch-wrap', 'watch-input'),
        board: inspect('board-wrap', 'board-input'),
      };
    })()`)

    for (const [name, m] of Object.entries(snap)) {
      assert.ok(m.wrapDisplay === 'flex' || m.wrapDisplay === 'inline-flex', `${name} (dark=${dark}): Input wrap stays flex (not blockified to block), got ${m.wrapDisplay}`)
      assert.equal(m.inputBorderTop, '0px', `${name} (dark=${dark}): inner <input> has zero border (no double-border clobber)`)
      assert.ok(m.wrapWidth >= 400, `${name} (dark=${dark}): Input stretches to container width (${m.wrapWidth}px)`)
      assert.equal(m.fitsInsideWrap, true, `${name} (dark=${dark}): inner <input> fits cleanly inside 32px Input wrap`)
    }
  }
})
