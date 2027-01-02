import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { Readable } from 'node:stream'
import { readFileSync } from 'node:fs'
import { registerIntegrationApi } from '../src/integration-api.js'
import { sessionNamingPolicy } from '../src/session-create.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start)) }
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const nodes = tree => { const out = []; const visit = value => { if (!value || typeof value !== 'object') return; out.push(value); for (const child of value.children ?? []) visit(child) }; visit(tree); return out }
const text = tree => !tree || typeof tree !== 'object' ? (typeof tree === 'string' || typeof tree === 'number' ? String(tree) : '') : tree.children.map(text).join('')
const icons = { IconCheckOutlineRegular: 'check', IconWarningOutlineRegular: 'warning', IconLoadingOutlineRegular: 'loading', IconChevronDownOutlineRegular: 'chevron' }

test('notification state separates macOS-managed, delivery failure, default, denied and unsupported', () => {
  const scope = {}
  vm.runInNewContext(between('  function notificationState(', '  function NotificationSettingsBody('), scope)
  const state = snapshot => scope.notificationState(snapshot)
  assert.deepEqual([state({ permission: 'loading' }).tone, state({ permission: 'unsupported' }).tone], ['checking', 'off'])
  // Electron always reports granted, so the system row never claims a permission it cannot read.
  const system = state({ permission: 'granted', systemSettings: true })
  assert.equal(system.title, '由 macOS 系统设置管理'); assert.equal(system.system, true); assert.match(system.detail, /系统设置 → 通知.*允许通知/)
  assert.equal(state({ permission: 'granted', systemSettings: true, deliveryError: 'x' }).tone, 'error')
  assert.equal(state({ permission: 'default' }).enable, true)
  assert.match(state({ permission: 'denied' }).detail, /网站设置或 macOS 系统设置/)
  assert.equal(state({ permission: 'granted' }).title, '已允许通知')
  for (const snapshot of [{ permission: 'granted' }, { permission: 'granted', systemSettings: true }, { permission: 'default' }]) assert.equal('test' in state(snapshot), false)
})

test('agent update status names the failure once and explains slow Cursor updates', () => {
  const scope = { h, kodeT, ...icons }
  vm.runInNewContext(between('  function AgentUpdateStatus(', '  function AgentUpdateButton('), scope)
  const render = (type, outcome) => scope.AgentUpdateStatus({ profile: { id: 'p', type }, state: { outcomes: { p: outcome } } })
  const failed = render('cursor', { phase: 'failed', update: true, message: '更新失败，请检查安装权限和发布源后重试。' })
  assert.equal(failed.props.role, 'alert'); assert.equal(failed.props['data-phase'], 'failed')
  assert.equal(text(failed), '更新失败：请检查安装权限和发布源后重试。')
  assert.equal(text(render('cursor', { phase: 'failed', message: '' })), '检查失败：请重试。')
  const updating = render('cursor', { phase: 'updating' })
  assert.equal(updating.props.role, 'status'); assert.match(text(updating), /Cursor 需下载完整安装包/)
  assert.equal(nodes(updating)[1].props.className, 'kode-spin')
  assert.equal(text(render('codex', { phase: 'updating' })), '正在更新…')
  assert.equal(text(render('cursor', { phase: 'updated', from: '2025.11.06', to: '2025.11.20' })), '已更新：2025.11.06 → 2025.11.20')
  assert.equal(render('dsh', { phase: 'failed', message: 'x' }), null)
  assert.match(source, /\.kode-agent-update-status\[data-phase=failed\]\{[^}]*color:var\(--dsw-alias-/)
})

test('the partner sidebar renders as a peer section, remembers its disclosure state, and adapts to narrow rail', () => {
  const storage = new Map()
  const starts = [], botsPages = [], opened = []
  const scope = { kodeT, h, ...icons, openBotStart: id => starts.push(id), openBotsPage: () => botsPages.push(true), IconPlusOutlineRegular: 'plus',
    BotsNest: 'roster', BotAvatar: 'avatar', companionIcon: () => 'heart', pendingBadges: {}, PendingBadge: 'pending',
    useSyncExternalStore: (_, read) => read(), useBots: () => ({ data: { bots: [{ id: 'b1', name: '小奏', main_session_id: 's1', notification_unread: 2 }] } }),
    useWatches: () => ({ data: { unseen: { b1: 5 } } }),
    emptyAvatarStatuses: new Map(), avatarContext: {}, botsCall: async () => ({ bots: [] }), publishBots: () => {},
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } }
  vm.runInNewContext(`${statusSource}\n${between('  function useActivePanelId(', '  function botChildSessions(')}\n${between('  const BOTS_COLLAPSED_KEY', '  function botBannerStyle(')}`, scope)
  const openSession = id => opened.push(id)
  const render = (extra = {}) => scope.BotsSidebarSection({ wide: true, openSession, ...extra })
  const expandedTree = render()
  const toggleBtn = () => nodes(render()).find(n => n.props?.className?.includes?.('kode-bots-collapse-btn'))
  assert.equal(toggleBtn().props['aria-expanded'], true)
  const roster = nodes(expandedTree).find(n => n.type === 'roster')
  assert.ok(roster)
  assert.equal(roster.props.openSession, openSession)
  const event = { stopPropagation() {} }
  toggleBtn().props.onClick(event)
  assert.equal(toggleBtn().props['aria-expanded'], false)
  assert.equal(storage.get('kode.dsh.botsCollapsed'), '1')
  const collapsedTree = render()
  assert.equal(nodes(collapsedTree).some(n => n.type === 'roster'), false)
  assert.match(text(collapsedTree), /2/)
  const actions = nodes(collapsedTree).find(n => n.props?.className === 'kode-bots-header-actions')
  assert.equal(actions.children.length, 3, 'header actions render layout toggle, all-partners management, and create button')
  const [toggleStyle, allBots, create] = actions.children
  const collapseBtn = nodes(collapsedTree).find(n => n.props?.className?.includes?.('kode-bots-collapse-btn'))
  assert.equal(collapseBtn.props['aria-expanded'], false)
  assert.equal(collapseBtn.props['aria-label'], '展开伙伴')
  assert.equal(toggleStyle.props['aria-pressed'], false)
  assert.equal(allBots.props['aria-label'], '全部伙伴')
  assert.equal(create.props['aria-label'], '新建伙伴')
  allBots.props.onClick(event)
  assert.equal(botsPages.length, 1)
  create.props.onClick(event)
  assert.deepEqual(starts, [null])
  toggleStyle.props.onClick(event)
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'rail')
  assert.equal(nodes(render()).find(n => n.props?.className === 'kode-bots-header-actions').children[0].props['aria-pressed'], true)
  nodes(render()).find(n => n.props?.className === 'kode-bots-header-actions').children[0].props.onClick(event)
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'sections')
  assert.equal(nodes(render()).find(n => n.props?.className === 'kode-bots-header-actions').children[0].props['aria-pressed'], false)
  toggleBtn().props.onClick(event)
  assert.equal(toggleBtn().props['aria-expanded'], true)

  const rail = scope.BotsSidebarSection({ wide: false, openSession, workspacesHidden: false })
  assert.equal(rail.props.className, 'kode-bots-section is-rail-compact')
  const railAvatarBtn = nodes(rail).find(n => n.props?.className?.includes?.('kode-bots-rail-avatar-btn'))
  assert.ok(railAvatarBtn)
  assert.equal(text(nodes(railAvatarBtn).find(n => n.props?.className === 'kode-bot-badge')), '2')
  assert.ok(nodes(rail).some(n => n.props?.className === 'kode-bots-rail-divider'))
  railAvatarBtn.props.onClick()
  assert.deepEqual(opened, ['s1'])

  const railHiddenWs = scope.BotsSidebarSection({ wide: false, openSession, workspacesHidden: true })
  assert.equal(railHiddenWs.props['data-workspaces-hidden'], 'true')
  assert.ok(nodes(railHiddenWs).some(n => n.props?.className?.includes?.('kode-bots-rail-avatar-btn')))
  assert.equal(nodes(railHiddenWs).some(n => n.props?.className === 'kode-bots-rail-divider'), false)
  assert.match(source, /\[data-sidebar-toggle\] \.kode-sidebar-brand-mark\{width:28px!important;height:28px!important;/)
  assert.match(source, /\[class\*="root"\]\[class\*="collapsed"\]:has\(\[data-sidebar-toggle\]\) \[class\*="panelEntry"\] \[class\*="panelRow"\]\{padding:0\}/)
  assert.match(source, /\[class\*="root"\]\[class\*="collapsed"\]:has\(\[data-sidebar-toggle\]\) \[class\*="scrollArea"\]\{[^}]*overflow-y:auto/)

})

function botNestScope(overrides = {}) {
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' }, useState: value => [value, () => {}], useRef: () => ({ current: null }), useEffect() {},
    useSyncExternalStore: (_, read) => read(), emptyAvatarSubscribe: () => () => {}, avatarContext: {},
    useAvatarLibrary: () => ({}), IconSettingsOutlineRegular: 'settings', openBotSettings: () => {}, BotAvatar: 'avatar', botBannerStyle: () => null,
    pendingBadges: {}, PendingBadge: 'pending', ...overrides,
  }
  vm.runInNewContext([
    statusSource,
    between('  const BOTS_COLLAPSED_KEY', '  function BotsSidebarSection('),
    between('  function useCurrentSessionId()', '  function BotModelPicker('),
  ].join('\n'), scope)
  return scope
}

