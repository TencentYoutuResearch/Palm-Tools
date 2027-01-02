import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readSection('styles.js')
const uiPrimitivesSource = readSection('ui-primitives.js')
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const agentClientDir = fileURLToPath(new URL('../src/agent-client/', import.meta.url))

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key

function visibleText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join(' ')
  if (typeof node === 'object') return visibleText(node.children)
  return ''
}

function collectNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  if (node.props?.footer) collectNodes(node.props.footer, predicate, out)
  if (node.props?.anchor) collectNodes(node.props.anchor, predicate, out)
  collectNodes(node.children, predicate, out)
  return out
}

const plain = value => JSON.parse(JSON.stringify(value))

function createStateHooks() {
  const slots = []
  let cursor = 0
  return {
    reset() { cursor = 0 },
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], next => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useRef(initial) {
      const idx = cursor++
      return (slots[idx] ??= { current: initial })
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useEffect() {},
  }
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0, 'styles.js defines style.textContent template literal')
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

test('DSH client source has zero native confirm(...) calls remaining', () => {
  const files = readdirSync(agentClientDir).filter(name => name.endsWith('.js'))
  const hits = []
  for (const file of files) {
    const raw = readFileSync(join(agentClientDir, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/[^\n]*/g, '')
    if (/(?:^|[^.\w$])confirm\s*\(/m.test(raw)) hits.push(file)
  }
  assert.deepEqual(hits, [], `native confirm() must be removed from DSH client files, found in: ${hits.join(', ')}`)
})

test('inline two-step confirmations replace confirm() in BotSkillsPanel, BotTaskBoard, BotSettingsPage, BotWatches, WeComMembers, BotConnectorsPanel, KanbanCard, and GitTreeSection', async () => {
  const throwConfirm = () => { throw new Error('native confirm() must not be called') }

  // 1. BotSkillsPanel (bot-profile.js)
  {
    const hooks = createStateHooks()
    const calls = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      Button: 'Button', Failure: 'Failure', LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar',
      IconSearchOutlineRegular: 'IconSearchOutlineRegular',
      botsQuery: async () => ({ categories: [], skills: [] }),
      botsCall: async body => { calls.push(body); return { bots: [] } },
      publishBots() {},
    }
    const slice = source.slice(source.indexOf('  function BotSkillsPanel('), source.indexOf('  const TASK_COLUMNS ='))
    vm.runInNewContext(`${slice}\nglobalThis.BotSkillsPanel = BotSkillsPanel`, scope)
    const bot = { id: 'b1', name: 'Alpha', skills: [{ slug: 'review', name: 'Code Review', description: 'desc' }] }
    const render = () => { hooks.reset(); return scope.BotSkillsPanel({ bot }) }

    let tree = render()
    const removeBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '移除')[0]
    assert.ok(removeBtn)
    removeBtn.props.onClick()
    assert.equal(calls.length, 0, 'first click enters confirm state without removing skill')

    tree = render()
    const cancelBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '取消')[0]
    assert.ok(cancelBtn)
    cancelBtn.props.onClick()
    assert.equal(calls.length, 0)

    tree = render()
    collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '移除')[0].props.onClick()
    tree = render()
    const confirmBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '确认移除')[0]
    assert.ok(confirmBtn)
    confirmBtn.props.onClick()
    await new Promise(r => setImmediate(r))
    assert.deepEqual(plain(calls), [{ action: 'skill_remove', id: 'b1', slug: 'review' }])
  }

  // 2. BotTaskBoard (bot-profile.js)
  {
    const hooks = createStateHooks()
    const calls = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      Button: 'Button', SelectField: 'SelectField', Failure: 'Failure', IconPlusOutlineRegular: 'IconPlusOutlineRegular',
      TASK_COLUMNS: [['in_progress', '进行中']],
      TASK_STATUS_OPTIONS: [{ value: 'in_progress', label: '进行中' }],
      shortTime: () => '12:00',
      useWatches: () => ({ data: { tasks: [{ id: 't1', bot: 'b1', kind: 'task', status: 'in_progress', title: 'Audit buttons', updated: 1 }] }, error: '' }),
      taskAct: async body => { calls.push(body); return {} },
    }
    const slice = source.slice(source.indexOf('  function BotTaskBoard('), source.indexOf('  function BotInboxItem('))
    vm.runInNewContext(`${slice}\nglobalThis.BotTaskBoard = BotTaskBoard`, scope)
    const render = () => { hooks.reset(); return scope.BotTaskBoard({ bot: { id: 'b1', name: 'Alpha' }, ui: () => null }) }

    let tree = render()
    const xBtn = collectNodes(tree, n => n.type === 'button' && n.props?.className === 'kode-task-remove')[0]
    assert.ok(xBtn)
    xBtn.props.onClick()
    assert.equal(calls.length, 0)

    tree = render()
    const confirmBtn = collectNodes(tree, n => n.type === 'button' && visibleText(n).trim() === '确认删除')[0]
    assert.ok(confirmBtn)
    confirmBtn.props.onClick()
    await new Promise(r => setImmediate(r))
    assert.deepEqual(plain(calls), [{ action: 'task_delete', id: 't1' }])
  }

  // 3. BotSettingsPage danger zone delete partner (bot-profile.js)
  {
    const hooks = createStateHooks()
    const calls = []
    let deletedCalled = 0
    let closedCalled = 0
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      useWatches: () => ({ data: { tasks: [] } }),
      botsCall: async body => { calls.push(body); return { bots: [] } },
      publishBots() {},
      storedBotFields: b => b,
      sortedBotWorkspaces: ws => ws ?? [],
      normalizeBotSettingsTab: t => t,
      ceilingLabel: () => '常规',
      Button: 'Button', SelectField: 'SelectField', SettingsTag: 'SettingsTag', BotModelPicker: 'BotModelPicker',
      BotWorkspacePicker: 'BotWorkspacePicker', BotSkillsPanel: 'BotSkillsPanel', BotAvatar: 'BotAvatar',
      Failure: 'Failure', BOT_CEILINGS: [],
    }
    const slice = source.slice(source.indexOf('  const BOT_OUTBOUND'), source.indexOf('  // Where bots without'))
    vm.runInNewContext(`${slice}\nglobalThis.BotSettingsPage = BotSettingsPage`, scope)
    const props = {
      bot: { id: 'b1', name: 'Alpha', backend_key: 'claude', agent: 'Claude' },
      data: { agents: [], workspaces: [] },
      initialTab: 'advanced',
      onDeleted: () => { deletedCalled += 1 },
      onClose: () => { closedCalled += 1 },
    }
    const render = () => { hooks.reset(); return scope.BotSettingsPage(props) }

    let tree = render()
    const deletePartnerBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '删除伙伴')[0]
    assert.ok(deletePartnerBtn)
    deletePartnerBtn.props.onClick()
    assert.equal(calls.length, 0)

    tree = render()
    const confirmBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '确认删除')[0]
    assert.ok(confirmBtn)
    await confirmBtn.props.onClick()
    assert.deepEqual(plain(calls), [{ action: 'delete', id: 'b1' }])
    assert.equal(deletedCalled, 1)
    assert.equal(closedCalled, 1)
  }

  // 4. BotWatches (bot-watches.js)
  {
    const hooks = createStateHooks()
    const watchCalls = []
    const botCalls = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      Button: 'Button', FastSwitch: 'FastSwitch', Failure: 'Failure', WatchEditor: 'WatchEditor', RunRow: 'RunRow',
      Input: 'Input', KodeTextarea: 'KodeTextarea', Checkbox: 'Checkbox', KodeSearchInput: 'KodeSearchInput',
      ConnectorIcon: 'ConnectorIcon', IconPlusOutlineRegular: 'IconPlusOutlineRegular',
      IconSearchOutlineRegular: 'IconSearchOutlineRegular', IconClockOutlineRegular: 'IconClockOutlineRegular',
      watchSpec: d => d, watchDraft: w => w, routineDraft: r => r, watchSummary: () => '每小时',
      useWatches: () => ({
        data: {
          watches: [{ id: 'w1', bot: 'b1', enabled: true, spec: { name: 'CI Watch' } }],
          runs: [],
          unseen: {},
        },
        error: '',
      }),
      watchAct: async body => { watchCalls.push(body); return {} },
      watchesCall: async () => ({ watches: [], runs: [] }),
      publishWatches() {},
      botsCall: async body => { botCalls.push(body); return { bots: [] } },
      publishBots() {},
    }
    const slice = source.slice(source.indexOf('  function BotWatches('), source.indexOf('  const CONNECTOR_TYPES ='))
    vm.runInNewContext(`${uiPrimitivesSource}\n${slice}\nglobalThis.BotWatches = BotWatches`, scope)
    const bot = { id: 'b1', name: 'Alpha', connectors: [{ id: 'c1', watch_id: 'w1', name: 'Webhook A', type: 'webhook' }] }
    const expandFn = node => {
      if (node == null || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expandFn)
      if (typeof node.type === 'function') {
        const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
        return expandFn(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
      }
      return { ...node, children: (node.children ?? []).map(expandFn) }
    }
    const render = () => { hooks.reset(); return expandFn(scope.BotWatches({ bot, workspaces: [], ui: () => null })) }

    let tree = render()
    collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '删除')[0].props.onClick()
    assert.equal(botCalls.length, 0)

    tree = render()
    assert.match(visibleText(tree), /删除此关注会同时移除连接器「Webhook A」/)
    collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '确认删除')[0].props.onClick()
    await new Promise(r => setImmediate(r))
    assert.deepEqual(plain(botCalls), [{ action: 'connector_delete', id: 'c1' }])
    assert.equal(watchCalls.length, 0)
  }

  // 5 & 6 & 7. WeComMembers + BotConnectorsPanel (bot-connectors.js)
  {
    const hooks = createStateHooks()
    const calls = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      Button: 'Button', FastSwitch: 'FastSwitch', Failure: 'Failure', ConnectorIcon: 'ConnectorIcon',
      Input: 'Input', Checkbox: 'Checkbox', KodeTextarea: 'KodeTextarea', KodeSearchInput: 'KodeSearchInput',
      BotConnectorEditor: 'BotConnectorEditor', IconSearchOutlineRegular: 'IconSearchOutlineRegular',
      IconCloseOutlineRegular: 'IconCloseOutlineRegular',
      WECOM_PHASES: { connected: '已连接' },
      DEFAULT_MCP_APPS: [],
      CONNECTOR_TYPES: [],
      CONNECTOR_CATEGORIES: [],
      connectorMeta: () => ({}),
      connectorWebhookUrl: path => (path ? `http://127.0.0.1${path}` : ''),
      shortTime: () => '12:00',
      botsCall: async body => { calls.push(body); return { bots: [] } },
      publishBots() {},
    }
    const slice = source.slice(source.indexOf('  function WeComMembers('), source.indexOf('  // Orca-style multi-column Kanban'))
    vm.runInNewContext(`${uiPrimitivesSource}\n${slice}\nglobalThis.WeComMembers = WeComMembers; globalThis.BotConnectorsPanel = BotConnectorsPanel`, scope)
    const expandFn = node => {
      if (node == null || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expandFn)
      if (typeof node.type === 'function') {
        const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
        return expandFn(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
      }
      return { ...node, children: (node.children ?? []).map(expandFn) }
    }

    // 5. WeComMembers remove member
    const memberActions = []
    const conn = { id: 'c-wecom', config: { bot_id: 'bot1', allowed_senders: ['admin', 'member2'] }, wecom: { phase: 'connected', pending: [] } }
    const renderMembers = () => { hooks.reset(); return expandFn(scope.WeComMembers({ conn, busy: false, act: async (...args) => { memberActions.push(args); return true } })) }
    let mTree = renderMembers()
    collectNodes(mTree, n => (n.type === 'button' || n.type === 'Button') && String(n.props?.className ?? '').includes('kode-bot-release'))[0].props.onClick()
    assert.equal(memberActions.length, 0)
    mTree = renderMembers()
    collectNodes(mTree, n => (n.type === 'button' || n.type === 'Button') && visibleText(n).trim() === '确认移除')[0].props.onClick()
    assert.equal(memberActions.length, 1)
    assert.deepEqual(plain(memberActions[0][1]), { action: 'connector_wecom_members', id: 'c-wecom', remove: ['member2'] })

    // 6 & 7. BotConnectorsPanel rotate secret & remove connector
    const panelHooks = createStateHooks()
    Object.assign(scope, panelHooks)
    const bot = {
      id: 'b1',
      name: 'Alpha',
      connectors: [{ id: 'c1', name: 'Hook 1', type: 'webhook', enabled: true, webhook_path: '/hook/1', secret: 'secret-1234567890' }],
    }
    const renderPanel = () => { panelHooks.reset(); return expandFn(scope.BotConnectorsPanel({ bot, data: { connector_env: {} } })) }
    let pTree = renderPanel()
    collectNodes(pTree, n => n.type === 'Button' && visibleText(n).trim() === '轮换密钥')[0].props.onClick()
    assert.equal(calls.length, 0)
    pTree = renderPanel()
    assert.match(visibleText(pTree), /旧密钥将立即失效/)
    collectNodes(pTree, n => n.type === 'Button' && visibleText(n).trim() === '确认轮换')[0].props.onClick()
    await new Promise(r => setImmediate(r))
    assert.deepEqual(plain(calls.at(-1)), { action: 'connector_rotate', id: 'c1' })

    pTree = renderPanel()
    collectNodes(pTree, n => n.type === 'Button' && visibleText(n).trim() === '移除')[0].props.onClick()
    assert.equal(calls.length, 1)
    pTree = renderPanel()
    await collectNodes(pTree, n => n.type === 'Button' && visibleText(n).trim() === '确认移除')[0].props.onClick()
    assert.deepEqual(plain(calls.at(-1)), { action: 'connector_delete', id: 'c1' })
  }

  // 8. KanbanCard (bot-board.js)
  {
    const hooks = createStateHooks()
    const acts = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      Button: 'Button', BotAvatar: 'BotAvatar', SelectField: 'SelectField', WorkspaceAccessDetails: 'WorkspaceAccessDetails',
      Input: 'Input', KodeTextarea: 'KodeTextarea', IconCloseOutlineRegular: 'IconCloseOutlineRegular',
      TASK_STATUS_OPTIONS: [], shortTime: () => '12:00', botsSnapshot: { data: { workspaces: [] } },
    }
    const slice = source.slice(source.indexOf('  function KanbanCard('), source.indexOf('  function BotsKanbanBoard('))
    vm.runInNewContext(`${uiPrimitivesSource}\n${slice}\nglobalThis.KanbanCard = KanbanCard`, scope)
    const expandFn = node => {
      if (node == null || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expandFn)
      if (typeof node.type === 'function') {
        const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
        return expandFn(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
      }
      return { ...node, children: (node.children ?? []).map(expandFn) }
    }
    const item = { kind: 'task', time: 1, task: { id: 'k1', kind: 'task', status: 'in_progress', title: 'Fix modal' } }
    const render = () => { hooks.reset(); return expandFn(scope.KanbanCard({ item, bot: { id: 'b1', name: 'Alpha' }, showBot: false, busy: false, onAct: async body => acts.push(body) })) }

    let tree = render()
    collectNodes(tree, n => (n.type === 'button' || n.type === 'Button') && String(n.props?.className ?? '').includes('kode-task-remove'))[0].props.onClick()
    assert.equal(acts.length, 0)
    tree = render()
    collectNodes(tree, n => (n.type === 'button' || n.type === 'Button') && visibleText(n).trim() === '确认删除')[0].props.onClick()
    assert.deepEqual(plain(acts), [{ action: 'task_delete', id: 'k1' }])
  }

  // 9. GitTreeSection (git-changes.js)
  {
    const hooks = createStateHooks()
    const actions = []
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT, ...hooks,
      confirm: throwConfirm,
      GIT_STATUS_LABELS: { M: '已修改', U: '未跟踪' },
      buildGitTree: () => [],
      IconChevronDownOutlineRegular: 'Down', IconChevronRightOutlineRegular: 'Right', IconFolderCloseRegular: 'Folder',
    }
    const slice = source.slice(source.indexOf('  function GitTreeSection('), source.indexOf('  function GitChangesSidebar('))
    vm.runInNewContext(`${slice}\nglobalThis.GitTreeSection = GitTreeSection`, scope)
    const items = [
      { scope: 'unstaged', path: 'src/app.js', status: 'M', added: 2, removed: 1 },
      { scope: 'untracked', path: 'tmp.txt', status: 'U', added: 0, removed: 0 },
    ]
    const render = () => {
      hooks.reset()
      return scope.GitTreeSection({
        title: '未暂存', scope: 'unstaged', items, viewMode: 'list', selectedKey: '',
        collapsedDirs: new Set(), onToggleDir() {}, onSelect() {},
        onAction: async body => actions.push(body), busy: false,
      })
    }

    let tree = render()
    const discardBtns = collectNodes(tree, n => n.type === 'button' && visibleText(n).trim() === '↩')
    assert.equal(discardBtns.length, 2)
    discardBtns[0].props.onClick({ stopPropagation() {} })
    assert.equal(actions.length, 0)

    tree = render()
    const confirmingRow = collectNodes(tree, n => String(n.props?.className ?? '').includes('is-confirming'))[0]
    assert.ok(confirmingRow, 'confirming git row gets .is-confirming so actions stay visible')
    const confirmDiscard = collectNodes(confirmingRow, n => n.type === 'button' && visibleText(n).trim() === '确认放弃')[0]
    assert.ok(confirmDiscard)
    confirmDiscard.props.onClick({ stopPropagation() {} })
    assert.deepEqual(plain(actions), [{ action: 'discard', path: 'src/app.js', scope: 'unstaged' }])

    // Also test untracked file shows 确认删除
    tree = render()
    collectNodes(tree, n => n.type === 'button' && visibleText(n).trim() === '↩')[1].props.onClick({ stopPropagation() {} })
    tree = render()
    const confirmUntracked = collectNodes(tree, n => n.type === 'button' && visibleText(n).trim() === '确认删除')[0]
    assert.ok(confirmUntracked)
    confirmUntracked.props.onClick({ stopPropagation() {} })
    assert.deepEqual(plain(actions.at(-1)), { action: 'discard', path: 'tmp.txt', scope: 'untracked' })
  }
})

test('PendingBadge renders a semantic <button> when interactive and BotsNest never nests interactive elements inside <button>', () => {
  const scope = { h, kodeT }
  const pendingSlice = source.slice(source.indexOf('  // Codex-style trailing badge'), source.indexOf('  function SessionStatusAvatars('))
  vm.runInNewContext(`${pendingSlice}\nglobalThis.PendingBadge = PendingBadge`, scope)

  const passive = scope.PendingBadge({ kind: 'approval', count: 1 })
  assert.equal(passive.type, 'span')
  assert.equal(passive.props.role, undefined)

  let clicked = 0
  const interactive = scope.PendingBadge({ kind: 'question', count: 2, onClick: () => { clicked += 1 } })
  assert.equal(interactive.type, 'button')
  assert.equal(interactive.props.type, 'button')
  assert.equal(interactive.props.className, 'kode-pending-badge')
  interactive.props.onClick()
  assert.equal(clicked, 1)

  // Verify BotsNest in BOTH sections (card) and rail modes with pending sessions
  const opened = []
  const botHooks = createStateHooks()
  let sidebarStyle = 'sections'
  const nestScope = {
    React: { Fragment: 'fragment' },
    h, kodeT, ...botHooks,
    useBotsSidebarStyle: () => sidebarStyle,
    useCurrentSessionId: () => 'm1',
    useActivePanelId: () => null,
    useAvatarLibrary: () => ({ avatars: [] }),
    botBannerStyle: () => ({ kind: 'gradient', css: 'linear-gradient(red, blue)' }),
    botPendingSessions: () => [{ id: 'pending-sess', kind: 'approval' }],
    botNotificationUnread: () => 2,
    botLastActiveAt: () => 100,
    botShortTime: () => '刚刚',
    botLastSnippet: () => '等待审批',
    PendingBadge: scope.PendingBadge,
    BotAvatar: 'BotAvatar',
    IconSettingsOutlineRegular: 'IconSettingsOutlineRegular',
    openBotSettings: async () => {},
    markBotNotificationsRead() {},
    botsCall: async () => ({ bots: [] }),
    publishBots() {},
    createPortal: child => child,
  }
  const nestSlice = source.slice(source.indexOf('  function selectedPartner('), source.indexOf('  function botChildSessions(')) + source.slice(source.indexOf('  function BotsNest('), source.indexOf('  function BotModelPicker('))
  vm.runInNewContext(`${statusSource}\n${nestSlice}\nglobalThis.BotsNest = BotsNest`, nestScope)

  const bots = [{ id: 'b1', name: 'Alpha', main_session_id: 'm1', sessions: [{ id: 'm1' }, { id: 'pending-sess' }], last_active_at: 100 }]
  const expandPending = node => {
    if (Array.isArray(node)) return node.map(expandPending)
    if (!node || typeof node !== 'object') return node
    if (node.type === scope.PendingBadge) return expandPending(scope.PendingBadge(node.props))
    return { ...node, children: (node.children ?? []).map(expandPending) }
  }

  for (const mode of ['sections', 'rail']) {
    sidebarStyle = mode
    botHooks.reset()
    const tree = expandPending(nestScope.BotsNest({
      collapsed: false,
      data: { bots },
      watches: { runs: [] },
      statuses: new Map([['pending-sess', { pendingInteraction: { kind: 'approval' } }]]),
      openSession: id => opened.push(id),
    }))
    const buttons = collectNodes(tree, n => n.type === 'button')
    assert.ok(buttons.length >= 2, `${mode} mode has both primary open button and PendingBadge button`)
    for (const btn of buttons) {
      const nested = collectNodes(btn, n => n !== btn && (n.type === 'button' || n.props?.role === 'button'))
      assert.equal(nested.length, 0, `${mode} mode must have zero nested buttons or role=button inside <button>`)
    }
    const badgeBtn = collectNodes(tree, n => n.type === 'button' && n.props?.className === 'kode-pending-badge')[0]
    assert.ok(badgeBtn, `${mode} mode renders PendingBadge as a real <button>`)
    badgeBtn.props.onClick({ stopPropagation() {} })
    assert.equal(opened.at(-1), 'pending-sess')
  }
})