test('partner sidebar rows hide sub-sessions and badge only explicit unread counts', () => {
  const opened = [], updates = []
  const scope = botNestScope({ botsCall: async input => { updates.push(input) } })
  const bot = { id: 'b1', name: 'Kit', main_session_id: 'main', sessions: [{ id: 'main' }, { id: 'w1', kind: 'watch', title: '企业微信' }, { id: 'sub', kind: 'subtask', title: '子任务' }] }
  const statuses = new Map([['sub', { completionUnread: true }], ['w1', { completionUnread: true, running: true }]])
  const render = row => scope.BotsNest({ data: { bots: [row] }, watches: { unseen: { b1: 1 } }, statuses, openSession: id => opened.push(id) })
  const quiet = render(bot)
  assert.doesNotMatch(source, /SidebarChildSessions|kode-sidebar-child-sessions/)
  assert.equal(nodes(quiet).some(node => node.props?.className?.includes?.('kode-bot-session')), false)
  assert.equal(text(nodes(quiet).find(node => node.props?.className === 'kode-bot-badge')), '1', 'the watch feed unread count matches the directory card and board')
  const unread = nodes(render({ ...bot, notification_unread: 3 }))
  assert.equal(text(unread.find(node => node.props?.className === 'kode-bot-badge')), '3')
  unread.find(node => node.type === 'button' && node.props['aria-label'] === 'Kit').props.onClick()
  assert.deepEqual(opened, ['main'])
  assert.equal(updates.length, 1)
  assert.equal(updates[0].action, 'mark_notifications_read')
  assert.equal(updates[0].id, 'b1')
})

test('the open partner sidebar shows loading, retry, or an empty roster', () => {
  let retries = 0
  const scope = botNestScope({
    LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar',
    refreshBots: () => { retries++ },
  })
  const render = props => scope.BotsNest(props)
  assert.equal(render({ collapsed: true }), null)
  const pending = render({}).children[0]
  assert.equal(pending.props['aria-busy'], true)
  assert.equal(pending.children[0].type, 'LoadingStatus')
  assert.equal(pending.children[1].props['aria-hidden'], true)
  const retry = render({ error: 'offline' }).children[0]
  assert.equal(retry.props.title, 'offline')
  retry.props.onClick({ stopPropagation() {} })
  assert.equal(retries, 1)
  const empty = render({ data: { bots: [] } })
  assert.equal(empty.props.className, 'kode-bots-list is-sections')
  assert.equal(nodes(empty).some(node => node.type === 'button'), false)
})

test('partner sidebar switches between sections cards and compact rail grid without pin UI', () => {
  const storage = new Map()
  const opened = [], updates = []
  const scope = botNestScope({
    botsCall: async input => { updates.push(input) },
    pendingBadges: { approval: { label: '审批', title: '待审批' } },
    avatarContext: {
      sessions: {
        list: {
          subscribe: () => () => {},
          getSnapshot: () => ({ byId: { m1: { retainedBy: { mainView: 1 } } } }),
        },
      },
    },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  })
  const bots = [
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', last_active_at: 20, notification_unread: 2, pinned: true },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', last_active_at: 10 },
  ]
  const statuses = new Map([['m2', { pendingInteraction: { kind: 'approval' } }]])
  const watches = { runs: [{ bot: 'b1', status: 'running' }] }
  const render = () => scope.BotsNest({ data: { bots }, watches, statuses, openSession: id => opened.push(id) })

  const sectionsTree = render()
  assert.equal(sectionsTree.props.className, 'kode-bots-list is-sections')
  const sectionRows = nodes(sectionsTree).filter(node => node.props?.className?.includes?.('kode-bot-row'))
  assert.equal(sectionRows.length, 2)
  assert.equal(nodes(sectionsTree).some(node => node.props?.className === 'kode-bot-pin-rail'), false)

  scope.toggleBotsSidebarStyle()
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'rail')
  const railTree = render()
  assert.equal(railTree.props.className, 'kode-bots-list is-rail')
  const railContainer = nodes(railTree).find(node => node.props?.className === 'kode-bot-pin-rail')
  assert.ok(railContainer, 'rail layout renders .kode-bot-pin-rail container')
  const railItems = nodes(railContainer).filter(node => node.props?.className?.includes?.('kode-bot-rail-item'))
  assert.equal(railItems.length, 2, 'rail renders every partner directly without splitting pinned/regular')
  assert.equal(railItems[0].props.className, 'kode-bot-rail-item is-selected')
  assert.equal(railItems[1].props.className, 'kode-bot-rail-item')
  assert.equal(nodes(railTree).some(node => node.props?.className?.includes?.('kode-bot-row')), false, 'rail does not duplicate a second card list')
  assert.equal(nodes(railTree).some(node => node.props?.className?.includes?.('kode-bot-pin ')), false, 'rail renders no pin button')
  const avatars = nodes(railContainer).filter(node => node.type === 'avatar')
  assert.deepEqual(avatars.map(node => node.props.size), [36, 36])
  assert.equal(text(nodes(railItems[0]).find(node => node.props?.className === 'kode-bot-badge')), '2')
  assert.equal(nodes(railItems[0]).find(node => node.props?.className === 'kode-bot-busy'), undefined, 'rail removes redundant .kode-bot-busy blue dot')
  assert.ok(nodes(railItems[0]).find(node => node.props?.className === 'kode-bot-rail-pin'), 'pinned rail item shows subtle top-left micro-pin')
  assert.equal(nodes(railItems[1]).find(node => node.props?.className === 'kode-bot-rail-pin'), undefined)
  assert.ok(nodes(railItems[1]).find(node => node.type === 'pending'))
  const openBtn = nodes(railItems[0]).find(node => node.props?.className === 'kode-bot-rail-open')
  openBtn.props.onClick()
  assert.deepEqual(opened, ['m1'])
  assert.equal(updates.length, 1)
  assert.equal(updates[0].action, 'mark_notifications_read')

  scope.toggleBotsSidebarStyle()
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'sections')
  assert.equal(render().props.className, 'kode-bots-list is-sections')
})