test('P2 fixes: integration-hub Cancel button has type=button, BotSessionsSection surfaces removal errors, and styles add pointer-events & hover:none fallbacks', async () => {
  // 1. integration-hub.js Cancel button inside <form onSubmit={save}> has explicit type='button'
  const hubSlice = source.slice(source.indexOf('  function HubSettings('), source.indexOf('  function SourceLogo('))
  assert.match(hubSlice, /h\(Button, \{ type: 'button', variant: 'outline', disabled: busy, onClick: \(\) => setDraft\(null\) \}, '取消'\)/)

  // 2. session-panel.js BotSessionsSection no longer swallows rejection and renders alert on failure
  const hooks = createStateHooks()
  const child = { id: 'child-1', kind: 'subtask', status: 'waiting', title: 'Adopted Task', adopted: true }
  const roster = { bots: [{ id: 'b1', main_session_id: 'main-1', sessions: [{ id: 'main-1' }, child] }] }
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT, ...hooks,
    PanelList: 'PanelList',
    PanelAgentRow: 'PanelAgentRow',
    panelKindLabels: { subtask: '子任务' },
    cardKey: id => id,
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => roster,
    botOfSession: (data, id) => data.bots.find(b => b.main_session_id === id),
    avatarContext: { get: () => ({ openSession() {} }) },
    botsCall: async () => { throw new Error('主机拒绝移出') },
    publishBots() {},
  }
  const botSessionsSlice = source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  // ── P0: the session tree'))
  vm.runInNewContext(`${botSessionsSlice}\nglobalThis.BotSessionsSection = BotSessionsSection`, scope)

  const renderSection = () => {
    hooks.reset()
    const list = scope.BotSessionsSection({ sessionId: 'main-1', dismissOverlay() {} })
    return list.props.renderRow(child)
  }
  const initialRow = renderSection()
  assert.equal(initialRow.type, 'PanelAgentRow')
  initialRow.props.remove.onRemove()
  await new Promise(r => setImmediate(r))
  const afterFailure = renderSection()
  const agentRow = collectNodes(afterFailure, n => n.type === 'PanelAgentRow')[0]
  assert.equal(agentRow.props.remove.failed, true)
  const alert = collectNodes(afterFailure, n => n.props?.role === 'alert')[0]
  assert.ok(alert, 'failed session removal renders role=alert error')
  assert.match(visibleText(alert), /主机拒绝移出/)

  // 3. styles.js P2 assertions: pointer-events:none on .kode-git-row-actions + @media(hover:none) fallback
  assert.match(stylesSource, /\.kode-git-row-actions\{[^}]*opacity:0;pointer-events:none;/)
  assert.match(stylesSource, /\.kode-git-row:hover \.kode-git-row-actions,\.kode-git-row\.is-selected \.kode-git-row-actions,\.kode-git-row:focus-within \.kode-git-row-actions,\.kode-git-row\.is-confirming \.kode-git-row-actions\{opacity:1;pointer-events:auto\}/)
  assert.match(stylesSource, /@media\(hover:none\)\{[\s\S]*\.kode-bots-header-actions,\.kode-worktrees-header-actions,\.kode-git-row-actions\{opacity:1;pointer-events:auto\}/)
  assert.match(stylesSource, /@media\(hover:none\)\{[\s\S]*\.kode-bot-line>\.kode-bot-pin\{opacity:1;pointer-events:auto\}[\s\S]*\.kode-bot-line \.kode-bot-time,\.kode-bot-line \.kode-pin-inline\{opacity:0\}/)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: 212px narrow macOS sidebar collapsed hover keeps all Worktree & Partner header buttons unclipped and elementFromPoint hits each button; partner PendingBadge & card have zero nested buttons', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-dsh-chrome-audit-' })

  let ws
  try {
    const port = chrome.port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'found Chrome page target')

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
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
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false })

    const css = extractCss(stylesSource)
    const html = `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-specific-sidebar-fill: #1c1d20;
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-module-platform: #26282e;
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-secondary: #b0b5bc;
    --dsw-alias-label-tertiary: #7e848d;
    --dsw-alias-border-l2: rgba(255,255,255,0.12);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsh-sidebar-row-padding: 12px;
    --dsh-sidebar-inline-padding: 8px;
  }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #141518; color: #eef0f2; }
  /* Exact 212px macOS narrow sidebar (260px - 48px --kode-macos-sidebar-trim) with 8px inline padding and overflow-x:hidden */
  .sidebar-shell {
    box-sizing: border-box;
    width: 212px;
    padding: 8px 8px;
    overflow-x: hidden;
    background: var(--dsw-specific-sidebar-fill);
  }
  ${css}
</style>
</head>
<body>
  <div class="sidebar-shell" id="sidebar">
    <div class="kode-unified-workspaces">
      <section class="kode-bots-section is-collapsed" data-kode-bots-section="" data-kode-section-key="bots">
        <div class="kode-bots-section-header" id="bots-header" data-sidebar-bots-header="">
          <span class="kode-bots-section-label">伙伴</span>
          <button type="button" class="kode-bots-header-button kode-bots-collapse-btn" aria-expanded="false" data-test-btn="bots-collapse">v</button>
          <span class="kode-bots-section-status" id="bots-status">
            <span class="kode-pending-badge" data-kind="approval">2 待确认</span>
            <span class="kode-bot-badge">3</span>
          </span>
          <div class="kode-bots-header-actions" data-kode-bots-header-actions="">
            <button type="button" class="kode-bots-header-button" data-test-btn="bots-style">S</button>
            <button type="button" class="kode-bots-header-button" data-test-btn="bots-all">A</button>
            <button type="button" class="kode-bots-header-button" data-test-btn="bots-add">+</button>
          </div>
        </div>
      </section>

      <section class="kode-worktrees-section is-collapsed" data-kode-worktrees-section="" data-kode-section-key="worktrees">
        <div class="kode-worktrees-section-header" id="wt-header" data-sidebar-worktrees-header="">
          <span class="kode-worktrees-section-label">Worktree</span>
          <button type="button" class="kode-bots-header-button kode-worktrees-collapse-btn" aria-expanded="false" data-test-btn="wt-collapse">v</button>
          <span class="kode-worktrees-section-status" id="wt-status">
            <span class="kode-wt-nav-badge">12</span>
            <span class="kode-wt-section-activity-dot" data-status="awaiting"></span>
          </span>
          <div class="kode-bots-header-actions kode-worktrees-header-actions" data-kode-worktrees-header-actions="">
            <button type="button" class="kode-bots-header-button kode-worktrees-clean-btn" data-test-btn="wt-clean">T<span class="kode-wt-header-btn-dot"></span></button>
            <button type="button" class="kode-bots-header-button" data-test-btn="wt-all">A</button>
            <button type="button" class="kode-bots-header-button" data-test-btn="wt-add">+</button>
          </div>
        </div>
      </section>

      <div class="kode-bots-list is-sections" id="bot-card-list">
        <div class="kode-bot-line" id="bot-line">
          <div class="kode-bot-row kode-bot-item has-banner is-gradient" style="--kode-bot-banner-bg:linear-gradient(90deg,#253,#346)">
            <button type="button" class="kode-bot-open" id="bot-open" aria-label="Alpha"></button>
            <span class="kode-bot-avatar-frame" style="width:32px;height:32px">A</span>
            <span class="kode-bot-meta">
              <span class="kode-bot-meta-top">
                <span class="kode-bot-name">Alpha</span>
                <span class="kode-bot-time">刚刚</span>
              </span>
              <span class="kode-bot-meta-bottom">
                <span class="kode-bot-sub">等待审批</span>
                <button type="button" class="kode-pending-badge" id="card-pending" data-kind="approval">待确认</button>
              </span>
            </span>
          </div>
          <button type="button" class="kode-bot-pin" id="bot-pin" aria-pressed="false" aria-label="置顶">P</button>
        </div>
      </div>

      <div class="kode-bots-list is-rail" id="bot-rail-list">
        <div class="kode-bot-pin-rail">
          <div class="kode-bot-rail-item" id="rail-item">
            <button type="button" class="kode-bot-rail-open" id="rail-open" aria-label="Beta">
              <span class="kode-bot-avatar-frame" style="width:36px;height:36px">B</span>
              <span class="kode-bot-rail-name">Beta</span>
            </button>
            <button type="button" class="kode-pending-badge" id="rail-pending" data-kind="question">待回答</button>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
      }
      ws.addEventListener('message', onMsg)
    })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await Promise.race([loaded, new Promise(r => setTimeout(r, 300))])

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    // Hover each collapsed header with real mouse events and verify all buttons fit within header & sidebar and pass elementFromPoint
    for (const [headerId, statusId, expectedBtns] of [
      ['bots-header', 'bots-status', ['bots-collapse', 'bots-style', 'bots-all', 'bots-add']],
      ['wt-header', 'wt-status', ['wt-collapse', 'wt-clean', 'wt-all', 'wt-add']],
    ]) {
      const center = await evalJs(`(() => {
        const r = document.getElementById(${JSON.stringify(headerId)}).getBoundingClientRect();
        return { x: r.left + 20, y: r.top + r.height / 2 };
      })()`)
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: center.x, y: center.y })
      await new Promise(r => setTimeout(r, 220))

      const audit = await evalJs(`(() => {
        const sidebar = document.getElementById('sidebar').getBoundingClientRect();
        const header = document.getElementById(${JSON.stringify(headerId)});
        const headerRect = header.getBoundingClientRect();
        const statusDisplay = getComputedStyle(document.getElementById(${JSON.stringify(statusId)})).display;
        const buttons = [...header.querySelectorAll('button[data-test-btn]')].map(btn => {
          const rect = btn.getBoundingClientRect();
          const cx = rect.left + rect.width / 2;
          const cy = rect.top + rect.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return {
            id: btn.dataset.testBtn,
            left: rect.left,
            right: rect.right,
            width: rect.width,
            height: rect.height,
            insideHeader: rect.left >= headerRect.left - 0.5 && rect.right <= headerRect.right + 0.5,
            insideSidebar: rect.left >= sidebar.left - 0.5 && rect.right <= sidebar.right + 0.5,
            hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
            hitTag: hit ? (hit.dataset?.testBtn || hit.className || hit.tagName) : null,
          };
        });
        return { statusDisplay, headerWidth: headerRect.width, sidebarWidth: sidebar.width, buttons };
      })()`)

      assert.equal(audit.statusDisplay, 'none', `${headerId} hides collapsed status pill on hover`)
      assert.deepEqual(audit.buttons.map(b => b.id), expectedBtns)
      for (const btn of audit.buttons) {
        assert.ok(btn.width >= 24 && btn.height >= 24, `${btn.id} has clickable dimensions: ${JSON.stringify(btn)}`)
        assert.equal(btn.insideHeader, true, `${btn.id} must not overflow ${headerId}: ${JSON.stringify(btn)}`)
        assert.equal(btn.insideSidebar, true, `${btn.id} must not overflow 212px sidebar: ${JSON.stringify(btn)}`)
        assert.equal(btn.hitSelf, true, `${btn.id} must be directly hit by elementFromPoint: ${JSON.stringify(btn)}`)
      }
    }

    // Verify partner card & rail item non-nested buttons + direct hit-testing in Chrome
    const lineCenter = await evalJs(`(() => {
      const r = document.getElementById('bot-line').getBoundingClientRect();
      return { x: r.left + 20, y: r.top + r.height / 2 };
    })()`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lineCenter.x, y: lineCenter.y })
    await new Promise(r => setTimeout(r, 60))

    const partnerAudit = await evalJs(`(() => {
      const nestedCount = document.querySelectorAll('#bot-card-list button button, #bot-card-list button [role="button"], #bot-rail-list button button, #bot-rail-list button [role="button"]').length;
      const hitOf = id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return { id, width: r.width, height: r.height, hitSelf: Boolean(hit && (hit === el || el.contains(hit))), hitId: hit?.id || hit?.className || null };
      };
      // Check card open button at the left side (over avatar/name) where pointer-events:none falls through to .kode-bot-open
      const openEl = document.getElementById('bot-open');
      const openRect = openEl.getBoundingClientRect();
      const openHit = document.elementFromPoint(openRect.left + 24, openRect.top + openRect.height / 2);
      return {
        nestedCount,
        openHitSelf: openHit === openEl,
        openRect: { width: openRect.width, height: openRect.height },
        cardPending: hitOf('card-pending'),
        pin: hitOf('bot-pin'),
        railPending: hitOf('rail-pending'),
      };
    })()`)

    assert.equal(partnerAudit.nestedCount, 0, 'zero nested buttons in partner card and rail')
    assert.equal(partnerAudit.openHitSelf, true, '.kode-bot-open receives clicks across banner card')
    assert.ok(partnerAudit.openRect.height >= 44, '.kode-bot-open covers full card height even with banner')
    assert.equal(partnerAudit.cardPending.hitSelf, true, 'card PendingBadge button hits itself')
    assert.equal(partnerAudit.pin.hitSelf, true, 'card pin button hits itself on hover')
    assert.equal(partnerAudit.railPending.hitSelf, true, 'rail PendingBadge button hits itself')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('Plan A Plugin-Bot Hub audit: zero native <input type="checkbox">, 36x20 role=switch pill, custom bot scope pills, and no secondary left sidebar', () => {
  const capHubRaw = readFileSync(join(agentClientDir, 'capability-hub.js'), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '')
  const botProfileRaw = readFileSync(join(agentClientDir, 'bot-profile.js'), 'utf8')
  const botCapSlice = botProfileRaw.slice(
    botProfileRaw.indexOf('  function BotCapabilitiesPanel('),
    botProfileRaw.indexOf('  // Single unified partner settings page'),
  )

  // Zero native <input type="checkbox"> in capability-hub.js and BotCapabilitiesPanel
  assert.doesNotMatch(capHubRaw, /type:\s*['"]checkbox['"]/, 'capability-hub.js must have ZERO native <input type="checkbox">')
  assert.doesNotMatch(capHubRaw, /type:\s*['"]radio['"]/, 'capability-hub.js must have ZERO native <input type="radio">')
  assert.doesNotMatch(botCapSlice, /type:\s*['"]checkbox['"]/, 'BotCapabilitiesPanel must have ZERO native <input type="checkbox">')

  // Uses DSH Switch primitive (unified across hub & bot capabilities) and custom bot scope pills
  assert.match(capHubRaw, /h\(Switch,\s*\{/)
  assert.match(capHubRaw, /role:\s*'checkbox'[\s\S]*?className:\s*'kode-bot-scope-pill'/)
  assert.doesNotMatch(stylesSource, /\.kode-hub-switch\{/)

  // No secondary left sidebar or duplicate h2 inside tabs
  assert.doesNotMatch(capHubRaw, /kode-settings-sidebar|aside/)
  assert.equal((capHubRaw.match(/h\('h2'/g) ?? []).length, 1, 'KodeHubPage renders only one page h2 header and never duplicates headings inside tabs')
})