test('collapsed communication rows name the peer without repeating direction or leaking the body', () => {
  const directory = { nodeId: 'local', sessions: [{ address: { node_id: 'n3', session_id: 'long' }, title: 'GPU 训练机上的发布值班会话（SSH）' }], error: '' }
  const local = { byId: { here: { title: '修复登录跳转' }, peer: { title: 'Bug-SSH Workspace Resume' } } }
  let captured
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' }, ...icons,
    IconClockOutlineRegular: 'clock', IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'read', IconMailUnreadOutlineRegular: 'unread',
    useSyncExternalStore: (subscribe, get) => get(), useEffect() {}, useState: v => [v, () => {}], useRef: v => ({ current: v }), refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    PanelList: 'panel-list', SessionPanelRow: 'row', cardKey: id => id,
  }
  vm.runInNewContext([
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayKind(', '  function KodeCommunication('),
  ].join('\n'), scope)
  const body = 'SECRET-BODY 请勿出现在折叠行'
  const messages = [
    { id: 'a', direction: 'sent', nodeId: 'local', sessionId: 'peer', title: '请复核登录修复', content: body, status: 'accepted' },
    { id: 'b', direction: 'received', nodeId: 'n3', sessionId: 'long', title: '值班交接', content: body },
    { id: 'c', direction: 'received', content: body },
  ]
  const tree = scope.CommunicationRows({ sessionId: 'here', sessions: { list: { subscribe() {}, getSnapshot: () => local } }, messages })
  captured = nodes(tree).find(node => node.type === 'panel-list').props
  const [sent, incoming, legacy] = messages.map(row => captured.renderRow(row).props)
  assert.equal(sent.detailTitle, '发往 Bug-SSH Workspace Resume')
  assert.equal(sent.actionLabel, '请复核登录修复，等待对方回复，发往 Bug-SSH Workspace Resume')
  assert.equal(incoming.detailTitle, '来自 GPU 训练机上的发布值班会话（SSH）')
  // B: a quiet From / To label precedes the peer's avatar+name; local peers link directly without expanding.
  assert.equal(text(incoming.detail), 'FromGPU 训练机上的发布值班会话（SSH）')
  assert.equal(text(sent.detail), 'ToBug-SSH Workspace Resume')
  assert.equal(sent.detail.children[0].props['aria-hidden'], true)
  assert.equal(sent.detail.children[1].props.className, 'kode-relay-peer-link')
  assert.equal(sent.detail.children[1].children[0].props.className, 'kode-relay-peer-name')
  assert.equal(incoming.detailInteractive, false)
  assert.equal(sent.detailInteractive, true)
  assert.equal(incoming.detail.children[1].props.className, 'kode-relay-peer-name')
  // Old rows without an address and without a title stay generic.
  assert.equal(legacy.detailTitle, '来自 对端会话'); assert.equal(legacy.label, '会话消息')
  for (const row of [sent, incoming, legacy]) {
    assert.ok(!JSON.stringify(row).includes('SECRET-BODY'))
    assert.equal(row.expanded, undefined, 'jump rows are not disclosure toggles')
  }
  assert.equal(nodes(tree).find(node => node.props?.className === 'kode-panel-detail'), undefined, 'communication rows never render inline .kode-panel-detail')
  // Delivery problems remain surfaced via hint/actionLabel without expanding inline detail.
  const problemCases = [
    [{ ...messages[0], status: 'expired' }, '未送达：已过期'],
    [{ ...messages[0], status: 'accepted', deliveryStatus: 'rejected' }, '未送达：已拒绝'],
    [{ ...messages[0], status: 'uncertain' }, '投递结果待确认，对方可能已收到'],
  ]
  for (const [row, expectedHint] of problemCases) {
    const rendered = nodes(scope.CommunicationRows({ sessionId: 'here', sessions: { list: { subscribe() {}, getSnapshot: () => local } }, messages: [row] })).find(node => node.type === 'panel-list').props.renderRow(row).props
    assert.match(rendered.hint, new RegExp(expectedHint))
  }
  assert.match(source, /detailTitle = detail/)
})

test('Kode dialogs size to content between per-dialog bounds and go full width on narrow screens', () => {
  assert.match(source, /:is\(\.kode-project-dialog,\.kode-handoff-dialog,\.kode-subagent-dialog,\.kode-confirm-dialog,\.kode-source-dialog,\.kode-avatar-dialog\)\{width:fit-content;min-width:min\(var\(--kode-dialog-min\),100%\);max-width:min\(var\(--kode-dialog-max\),100%\)\}/)
  for (const name of ['project', 'handoff', 'subagent', 'confirm', 'source', 'avatar']) assert.match(source, new RegExp(`\\.kode-${name}-dialog[,{][^}]*--kode-dialog-min:\\d+px`), name)
  assert.match(source, /@media\(min-width:1440px\)\{[^@]*\.kode-subagent-dialog\{--kode-dialog-max:960px\}/)
  assert.match(source, /\.kode-source-dialog\{--kode-dialog-min:480px;--kode-dialog-max:960px;max-height:min\(720px,calc\(100dvh - 64px\)\)\}/)
  // The native dialog width rule outranks a single class; the doubled selector widens plugin details.
  assert.match(source, /\.kode-source-dialog\.kode-source-dialog\{width:min\(960px,calc\(100vw - 48px\)\)\}/)
  assert.match(source, /@media\(min-width:1440px\)\{[^@]*\.kode-source-dialog\{--kode-dialog-max:1120px;max-height:min\(800px,calc\(100dvh - 64px\)\)\}[^@]*\.kode-source-dialog\.kode-source-dialog\{width:1120px\}/)
  assert.match(source, /@media\(max-width:600px\)\{[^@]*\.kode-source-dialog\.kode-source-dialog\{width:100%\}/)
  assert.match(source, /@media\(max-width:600px\)\{[^@]*:is\(\.kode-project-dialog,[^)]*\)\{width:100%;min-width:0\}/)
})

test('the integrations GET exposes the default rules and supports older services', async () => {
  let handler
  const settings = { kode_version: '1.2.3', messaging_enabled: true }
  registerIntegrationApi({
    webServer: { register: route => { handler = route.handler } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
  }, { call: async path => path.endsWith('/integrations') ? settings : {} })
  let payload
  const res = { setHeader() {}, end: value => { payload = JSON.parse(value) } }
  const get = async () => { const req = Readable.from([]); req.method = 'GET'; await handler(req, res) }
  await get()
  assert.equal(res.statusCode, 200)
  assert.equal(payload.kodeVersion,'1.2.3')
  assert.deepEqual(payload.settings,{messaging_enabled:true})
  assert.deepEqual(payload.sessionNaming, sessionNamingPolicy(payload.settings))
  assert.ok(payload.sessionNaming.defaultPrompt.length > 0)
  assert.equal(payload.delegationTrigger, undefined)
  Object.assign(settings, { delegation_trigger_prompt: 'Custom delegation rule', default_delegation_trigger_prompt: 'Built-in delegation rule' })
  await get()
  assert.deepEqual(payload.settings, { messaging_enabled: true, delegation_trigger_prompt: 'Custom delegation rule' })
  assert.deepEqual(payload.delegationTrigger, { defaultPrompt: 'Built-in delegation rule' })
})

test('bot settings live inside the conversation 设置 view using Plan A single-page layout', () => {
  assert.doesNotMatch(source, /h\(Modal, \{ open: true, title: `\$\{bot\.name\} · 伙伴设置`/, 'no Modal: its own width rule caps it at 380px')
  assert.doesNotMatch(source, /if \(settingsBot\) return h\(BotSettingsPage/, 'BotsPage no longer renders a duplicate full-screen BotSettingsPage takeover')
  assert.match(source, /className: 'kode-settings-main kode-bot-settings-view'/)
  assert.match(source, /\.kode-bot-settings\{height:auto;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;max-width:940px;width:100%;margin:0 auto;padding:0 0 32px;container-type:inline-size\}/)
  assert.doesNotMatch(source, /\.is-wide-tab/)
  assert.match(source, /\.kode-bot-pane-columns\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,280px\),1fr\)\)/)
  assert.match(source, /\.kode-bot-settings-nav\{position:static;display:inline-flex;flex-direction:row;flex-wrap:nowrap;/)
  assert.match(source, /@container \(max-width:600px\)\{[^@]*\.kode-bot-pane-columns\{grid-template-columns:minmax\(0,1fr\)/)
  assert.doesNotMatch(source, /@media \(max-width:640px\)\{\.kode-bot-settings/, 'window width must not decide the settings layout')
})

test('switching from run settings to skills clears a save error', async () => {
  const state = []
  let cursor = 0
  let pendingSave
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT, useEffect() {},
    useState(initial) {
      const index = cursor++
      if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
      return [state[index], value => { state[index] = value }]
    },
    useRef(initial) {
      const index = cursor++
      return state[index] ??= { current: initial }
    },
    useWatches: () => ({}),
    botsCall: () => pendingSave,
    storedBotFields: bot => bot,
    normalizeBotSettingsTab: tab => ({ run: 'runtime', board: 'automation', watches: 'automation', advanced: 'skills' }[tab] ?? tab),
    ceilingLabel: () => '常规',
    Button: 'Button', SelectField: 'SelectField', SettingsTag: 'SettingsTag', BotModelPicker: 'BotModelPicker',
    BotWorkspacePicker: 'BotWorkspacePicker', BotSkillsPanel: 'BotSkillsPanel', BotCapabilitiesPanel: 'BotCapabilitiesPanel',
    BotAvatar: 'BotAvatar', Failure: 'Failure', BOT_CEILINGS: [],
  }
  vm.runInNewContext(between('  function sortedBotWorkspaces', '  function storedBotFields') +
    between('  const BOT_OUTBOUND', '  // Where bots without'), scope)
  const props = {
    bot: { id: 'b1', name: '伙伴', backend_key: 'claude', main_agent_mismatch: true },
    data: { agents: [], workspaces: [] }, initialTab: 'run',
  }
  const render = () => { cursor = 0; return nodes(scope.BotSettingsPage(props)) }
  const error = 'Could not synchronize the main conversation'
  const save = () => render().find(node => node.type === 'Button' && text(node) === '同步到主对话').props.onClick()
  const select = label => render().find(node => node.type === 'button' && text(node) === label).props.onClick()
  const failure = () => render().find(node => node.type === 'Failure').props.text

  pendingSave = Promise.reject(new Error(error))
  save()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failure(), error)
  select('插件与技能')
  assert.ok(render().some(node => node.type === scope.BotCapabilitiesPanel || node.type === 'BotCapabilitiesPanel'))
  assert.equal(failure(), '')

  select('模型与运行')
  let rejectSave
  pendingSave = new Promise((resolve, reject) => { rejectSave = reject })
  save()
  select('插件与技能')
  rejectSave(new Error(error))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failure(), '')
})

test('Agent settings renders read-only native avatars without openAvatarDialog or edit buttons and links to Personalization', () => {
  const openedDialogs = []
  const navigated = []
  const profiles = [
    { id: 'claude', name: 'Claude Code', type: 'claude', origin: 'builtin', defaultModel: 'tclaude-opus-4.6[1m]', avatar: { id: 'gallery/opus' } },
    { id: 'dsh', name: 'DeepSeek Harness', type: 'dsh', origin: 'builtin', defaultModel: 'deepseek-v4.2-flash', avatar: { id: 'gallery/whale' } },
    { id: 'tclaude', name: 'TClaude', type: 'custom', origin: 'custom', defaultModel: 'tclaude-opus-4.6[1m]', avatar: { id: 'gallery/custom' } },
  ]
  const data = { profiles, configuredDefaultProfileId: 'claude', types: { claude: { name: 'Claude' }, custom: { name: 'Custom' } }, sessionIsolation: {} }
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
    useSyncExternalStore: (_sub, read) => read(),
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data, busy: false, error: '' }), load: async () => {}, operate: async () => ({}) }),
    useAgentVersions: () => ({ versions: {}, outcomes: {} }),
    useCliAccessStates: () => ({ states: {}, refresh: () => {} }),
    AgentAvatar: 'AgentAvatar',
    AgentVersionIdentity: 'AgentVersionIdentity',
    AgentUpdateButton: 'AgentUpdateButton',
    AgentUpdateStatus: 'AgentUpdateStatus',
    CliAccessRowAction: 'CliAccessRowAction',
    CliAuthorizationDialog: 'CliAuthorizationDialog',
    AgentModelDefaults: 'AgentModelDefaults',
    SettingsTitle: 'SettingsTitle',
    SettingsAddButton: 'SettingsAddButton',
    SelectField: 'SelectField',
    AdvancedSection: 'AdvancedSection',
    FastSwitch: 'FastSwitch',
    Button: 'Button',
    Modal: 'Modal',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    IconSlidersTwoOutlineRegular: 'sliders',
    IconAgentPresetOutlineRegular: 'preset',
    IconPersonalizationOutlineRegular: 'personalization',
    newDraft: () => ({ name: '', type: 'codex', executable: 'codex', argsText: '[]', envText: '{}' }),
    openAvatarDialog: target => openedDialogs.push(target),
    openSettings: (_slots, section) => navigated.push(section),
    saveDefaultAgent: async () => {},
    transport: { current: 'local' },
    requestedProfile: undefined,
  }
  vm.runInNewContext(between('  function AgentSettingsBody(', '\n  function AvatarChoices('), scope)
  const tree = scope.AgentSettingsBody({
    sessions: {},
    slots: {},
    executionHosts: [],
    onOpenPersonalization: () => navigated.push('personalization'),
  })
  const all = nodes(tree)
  assert.equal(all.some(n => n.props?.className === 'kode-session-avatar-button'), false, 'no editable avatar buttons remain in Agent settings')
  assert.equal(all.some(n => n.props?.className === 'kode-editable-avatar'), false, 'no editable avatar overlay remains')
  assert.equal(all.some(n => String(n.props?.['aria-label'] ?? '').includes('默认头像')), false, 'no default-avatar edit labels remain')
  assert.doesNotMatch(between('  function AgentSettingsBody(', '\n  function AvatarChoices('), /openAvatarDialog|EditableAgentAvatar/, 'AgentSettingsBody source has zero openAvatarDialog or EditableAgentAvatar calls')
  const readonlyAvatars = all.filter(n => n.props?.['data-readonly-avatar'] === 'true')
  assert.equal(readonlyAvatars.length, 3, 'builtin, DSH, and custom Agent rows render read-only native avatars')
  for (const wrapper of readonlyAvatars) {
    assert.equal(wrapper.type, 'span', 'avatar wrapper is a non-interactive span, never a button')
    assert.equal(wrapper.props.onClick, undefined, 'avatar wrapper has no click handler')
    assert.equal(wrapper.children[0].type, 'AgentAvatar')
    assert.equal(wrapper.children[0].props.profile.avatar, null, 'AgentAvatar receives avatar: null to force native built-in icon')
  }
  const jumpBtn = all.find(n => n.type === 'Button' && text(n) === '去个性化配置头像 ↗')
  assert.ok(jumpBtn, 'Agent settings offers a jump button to Personalization')
  jumpBtn.props.onClick()
  assert.deepEqual(navigated, ['personalization'])
  assert.deepEqual(openedDialogs, [])
})

test('Agent settings tucks default model and session isolation into each Agent settings panel and preserves requestedProfile deep-link', async () => {
  const makeHarness = ({ profiles, sessionIsolation = {}, cliAccessStates = {}, loaded = true, initialRequestedProfile = undefined, operateImpl } = {}) => {
    const state = []
    let cursor = 0
    const effects = []
    const operations = []
    const navigated = []
    const versionRefreshes = []
    let accessStates = { ...cliAccessStates }
    const data = loaded ? {
      profiles,
      configuredDefaultProfileId: profiles[0]?.id ?? '',
      types: {
        codex: { name: 'Codex', executable: 'codex' },
        claude: { name: 'Claude', executable: 'claude' },
        custom: { name: 'Custom', executable: '' },
      },
      sessionIsolation,
    } : null
    const scope = {
      React: { Fragment: 'fragment' },
      h, kodeT,
      useState(initial) {
        const index = cursor++
        if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial
        return [state[index], next => { state[index] = typeof next === 'function' ? next(state[index]) : next }]
      },
      useEffect(fn) { effects.push(fn) },
      useSyncExternalStore: (_sub, read) => read(),
      directory: () => ({
        subscribe: () => () => {},
        getSnapshot: () => ({ data, busy: false, error: '' }),
        load: async () => {},
        operate: async body => {
          operations.push(body)
          if (operateImpl) return await operateImpl(body)
          if (body.action === 'set-session-isolation') {
            data.sessionIsolation = { ...data.sessionIsolation, [body.profileId]: body.isolated }
            return { sessionIsolation: data.sessionIsolation }
          }
          return { profile: body.profile }
        },
      }),
      useAgentVersions: () => ({ versions: {}, outcomes: {}, refresh: () => versionRefreshes.push(true) }),
      useCliAccessStates: () => ({
        states: accessStates,
        refresh: () => {},
        update: (profileId, value) => { accessStates = { ...accessStates, [profileId]: value } },
      }),
      AgentAvatar: 'AgentAvatar',
      AgentVersionIdentity: 'AgentVersionIdentity',
      AgentUpdateButton: 'AgentUpdateButton',
      AgentUpdateStatus: 'AgentUpdateStatus',
      CliAccessRowAction: 'CliAccessRowAction',
      CliAuthorizationDialog: 'CliAuthorizationDialog',
      AgentModelDefaults: 'AgentModelDefaults',
      SettingsTitle: 'SettingsTitle',
      SettingsAddButton: 'SettingsAddButton',
      SelectField: 'SelectField',
      AdvancedSection: 'AdvancedSection',
      FastSwitch: 'FastSwitch',
      Button: 'Button',
      Modal: 'Modal',
      Failure: 'Failure',
      LoadingStatus: 'LoadingStatus',
      SkeletonBar: 'SkeletonBar',
      IconSlidersTwoOutlineRegular: 'sliders',
      IconAgentPresetOutlineRegular: 'preset',
      IconPersonalizationOutlineRegular: 'personalization',
      newDraft: () => ({ name: '', type: 'codex', executable: 'codex', argsText: '[]', envText: '{}' }),
      openSettings: (_slots, section) => navigated.push(section),
      saveDefaultAgent: async () => {},
      transport: { current: 'local' },
      requestedProfile: initialRequestedProfile,
    }
    vm.runInNewContext(between('  function AgentSettingsBody(', '\n  function AvatarChoices('), scope)
    const render = () => {
      cursor = 0
      effects.length = 0
      const tree = scope.AgentSettingsBody({ sessions: {}, slots: {}, executionHosts: [] })
      for (const fn of effects.splice(0)) fn()
      return tree
    }
    return {
      render,
      operations,
      navigated,
      versionRefreshes,
      scope,
      setAccessState: (profileId, value) => { accessStates = { ...accessStates, [profileId]: value } },
    }
  }

  const profiles = [
    { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin', args: [], env: {} },
    { id: 'codex-env', name: 'Env Codex', type: 'codex', origin: 'builtin', args: [], env: { CODEX_HOME: '/custom/codex' } },
    { id: 'dsh', name: 'DeepSeek Harness', type: 'dsh', origin: 'builtin' },
    { id: 'tclaude', name: 'TClaude', type: 'claude', origin: 'custom', executable: 'tclaude', args: [], env: {} },
  ]

  // 1. Skeleton aligns to 设置 + 更新 without outer 默认模型 button
  {
    const { render } = makeHarness({ profiles, loaded: false })
    const all = nodes(render())
    const skeletonBtns = all.filter(n => n.type === 'Button' && n.props.tabIndex === -1).map(n => text(n))
    assert.ok(skeletonBtns.includes('设置'))
    assert.ok(skeletonBtns.includes('更新'))
    assert.equal(skeletonBtns.includes('默认模型'), false)
  }

  // 2. Default list keeps 默认模型 & 独立会话存储 hidden; clicking 设置 reveals them inside the panel
  {
    const { render, operations, navigated } = makeHarness({ profiles, sessionIsolation: { codex: false, tclaude: true } })
    let tree = render()
    let all = nodes(tree)
    assert.equal(text(tree).includes('独立会话存储'), false, 'main list does not directly expose 独立会话存储')
    assert.equal(all.some(n => n.type === 'Button' && text(n) === '默认模型'), false, 'main list has no standalone 默认模型 button')
    assert.equal(all.some(n => n.type === 'Button' && text(n) === '编辑'), false, 'custom Agent row merges 编辑 into 设置')
    assert.equal(all.some(n => n.type === 'AgentModelDefaults'), false, 'no AgentModelDefaults rendered while collapsed')
    assert.equal(all.some(n => n.type === 'input' && n.props.type === 'checkbox'), false, 'no native checkbox in Agent settings')

    // DSH upgrades 模型设置 to 模型与账号 sub-settings entry and opens its default model inside 设置
    const dshModelsBtn = all.find(n => n.type === 'Button' && n.props['aria-label'] === '编辑 DeepSeek Harness')
    assert.ok(dshModelsBtn)
    assert.equal(text(dshModelsBtn), '模型与账号')
    dshModelsBtn.props.onClick()
    assert.deepEqual(navigated, ['models'])

    const dshSettingsBtn = all.find(n => n.type === 'Button' && n.props['aria-label'] === '设置 DeepSeek Harness')
    assert.ok(dshSettingsBtn)
    dshSettingsBtn.props.onClick()
    tree = render()
    const dshPanel = nodes(tree).find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.ok(dshPanel)
    assert.equal(nodes(dshPanel).some(n => n.type === 'AgentModelDefaults' && n.props.profile.id === 'dsh'), true)
    assert.equal(text(dshPanel).includes('独立会话存储'), false, 'DSH does not show session isolation')

    // Built-in Codex: clicking 设置 shows AgentModelDefaults + 独立会话存储 FastSwitch
    const codexBtn = nodes(tree).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Codex')
    assert.equal(text(codexBtn), '设置')
    codexBtn.props.onClick()
    tree = render()
    all = nodes(tree)
    assert.equal(text(all.find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Codex')), '收起')
    const codexPanel = all.find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.ok(codexPanel)
    assert.equal(codexPanel.props['aria-label'], 'Codex 设置')
    const modelDefaults = nodes(codexPanel).find(n => n.type === 'AgentModelDefaults')
    assert.ok(modelDefaults)
    assert.equal(modelDefaults.props.profile.id, 'codex')
    assert.equal(modelDefaults.props.note, true)
    assert.match(text(codexPanel), /独立会话存储/)
    const isolationSwitch = nodes(codexPanel).find(n => n.type === 'FastSwitch')
    assert.ok(isolationSwitch)
    assert.equal(isolationSwitch.props.checked, false)
    assert.equal(isolationSwitch.props.disabled, false)
    assert.equal(isolationSwitch.props.label, 'Codex 独立会话存储')
    isolationSwitch.props.onChange(true)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual({ ...operations.at(-1) }, { action: 'set-session-isolation', profileId: 'codex', isolated: true })

    // Built-in with custom CODEX_HOME override disables switch and explains why inside the panel
    nodes(tree).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Env Codex').props.onClick()
    tree = render()
    const envPanel = nodes(tree).find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.match(text(envPanel), /已在环境变量中自定义 CODEX_HOME，此开关不生效。/)
    assert.equal(nodes(envPanel).find(n => n.type === 'FastSwitch').props.disabled, true)

    // Custom Agent TClaude: clicking 设置 shows AgentModelDefaults + 独立会话存储 outside <form> + config form inside .kode-agent-editor
    nodes(tree).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 TClaude').props.onClick()
    tree = render()
    const customPanel = nodes(tree).find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.ok(customPanel)
    assert.equal(customPanel.props['aria-label'], 'TClaude 设置')
    const customModelDefaults = nodes(customPanel).find(n => n.type === 'AgentModelDefaults')
    assert.ok(customModelDefaults)
    assert.equal(customModelDefaults.props.profile.id, 'tclaude')
    assert.equal(customModelDefaults.props.note, false, 'custom Agent avoids repeating the new-session note when form is open')
    const customSwitch = nodes(customPanel).find(n => n.type === 'FastSwitch')
    assert.ok(customSwitch)
    assert.equal(customSwitch.props.checked, true)
    const form = nodes(customPanel).find(n => n.type === 'form' && n.props.id === 'kode-agent-form')
    assert.ok(form, 'custom Agent panel renders config form')
    assert.equal(nodes(form).some(n => n.type === 'AgentModelDefaults' || n.type === 'FastSwitch'), false, 'async model defaults and isolation live outside the form')

    // Form validation error is not swallowed when toggling session isolation
    const envTextarea = nodes(form).find(n => n.type === 'textarea')
    envTextarea.props.onChange({ target: { value: '{bad json' } })
    tree = render()
    nodes(tree).find(n => n.type === 'form' && n.props.id === 'kode-agent-form').props.onSubmit({ preventDefault() {} })
    tree = render()
    assert.match(nodes(tree).find(n => n.type === 'form').children.find(n => n?.type === 'Failure').props.text, /JSON 格式有误/)
    nodes(tree).find(n => n.type === 'FastSwitch').props.onChange(false)
    await new Promise(resolve => setImmediate(resolve))
    tree = render()
    assert.match(nodes(tree).find(n => n.type === 'form').children.find(n => n?.type === 'Failure').props.text, /JSON 格式有误/, 'toggling isolation keeps form validation error visible')

    // Cancel closes the panel
    const cancelBtn = nodes(tree).find(n => n.type === 'Button' && text(n) === '取消')
    cancelBtn.props.onClick()
    tree = render()
    assert.equal(nodes(tree).some(n => n.props?.className === 'kode-agent-settings-panel'), false)
  }

  // 3. requestedProfile deep-link opens the target Agent's settings panel (both custom and builtin)
  {
    const { render } = makeHarness({ profiles, initialRequestedProfile: 'tclaude' })
    render()
    const afterEffect = render()
    const panel = nodes(afterEffect).find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.ok(panel, 'requestedProfile opens custom Agent settings panel')
    assert.equal(panel.props['aria-label'], 'TClaude 设置')
    assert.ok(nodes(panel).find(n => n.type === 'AgentModelDefaults' && n.props.profile.id === 'tclaude'))
    assert.ok(nodes(panel).find(n => n.type === 'form' && n.props.id === 'kode-agent-form'))
  }
  {
    const { render } = makeHarness({ profiles, initialRequestedProfile: 'codex' })
    render()
    const afterEffect = render()
    const panel = nodes(afterEffect).find(n => n.props?.className === 'kode-agent-settings-panel')
    assert.ok(panel, 'requestedProfile opens builtin Agent settings panel')
    assert.equal(panel.props['aria-label'], 'Codex 设置')
    assert.ok(nodes(panel).find(n => n.type === 'AgentModelDefaults' && n.props.profile.id === 'codex'))
    assert.ok(nodes(panel).find(n => n.type === 'FastSwitch'))
  }

  // 4. Uninstalled & canInstall: true rows render only CliAccessRowAction, collapse open drawers, and restore full actions after install
  {
    const rowProfiles = [
      { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin', executable: 'codex', args: [], env: {} },
      { id: 'claude', name: 'Claude Code', type: 'claude', origin: 'builtin', executable: 'claude', args: [], env: {} },
      { id: 'agy', name: 'Antigravity', type: 'antigravity', origin: 'builtin', executable: 'agy', args: [], env: {} },
      { id: 'cursor', name: 'Cursor', type: 'cursor', origin: 'builtin', executable: 'agent', args: [], env: {} },
      { id: 'dsh', name: 'DeepSeek Harness', type: 'dsh', origin: 'builtin' },
      { id: 'custom-installable', name: 'Custom Codex', type: 'codex', origin: 'custom', executable: 'codex', args: [], env: {} },
      { id: 'custom-manual', name: 'Broken Custom', type: 'custom', origin: 'custom', executable: '/bad/path/cli', args: [], env: {} },
    ]
    const { render, setAccessState, versionRefreshes } = makeHarness({
      profiles: rowProfiles,
      cliAccessStates: {
        codex: { installed: false, canInstall: true, login: 'unknown' },
        claude: { installed: true, canInstall: false, canLogin: true, login: 'signed-in' },
        // agy left undefined (checking)
        cursor: { error: 'probe failed' },
        'custom-installable': { installed: false, canInstall: true, login: 'unknown' },
        'custom-manual': { installed: false, canInstall: false, login: 'unknown' },
      },
    })

    const rowOf = (tree, profileName) => nodes(tree).find(n =>
      n.type === 'li' && n.props?.className === 'kode-agent-row' &&
      nodes(n).some(c => c.type === 'AgentVersionIdentity' && c.props?.profile?.name === profileName))
    const actionsOf = (tree, profileName) => nodes(rowOf(tree, profileName)).find(n => n.props?.className === 'kode-agent-row-actions')

    let tree = render()

    // Uninstalled + canInstall:true (builtin & custom): only CliAccessRowAction, no 设置 or AgentUpdateButton
    for (const name of ['Codex', 'Custom Codex']) {
      const actions = actionsOf(tree, name)
      assert.equal(actions.children.length, 1, `${name} renders single action`)
      assert.equal(actions.children[0].type, 'CliAccessRowAction', `${name} renders only CliAccessRowAction`)
      assert.equal(nodes(actions).some(n => n.type === 'Button' || n.type === 'AgentUpdateButton'), false, `${name} hides 设置 and 更新`)
    }

    // Uninstalled + canInstall:false custom Agent: keeps 设置 so user can fix executable path or delete
    {
      const actions = actionsOf(tree, 'Broken Custom')
      assert.ok(nodes(actions).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Broken Custom'), 'canInstall:false custom Agent retains 设置')
    }

    // Installed / checking (undefined) / error rows keep 设置 + AgentUpdateButton + CliAccessRowAction
    for (const name of ['Claude Code', 'Antigravity', 'Cursor']) {
      const actions = actionsOf(tree, name)
      assert.ok(nodes(actions).find(n => n.type === 'Button' && n.props['aria-label'] === `设置 ${name}`), `${name} keeps 设置`)
      assert.ok(nodes(actions).find(n => n.type === 'AgentUpdateButton'), `${name} keeps AgentUpdateButton`)
      assert.ok(nodes(actions).find(n => n.type === 'CliAccessRowAction'), `${name} keeps CliAccessRowAction`)
    }

    // DSH row remains untouched (设置 + 模型设置 + AgentUpdateButton)
    {
      const dshActions = actionsOf(tree, 'DeepSeek Harness')
      assert.ok(nodes(dshActions).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 DeepSeek Harness'))
      assert.ok(nodes(dshActions).find(n => n.type === 'Button' && n.props['aria-label'] === '编辑 DeepSeek Harness'))
      assert.ok(nodes(dshActions).find(n => n.type === 'AgentUpdateButton'))
    }

    // Open Antigravity settings while checking (undefined), then resolve as uninstalled+canInstall:true -> drawer closes cleanly
    nodes(actionsOf(tree, 'Antigravity')).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Antigravity').props.onClick()
    tree = render()
    assert.ok(nodes(rowOf(tree, 'Antigravity')).find(n => n.props?.className === 'kode-agent-settings-panel'))
    setAccessState('agy', { installed: false, canInstall: true, login: 'unknown' })
    tree = render()
    assert.equal(nodes(tree).some(n => n.props?.className === 'kode-agent-settings-panel'), false, 'drawer hides immediately when row becomes install-only')
    tree = render() // flush closeProfileSettings effect state

    // Completing install via CliAuthorizationDialog onUpdate restores full button group without reopening stale drawer
    actionsOf(tree, 'Antigravity').children[0].props.onOpen('install')
    tree = render()
    const dialog = nodes(tree).find(n => n.type === 'CliAuthorizationDialog')
    assert.ok(dialog)
    assert.equal(dialog.props.profile.id, 'agy')
    dialog.props.onUpdate('agy', { installed: true, canInstall: false, canLogin: true, login: 'signed-out' })
    tree = render()
    const restoredActions = actionsOf(tree, 'Antigravity')
    assert.ok(nodes(restoredActions).find(n => n.type === 'Button' && n.props['aria-label'] === '设置 Antigravity'))
    assert.ok(nodes(restoredActions).find(n => n.type === 'AgentUpdateButton'))
    assert.ok(nodes(restoredActions).find(n => n.type === 'CliAccessRowAction'))
    assert.equal(nodes(rowOf(tree, 'Antigravity')).some(n => n.props?.className === 'kode-agent-settings-panel'), false, 'closed drawer stays closed after install')
    assert.equal(versionRefreshes.length, 1, 'transitioning from uninstalled to installed refreshes version state')
  }
})

test('communication rows and RelayToggle render compact 16px peer avatars from partner roster, directory, or avatarRules', () => {
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 'partner-sess' }, title: 'MR 审查伙伴' },
      { address: { node_id: 'local', session_id: 'rule-sess' }, title: 'Opus 协助', agent: 'Claude Code', agent_id: 'claude', agent_type: 'claude', model: 'tclaude-opus-4.6[1m]' },
      { address: { node_id: 'n3', session_id: 'remote-plain' }, title: '无元数据对端' },
    ],
    error: '',
  }
  const local = { byId: { here: { title: '当前主会话' } } }
  const rules = [{ id: 'r1', enabled: true, agents: ['*'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/opus-rule' }]
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' }, ...icons,
    IconClockOutlineRegular: 'clock', IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'read', IconMailUnreadOutlineRegular: 'unread',
    useSyncExternalStore: (_sub, get) => get(), useEffect() {}, useState: v => [v, () => {}], refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [{ id: 'b1', name: 'MR 审查伙伴', main_session_id: 'partner-sess', avatar: 'gallery/partner-bot', sessions: [{ id: 'partner-sess' }] }], agents: [] }),
    botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    useAvatarRules: () => ({ rules, loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/opus-rule', name: 'Opus Rule' }] }),
    resolveProfileWithAvatarRules: ({ profile, model, rules: list, explicitAvatar }) => {
      if (explicitAvatar?.id) return { ...profile, avatar: explicitAvatar }
      const hit = list?.find(r => r.enabled && String(model || '').includes('opus'))
      return { ...profile, avatar: hit ? { id: hit.avatarId } : null }
    },
    AgentAvatar: 'AgentAvatar',
    BotAvatar: 'BotAvatar',
    relayTime: () => undefined,
    PanelList: 'panel-list', SessionPanelRow: 'row', cardKey: id => id,
  }
  vm.runInNewContext([
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function HistoricalRelay('),
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayKind(', '  function KodeCommunication('),
  ].join('\n'), scope)

  const messages = [
    { id: 'm1', direction: 'sent', nodeId: 'local', sessionId: 'partner-sess', title: '请审查', content: 'body' },
    { id: 'm2', direction: 'received', nodeId: 'local', sessionId: 'rule-sess', title: '回复结果', content: 'body' },
    { id: 'm3', direction: 'received', nodeId: 'n3', sessionId: 'remote-plain', title: '纯文本消息', content: 'body' },
  ]
  // CommunicationRows: To/From -> clickable [16px peer avatar + peer.name] link for local peers; plain non-clickable text when non-jumpable
  const opened = []
  scope.workspaceDirectoryStore = { getSnapshot: scope.useWorkspaceDirectory }
  scope.transport = { current: 'local' }
  scope.switchHost = (_, { sessionId }) => opened.push(sessionId)
  const commTree = scope.CommunicationRows({ sessionId: 'here', sessions: { list: { subscribe() {}, getSnapshot: () => local } }, messages })
  const captured = nodes(commTree).find(node => node.type === 'panel-list').props
  const [partnerRow, ruleRow, plainRow] = messages.map(row => captured.renderRow(row).props)

  assert.equal(partnerRow.detailInteractive, true)
  assert.equal(partnerRow.detail.children.length, 2)
  assert.equal(partnerRow.detail.children[1].type, 'button')
  assert.equal(partnerRow.detail.children[1].props.className, 'kode-relay-peer-link')
  assert.equal(partnerRow.detail.children[1].children[0].props.className, 'kode-relay-peer-avatar')
  assert.equal(partnerRow.detail.children[1].children[0].children[0].type, 'BotAvatar')
  assert.equal(partnerRow.detail.children[1].children[0].children[0].props.size, 16)
  assert.equal(partnerRow.detail.children[1].children[0].children[0].props.bot.id, 'b1')
  assert.equal(partnerRow.detail.children[1].children[0].children[0].props.showStatus, false)
  assert.equal(partnerRow.detail.children[1].children[1].props.className, 'kode-relay-peer-name')
  let stopped = false
  partnerRow.detail.children[1].props.onClick({ stopPropagation() { stopped = true } })
  assert.equal(stopped, true)
  assert.deepEqual(opened, ['partner-sess'])

  assert.equal(ruleRow.detailInteractive, true)
  assert.equal(ruleRow.detail.children.length, 2)
  assert.equal(ruleRow.detail.children[1].props.className, 'kode-relay-peer-link')
  assert.equal(ruleRow.detail.children[1].children[0].props.className, 'kode-relay-peer-avatar')
  assert.equal(ruleRow.detail.children[1].children[0].children[0].type, 'AgentAvatar')
  assert.equal(ruleRow.detail.children[1].children[0].children[0].props.size, 16)
  assert.equal(ruleRow.detail.children[1].children[0].children[0].props.profile.avatar.id, 'gallery/opus-rule')
  assert.equal(ruleRow.detail.children[1].children[1].props.className, 'kode-relay-peer-name')

  assert.equal(plainRow.detailInteractive, false)
  assert.equal(plainRow.detail.children.length, 2, 'no empty avatar placeholder when peer metadata is absent')
  assert.equal(plainRow.detail.children[1].props.className, 'kode-relay-peer-name')

  // Split SessionPanelRow avoids nested buttons and never expands inline .kode-panel-detail
  assert.equal(nodes(commTree).find(n => n.props?.className === 'kode-panel-detail'), undefined)
  scope.Tooltip = 'tooltip'
  vm.runInNewContext(between('  function SessionPanelRow(', '  function SessionGitLocation('), scope)
  let rowJumped = 0
  const splitRow = scope.SessionPanelRow({ ...partnerRow, onClick: () => { rowJumped++ } })
  const splitBody = nodes(splitRow).find(n => n.props?.className === 'kode-panel-split-body')
  assert.equal(splitBody.type, 'span')
  const toggleBtn = nodes(splitBody).find(n => n.props?.className === 'kode-panel-split-toggle')
  assert.equal(toggleBtn.type, 'button')
  const jumpBtn = nodes(splitBody).find(n => n.props?.className === 'kode-relay-peer-link')
  assert.equal(nodes(toggleBtn).find(n => n.props?.className === 'kode-relay-peer-link'), undefined, 'jump button is never nested inside toggle button')
  jumpBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(opened, ['partner-sess', 'partner-sess'])
  assert.equal(rowJumped, 0)
  toggleBtn.props.onClick({})
  assert.equal(rowJumped, 1)

  // RelayCard / RelayToggle renders 16px peer avatar left of <strong>peer.name</strong> inside clickable .kode-relay-peer-link for local peers
  const nameOf = scope.useNames({ list: { subscribe() {}, getSnapshot: () => local } })
  const card = scope.RelayCard({
    relay: { id: 'r-in', address: 'local/rule-sess', title: '进展同步', content: 'done' },
    nameOf,
    sessionId: 'here',
  })
  const toggleProps = nodes(card).find(n => n.type === scope.RelayToggle).props
  const toggleTree = scope.RelayToggle(toggleProps)
  assert.equal(toggleTree.type, 'div', 'RelayToggle uses non-button container to avoid nested buttons')
  const peerLine = nodes(toggleTree).find(n => n.props?.className === 'kode-relay-peer-line')
  assert.equal(peerLine.children[0].props.className, 'kode-relay-peer-label')
  const inlineLink = peerLine.children[1]
  assert.equal(inlineLink.type, 'button')
  assert.equal(inlineLink.props.className, 'kode-relay-peer-link is-inline')
  assert.equal(inlineLink.children[0].props.className, 'kode-relay-peer-avatar')
  assert.equal(inlineLink.children[0].children[0].type, 'AgentAvatar')
  assert.equal(inlineLink.children[0].children[0].props.size, 16)
  assert.equal(inlineLink.children[0].children[0].props.profile.avatar.id, 'gallery/opus-rule')
  assert.equal(inlineLink.children[1].type, 'strong')
  assert.equal(text(inlineLink.children[1]), 'Opus 协助')
  assert.equal(inlineLink.children[2].props.className, 'kode-relay-peer-ext')

  // Bot sender in RelayCard suppresses status dot so the 16px circular peer avatar is never clipped
  const botCard = scope.RelayCard({
    relay: { id: 'r-bot', address: 'local/partner-sess', title: '伙伴推送', content: 'hi' },
    nameOf,
    sessionId: 'here',
  })
  const botToggleProps = nodes(botCard).find(n => n.type === scope.RelayToggle).props
  const botPeerLine = nodes(scope.RelayToggle(botToggleProps)).find(n => n.props?.className === 'kode-relay-peer-line')
  const botInlineLink = botPeerLine.children[1]
  assert.equal(botInlineLink.type, 'button')
  assert.equal(botInlineLink.children[0].props.className, 'kode-relay-peer-avatar')
  assert.equal(botInlineLink.children[0].children[0].type, 'BotAvatar')
  assert.equal(botInlineLink.children[0].children[0].props.size, 16)
  assert.equal(botInlineLink.children[0].children[0].props.showStatus, false)
})

test('relay peer avatar and compact kanban bot avatars omit the status dot while default BotAvatar keeps live status', () => {
  let statuses = new Map([['main-1', { running: true }]])
  let statusSubscribeCount = 0
  const bot = { id: 'b1', name: 'MR 审查伙伴', agent_type: 'claude', avatar: 'gallery/partner-bot', main_session_id: 'main-1', sessions: [{ id: 'main-1' }, { id: 'child-1' }] }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment', useRef: () => ({ current: null }) },
    useState: val => [typeof val === 'function' ? val() : val, () => {}],
    useEffect() {},
    useSyncExternalStore: (sub, get) => { const unsub = sub(() => {}); unsub?.(); return get() },
    useAvatarLibrary: () => ({ loaded: true, avatars: [{ id: 'gallery/partner-bot', name: 'Partner' }] }),
    avatarAnimationStatus: status => status,
    avatarAnimationFrames: () => [],
    transport: { current: 'local', path: url => url },
    FishLogo: 'FishLogo', IconAgentPresetOutlineRegular: 'PresetIcon',
    IconSearchOutlineRegular: 'search', IconPlusOutlineRegular: 'plus', IconCloseOutlineRegular: 'close',
    Button: 'Button', Input: 'Input', KodeTextarea: 'KodeTextarea', KodeSearchInput: 'KodeSearchInput',
    SelectField: 'SelectField', Failure: 'Failure', LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar',
    WorkspaceAccessDetails: 'WorkspaceAccessDetails',
    TASK_STATUS_OPTIONS: [], shortTime: () => '12:00',
    botsSnapshot: { data: { workspaces: [] } },
    useWatches: () => ({ data: { tasks: [{ id: 't1', bot: 'b1', status: 'in_progress', title: '跟进 MR' }], runs: [], watches: [] } }),
    taskAct: async () => {},
    botLinkedSessionIds: row => [row.main_session_id, ...(row.sessions ?? []).map(s => s.id)].filter(Boolean),
    avatarContext: {
      get: name => name === 'uiSession' ? {
        sessionStatus: {
          subscribe: () => { statusSubscribeCount += 1; return () => {} },
          getSnapshot: () => statuses,
        },
      } : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    },
  }
  vm.runInNewContext([
    between('  // Shared UI primitives built on top of upstream', '  function AdvancedSection('),
    statusSource,
    between('  function AgentAvatar(', '  async function stageAvatarPrompt('),
    between('  /** Unread bot notifications', '  function BotsSidebarSection('),
    between('  function botProfile(', '  /** The session currently shown'),
    between('  function renderRelayPeerAvatar(', '  // Presentation only'),
    between('  const KANBAN_COLUMNS = [', '  const BOT_SLUG = '),
  ].join('\n'), scope)

  // Relay peer avatar (16px): passes showStatus=false, does not subscribe to live status, and renders no dot/ring
  const relayWrap = scope.renderRelayPeerAvatar({ kind: 'bot', bot }, 16)
  assert.equal(relayWrap.props.className, 'kode-relay-peer-avatar')
  const relayBotEl = relayWrap.children[0]
  assert.equal(relayBotEl.type, scope.BotAvatar)
  assert.equal(relayBotEl.props.showStatus, false)
  const relayAgentEl = scope.BotAvatar(relayBotEl.props)
  assert.equal(relayAgentEl.type, scope.AgentAvatar)
  assert.equal(relayAgentEl.props.status, 'idle')
  assert.equal(statusSubscribeCount, 0, 'showStatus=false avoids subscribing to session status updates')
  const relayRendered = scope.AgentAvatar(relayAgentEl.props)
  assert.equal(relayRendered.props['data-avatar-state'], 'idle')
  assert.equal(nodes(relayRendered).some(n => n.props?.className === 'kode-agent-avatar-dot'), false)
  assert.equal(nodes(relayRendered).some(n => n.props?.className === 'kode-agent-avatar-face'), false)

  // Defensive AgentAvatar fallback branches in renderRelayPeerAvatar also pass explicit status='idle'
  const agentRelayWrap = scope.renderRelayPeerAvatar({ kind: 'agent', profile: { type: 'claude' }, host: 'local' }, 16)
  assert.equal(agentRelayWrap.props.className, 'kode-relay-peer-avatar')
  assert.equal(agentRelayWrap.children[0].type, scope.AgentAvatar)
  assert.equal(agentRelayWrap.children[0].props.status, 'idle')

  const savedBotAvatar = scope.BotAvatar
  scope.BotAvatar = undefined
  try {
    const fallbackBotWrap = scope.renderRelayPeerAvatar({ kind: 'bot', bot }, 16)
    assert.equal(fallbackBotWrap.props.className, 'kode-relay-peer-avatar')
    assert.equal(fallbackBotWrap.children[0].type, scope.AgentAvatar)
    assert.equal(fallbackBotWrap.children[0].props.status, 'idle')
  } finally {
    scope.BotAvatar = savedBotAvatar
  }

  // Also stays dot-free under awaiting and delegating states
  for (const next of [
    new Map([['main-1', { pendingInteraction: { kind: 'approval' } }]]),
    new Map([['child-1', { running: true }]]),
  ]) {
    statuses = next
    const rendered = scope.AgentAvatar(scope.BotAvatar({ bot, size: 16, showStatus: false }).props)
    assert.equal(rendered.props['data-avatar-state'], 'idle')
    assert.equal(nodes(rendered).some(n => n.props?.className === 'kode-agent-avatar-dot'), false)
  }

  // Default BotAvatar (sidebar / partner card) still shows live status dot and ring
  statuses = new Map([['main-1', { running: true }]])
  const liveAgentEl = scope.BotAvatar({ bot, size: 32 })
  assert.equal(liveAgentEl.props.status, 'running')
  assert.ok(statusSubscribeCount > 0)
  const liveRendered = scope.AgentAvatar(liveAgentEl.props)
  assert.equal(liveRendered.props['data-avatar-state'], 'running')
  assert.equal(nodes(liveRendered).some(n => n.props?.className === 'kode-agent-avatar-dot'), true)
  assert.equal(nodes(liveRendered).some(n => n.props?.className === 'kode-agent-avatar-face'), true)

  // Compact KanbanCard header (18px) and BotsKanbanBoard filter chip (16px) also disable status dot
  const kanbanCard = scope.KanbanCard({ item: { kind: 'task', task: { id: 't1', status: 'in_progress', title: 'T' }, time: 1 }, bot, showBot: true, ui: () => null, busy: false, onAct: async () => {} })
  const kanbanCardAvatar = nodes(kanbanCard).find(n => n.type === scope.BotAvatar)
  assert.equal(kanbanCardAvatar.props.size, 18)
  assert.equal(kanbanCardAvatar.props.showStatus, false)

  const board = scope.BotsKanbanBoard({ data: { bots: [bot, { ...bot, id: 'b2', name: '助手 B' }] }, ui: () => null })
  const expandPrimitives = node => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expandPrimitives)
    if (node.type === scope.KodeFilterChips) return expandPrimitives(node.type(node.props))
    return { ...node, children: (node.children ?? []).map(expandPrimitives) }
  }
  const chipAvatars = nodes(expandPrimitives(board)).filter(n => n.type === scope.BotAvatar)
  assert.equal(chipAvatars.length, 2)
  assert.ok(chipAvatars.every(node => node.props.size === 16 && node.props.showStatus === false))
  assert.match(source, /\.kode-kanban-who>span:not\(\.kode-agent-avatar\)\{overflow:hidden;text-overflow:ellipsis;white-space:nowrap\}/)
})

test('adopted partner child session s-child uses its own avatarRules avatar (DeepSeek娘) in resolveRelayPeerAvatar, RelayToggle, MessagingTool, and CommunicationRows instead of parent partner avatar', () => {
  const partnerBot = {
    id: 'bot-kanade',
    name: '小奏-Kode',
    avatar: 'gallery/立华奏',
    main_session_id: 's-main',
    sessions: [
      { id: 's-main', kind: 'main', title: '小奏-Kode' },
      { id: 's-child', kind: 'adopted', title: '子会话：修复头像', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
    ],
  }
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-main' }, title: '小奏-Kode', avatar: { id: 'gallery/立华奏', url: '/api/kode/avatars/media?avatar=gallery%2F%E7%AB%8B%E5%8D%8E%E5%A5%8F&state=idle' } },
      { address: { node_id: 'local', session_id: 's-child' }, title: '子会话：修复头像', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash', avatar: { id: null, url: '/api/kode/avatars/media?type=codex&state=idle' } },
    ],
    error: '',
  }
  const local = { byId: { 's-main': { title: '小奏-Kode' }, 's-child': { title: '子会话：修复头像' } } }
  const rules = [
    { id: 'r-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
  ]
  const avatars = [
    { id: 'gallery/立华奏', name: '立华奏' },
    { id: 'gallery/DeepSeek娘', name: 'DeepSeek娘' },
  ]
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' }, ...icons,
    IconClockOutlineRegular: 'clock', IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'read', IconMailUnreadOutlineRegular: 'unread',
    useSyncExternalStore: (_sub, get) => get(), useEffect() {}, useState: v => [v, () => {}], refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [partnerBot], agents: [] }),
    botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    useAvatarRules: () => ({ rules, loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    AgentAvatar: 'AgentAvatar',
    BotAvatar: 'BotAvatar',
    Failure: 'Failure',
    textContent: v => typeof v === 'string' ? v : '',
    relayTime: () => undefined,
    PanelList: 'panel-list', SessionPanelRow: 'row', cardKey: id => id,
    avatarContext: new Map([['uiWorkspace', { openSession() {} }]]),
  }
  vm.runInNewContext([
    between('  function normalizeModelForAvatarRules(', '  let avatarRulesState ='),
    '  const avatarRulesState = { rules: [] }\n',
    between('  function avatarArtworkById(', '  function avatarRulePreviewProfile('),
    between('  // ── Profile-card child rows', '  function shortModelLabel('),
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function HistoricalRelay('),
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayKind(', '  function KodeCommunication('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)

  // 1. resolveRelayPeerAvatar: s-main -> partner bot (立华奏); s-child -> kind:'agent' (DeepSeek娘)
  const mainPeer = scope.resolveRelayPeerAvatar({ nodeId: 'local', sessionId: 's-main', names: directory, local, workspaceDirectory: { current: 'local', hosts: [] }, roster: { bots: [partnerBot], agents: [] }, avatarRules: rules, avatars })
  assert.equal(mainPeer.kind, 'bot')
  assert.equal(mainPeer.bot.id, 'bot-kanade')
  assert.equal(mainPeer.bot.avatar, 'gallery/立华奏')

  const childPeer = scope.resolveRelayPeerAvatar({ nodeId: 'local', sessionId: 's-child', names: directory, local, workspaceDirectory: { current: 'local', hosts: [] }, roster: { bots: [partnerBot], agents: [] }, avatarRules: rules, avatars })
  assert.equal(childPeer.kind, 'agent')
  assert.equal(childPeer.profile.avatar.id, 'gallery/DeepSeek娘')

  // 2. CommunicationRows: s-main sending "To s-child" renders DeepSeek娘 AgentAvatar, not 小奏-Kode BotAvatar
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => local } }
  const sentToChild = [{ id: 'm1', direction: 'sent', nodeId: 'local', sessionId: 's-child', title: '派发任务', content: '请修复' }]
  const mainComm = nodes(scope.CommunicationRows({ sessionId: 's-main', sessions: sessionsApi, messages: sentToChild })).find(node => node.type === 'panel-list').props
  const toChildRow = mainComm.renderRow(sentToChild[0]).props
  assert.equal(text(toChildRow.detail.children[0]), 'To')
  assert.equal(toChildRow.detail.children[1].children[0].children[0].type, 'AgentAvatar')
  assert.equal(toChildRow.detail.children[1].children[0].children[0].props.profile.avatar.id, 'gallery/DeepSeek娘')
  assert.equal(text(toChildRow.detail.children[1].children[1]), '子会话：修复头像')

  // Inbound "From s-main" inside s-child still renders 小奏-Kode BotAvatar
  const fromMain = [{ id: 'm2', direction: 'received', nodeId: 'local', sessionId: 's-main', title: '派发任务', content: '请修复' }]
  const childComm = nodes(scope.CommunicationRows({ sessionId: 's-child', sessions: sessionsApi, messages: fromMain })).find(node => node.type === 'panel-list').props
  const fromMainRow = childComm.renderRow(fromMain[0]).props
  assert.equal(text(fromMainRow.detail.children[0]), 'From')
  assert.equal(fromMainRow.detail.children[1].children[0].children[0].type, 'BotAvatar')
  assert.equal(fromMainRow.detail.children[1].children[0].children[0].props.bot.id, 'bot-kanade')

  // 3. Inline MessagingTool (kode_sessions_send from s-main to s-child) -> RelayToggle shows To + DeepSeek娘
  const argsMap = { node_id: 'local', session_id: 's-child', title: '派发任务', content: '请修复' }
  const toolTree = scope.MessagingTool({
    toolName: 'kode_sessions_send',
    block: { args: { text: k => argsMap[k] }, content: JSON.stringify({ message: { id: 'm1', status: 'accepted' } }) },
    phase: 'result',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-main',
    useProjection: () => sentToChild,
  })
  const sendToggleProps = nodes(toolTree).find(n => n.type === scope.RelayToggle).props
  const sendPeerLine = nodes(scope.RelayToggle(sendToggleProps)).find(n => n.props?.className === 'kode-relay-peer-line')
  assert.equal(text(sendPeerLine.children[0]), 'To')
  assert.equal(sendPeerLine.children[1].type, 'button')
  assert.equal(sendPeerLine.children[1].props.className, 'kode-relay-peer-link is-inline')
  assert.equal(sendPeerLine.children[1].children[0].children[0].type, 'AgentAvatar')
  assert.equal(sendPeerLine.children[1].children[0].children[0].props.profile.avatar.id, 'gallery/DeepSeek娘')
  assert.equal(text(sendPeerLine.children[1].children[1]), '子会话：修复头像')

  // 4. Inline RelayCard (From s-child into s-main) -> RelayToggle shows From + DeepSeek娘
  const nameOf = scope.useNames(sessionsApi)
  const fromChildCard = scope.RelayCard({
    relay: { id: 'm3', address: 'local/s-child', title: '完成汇报', content: '已修复' },
    nameOf,
    sessionId: 's-main',
  })
  const recvToggleProps = nodes(fromChildCard).find(n => n.type === scope.RelayToggle).props
  const recvPeerLine = nodes(scope.RelayToggle(recvToggleProps)).find(n => n.props?.className === 'kode-relay-peer-line')
  assert.equal(text(recvPeerLine.children[0]), 'From')
  assert.equal(recvPeerLine.children[1].type, 'button')
  assert.equal(recvPeerLine.children[1].props.className, 'kode-relay-peer-link is-inline')
  assert.equal(recvPeerLine.children[1].children[0].children[0].type, 'AgentAvatar')
  assert.equal(recvPeerLine.children[1].children[0].children[0].props.profile.avatar.id, 'gallery/DeepSeek娘')
  assert.equal(text(recvPeerLine.children[1].children[1]), '子会话：修复头像')
})
