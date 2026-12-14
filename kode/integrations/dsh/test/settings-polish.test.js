import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { Readable } from 'node:stream'
import { registerIntegrationApi } from '../src/integration-api.js'
import { sessionNamingPolicy } from '../src/session-create.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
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
  const scope = { h, ...icons }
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

test('the partner sidebar mounts from the wide trailing slot and remembers its disclosure state', () => {
  const storage = new Map()
  const box = { remove() { mounted = null } }
  const entry = { ownerDocument: { createElement: () => box }, after: element => { mounted = element } }
  let click, expanded, opened = 0
  const row = {
    addEventListener: (_, fn) => { click = fn }, removeEventListener: () => { click = null },
    setAttribute: (_, value) => { expanded = value }, removeAttribute: () => { expanded = null },
  }
  const anchor = { closest: selector => selector === 'button' ? row : entry }
  let mounted, host
  const scope = { kodeT, h, ...icons, openBotsPage: () => { opened++ }, IconChevronDownOutlineRegular: 'chevron',
    BotsNest: 'roster', pendingBadges: {}, PendingBadge: 'pending', createPortal: (child, target) => ({ child, target, children: [] }),
    useSyncExternalStore: (_, read) => read(), useBots: () => ({ data: { bots: [{ id: 'b1', main_session_id: 's1', sessions: [{ id: 's1' }, { id: 's2' }, { id: 's3' }, { id: 's4' }] }] } }),
    // Watch activity no longer counts toward the sidebar badge: only sessions with a new reply do.
    useWatches: () => ({ data: { unseen: { b1: 5 } } }),
    emptyAvatarSubscribe: () => () => {}, emptyAvatarSnapshot: () => new Map(),
    avatarContext: { get: () => ({ sessionStatus: { subscribe: () => () => {}, getSnapshot: () => new Map([['s1', { completionUnread: true }], ['s2', { completionUnread: true }], ['s3', { completionUnread: true, running: true }], ['s4', {}]]) } }) },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) } }
  const effects = []
  scope.useRef = () => ({ current: anchor })
  scope.useState = () => [host, value => { host = value }]
  scope.useEffect = fn => effects.push(fn)
  vm.runInNewContext(between('  const BOTS_COLLAPSED_KEY', '  function botBannerStyle('), scope)
  const openSession = () => {}
  const render = () => scope.LocalBotsNavTrailing({ wide: true, openSession })
  render()
  const cleanup = effects.at(-1)()
  assert.equal(expanded, 'true')
  assert.equal(mounted, box)
  const portal = target => render().children.find(node => node?.target === target).child
  assert.equal(portal(box).props.openSession, openSession)
  const event = { stopPropagation() {} }
  click(event)
  assert.equal(expanded, 'false')
  assert.equal(storage.get('kode.dsh.botsCollapsed'), '1')
  assert.equal(portal(box).props.collapsed, true)
  assert.match(text(render()), /2/)
  const more = portal(entry)
  assert.equal(more.type, 'button')
  assert.equal(more.props['aria-label'], '伙伴配置')
  more.props.onClick(event)
  assert.equal(opened, 1)
  assert.equal(expanded, 'false')
  click(event)
  assert.equal(expanded, 'true')
  cleanup()
  assert.equal(click, null)
  assert.equal(expanded, null)
  assert.equal(mounted, null)

  const rail = scope.LocalBotsNavTrailing({ wide: false })
  assert.equal(effects.at(-1)(), undefined)
  assert.equal(mounted, null)
  assert.equal(rail?.props?.className, 'kode-bot-badge')
  assert.equal(text(rail), '2')
  storage.set('kode.dsh.botsCollapsed', '0')
  vm.runInNewContext('setBotsCollapsed(false)', scope)
  const railExpandedList = scope.LocalBotsNavTrailing({ wide: false })
  assert.equal(railExpandedList?.props?.className, 'kode-bot-badge')
  assert.match(source, /\[data-sidebar-toggle\] \.kode-sidebar-brand-mark\{width:28px!important;height:28px!important;/)
  assert.match(source, /\[class\*="root"\]\[class\*="collapsed"\]:has\(\[data-sidebar-toggle\]\) \[class\*="panelEntry"\] \[class\*="panelRow"\]\{padding:0\}/)
  assert.match(source, /\[class\*="root"\]\[class\*="collapsed"\]:has\(\[data-sidebar-toggle\]\) \[class\*="scrollArea"\]\{[^}]*overflow-y:auto/)

})

test('partner sidebar hides sub-sessions and badges only sessions with a new reply', () => {
  const opened = []
  const scope = {
    kodeT, h, useState: value => [value, () => {}], useRef: () => ({ current: null }), useEffect() {},
    useLinkedSessions: () => [],
    useAvatarLibrary: () => ({}), IconPlusOutlineRegular: 'plus', BotAvatar: 'avatar', botBannerStyle: () => null,
    inboxItems: () => [{ bot: 'b1' }], pendingBadges: {}, PendingBadge: 'pending',
  }
  vm.runInNewContext(between('  function useSessionStatuses(', '  function BotsNavTrailing('), scope)
  vm.runInNewContext(between('  function botChildSessions(', '  function BotModelPicker('), scope)
  const bot = { id: 'b1', name: 'Kit', main_session_id: 'main', sessions: [{ id: 'main' }, { id: 'w1', kind: 'watch', title: '企业微信' }, { id: 'sub', kind: 'subtask', title: '子任务' }] }
  const render = statuses => scope.BotsNest({ data: { bots: [bot] }, watches: { unseen: { b1: 4 } }, statuses, openSession: id => opened.push(id) })
  const quiet = render(new Map())
  assert.doesNotMatch(source, /SidebarChildSessions|kode-sidebar-child-sessions/)
  assert.equal(nodes(quiet).some(node => node.props?.className?.includes?.('kode-bot-session')), false)
  assert.equal(nodes(quiet).some(node => node.props?.className === 'kode-bot-badge'), false, 'watch activity alone shows no count')
  const badge = nodes(render(new Map([['sub', { completionUnread: true }], ['w1', { completionUnread: true, running: true }]]))).find(node => node.props?.className === 'kode-bot-badge')
  assert.equal(text(badge), '1')
  badge.props.onClick({ stopPropagation() {} })
  assert.deepEqual(opened, ['sub'])
})

test('the open partner sidebar shows loading, retry, or the first creation action', () => {
  const starts = []
  let retries = 0
  const scope = {
    h, useState: value => [value, () => {}], useRef: () => ({ current: null }), useEffect() {},
    useLinkedSessions: () => [],
    useAvatarLibrary: () => ({}), IconPlusOutlineRegular: 'plus',
    LoadingStatus: 'LoadingStatus', SkeletonBar: 'SkeletonBar',
    refreshBots: () => { retries++ }, openBotStart: id => starts.push(id),
  }
  vm.runInNewContext(between('  function botChildSessions(', '  function BotModelPicker('), scope)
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
  const create = render({ data: { bots: [] } }).children[0]
  assert.equal(text(create), '创建第一个伙伴')
  create.props.onClick()
  assert.deepEqual(starts, [null])
})

test('collapsed communication rows name the peer without repeating direction or leaking the body', () => {
  const directory = { nodeId: 'local', sessions: [{ address: { node_id: 'n3', session_id: 'long' }, title: 'GPU 训练机上的发布值班会话（SSH）' }], error: '' }
  const local = { byId: { here: { title: '修复登录跳转' }, peer: { title: 'Bug-SSH Workspace Resume' } } }
  let captured
  const scope = {
    h, React: { Fragment: 'fragment' }, ...icons,
    IconClockOutlineRegular: 'clock', IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'read', IconMailUnreadOutlineRegular: 'unread',
    useSyncExternalStore: (subscribe, get) => get(), useEffect() {}, refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    DisclosurePanelRows: 'disclosure', PanelMarkdown: 'markdown', cardKey: id => id,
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
  captured = scope.CommunicationRows({ sessionId: 'here', sessions: { list: { subscribe() {}, getSnapshot: () => local } }, messages }).props
  const [sent, incoming, legacy] = messages.map(captured.rowProps)
  assert.equal(sent.detailTitle, '发往 Bug-SSH Workspace Resume')
  assert.equal(sent.actionLabel, '请复核登录修复，等待对方回复，发往 Bug-SSH Workspace Resume')
  assert.equal(incoming.detailTitle, '来自 GPU 训练机上的发布值班会话（SSH）')
  // B: a quiet From / To label precedes the peer's name; the label is decorative for screen readers (actionLabel says it).
  assert.equal(text(incoming.detail), 'FromGPU 训练机上的发布值班会话（SSH）')
  assert.equal(text(sent.detail), 'ToBug-SSH Workspace Resume')
  assert.equal(sent.detail.children[0].props['aria-hidden'], true)
  assert.equal(sent.detail.children[1].props.className, 'kode-relay-peer-name')
  // Old rows without an address and without a title stay generic.
  assert.equal(legacy.detailTitle, '来自 对端会话'); assert.equal(legacy.label, '会话消息')
  for (const row of [sent, incoming, legacy]) assert.ok(!JSON.stringify(row).includes('SECRET-BODY'))
  // The row already names the peer and direction: normal sends, receipts and replies expand straight to the body.
  const detail = row => nodes(captured.content(row))
  const problem = row => detail(row).find(node => node.props?.className === 'kode-panel-meta kode-relay-problem')
  for (const row of [messages[0], { ...messages[0], status: 'accepted', deliveryStatus: 'delivering' }, { ...messages[0], status: 'queued' }, { ...messages[1], reply: true, replyTo: 'a' }, messages[1], messages[2]]) {
    assert.equal(problem(row), undefined, JSON.stringify(row))
    assert.ok(!/本会话|→|收到对方回复|收到消息/.test(JSON.stringify(detail(row))), 'no repeated route or direction line')
    assert.equal(detail(row).find(node => node.type === 'markdown')?.props.text, body)
  }
  // Only a failed or unconfirmed delivery adds its useful reason beside the body.
  assert.equal(text(problem({ ...messages[0], status: 'expired' })), '未送达：已过期')
  assert.equal(text(problem({ ...messages[0], status: 'accepted', deliveryStatus: 'rejected' })), '未送达：已拒绝')
  assert.equal(text(problem({ ...messages[0], status: 'uncertain' })), '投递结果待确认，对方可能已收到')
  assert.equal(problem({ ...messages[1], status: 'expired' }), undefined, 'received rows carry no delivery status')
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
  assert.deepEqual(payload.sessionNaming, { defaultPrompt: sessionNamingPolicy().prompt, maxWords: sessionNamingPolicy().maxWords })
  assert.ok(payload.sessionNaming.defaultPrompt.length > 0)
  assert.equal(payload.delegationTrigger, undefined)
  Object.assign(settings, { delegation_trigger_prompt: 'Custom delegation rule', default_delegation_trigger_prompt: 'Built-in delegation rule' })
  await get()
  assert.deepEqual(payload.settings, { messaging_enabled: true, delegation_trigger_prompt: 'Custom delegation rule' })
  assert.deepEqual(payload.delegationTrigger, { defaultPrompt: 'Built-in delegation rule' })
})

test('bot settings replace the 伙伴 page instead of opening a narrow dialog', () => {
  assert.doesNotMatch(source, /h\(Modal, \{ open: true, title: `\$\{bot\.name\} · 伙伴设置`/, 'no Modal: its own width rule caps it at 380px')
  assert.match(source, /if \(settingsBot\) return h\(BotSettingsPage, \{ key: settingsBot\.id/)
  assert.match(source, /\.kode-bot-settings\{height:100%;min-height:0;display:flex;flex-direction:column;box-sizing:border-box;container-type:inline-size\}/)
  assert.doesNotMatch(source, /\.kode-bot-settings-body\{[^}]*container-type/, 'a container cannot style itself')
  assert.match(source, /\.kode-bot-pane-columns\{display:grid;grid-template-columns:repeat\(auto-fit,minmax\(min\(100%,280px\),1fr\)\)/)
  assert.match(source, /@container \(max-width:820px\)\{[^@]*\.kode-bot-settings-nav\{flex-direction:row/)
  assert.match(source, /@container \(max-width:600px\)\{[^@]*\.kode-bot-pane-columns\{grid-template-columns:minmax\(0,1fr\)/)
  assert.doesNotMatch(source, /@media \(max-width:640px\)\{\.kode-bot-settings/, 'window width must not decide the settings layout')
})

test('switching from run settings to skills clears a save error', async () => {
  const state = []
  let cursor = 0
  let pendingSave
  const scope = {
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
    Button: 'Button', SelectField: 'SelectField', BotModelPicker: 'BotModelPicker',
    BotWorkspacePicker: 'BotWorkspacePicker', BotSkillsPanel: 'BotSkillsPanel',
    BotAvatar: 'BotAvatar', Failure: 'Failure', BOT_CEILINGS: [],
  }
  vm.runInNewContext(between('  function sortedBotWorkspaces', '  function storedBotFields') +
    between('  const BOT_SETTINGS_TABS', '  // Where bots without'), scope)
  const props = {
    bot: { id: 'b1', name: '伙伴', backend_key: 'claude', main_agent_mismatch: true },
    data: { agents: [], workspaces: [] }, initialTab: 'run',
  }
  const render = () => { cursor = 0; return nodes(scope.BotSettingsPage(props)) }
  const error = "kode backend (400): unknown field 'sync_agent', expected 'bot'"
  const save = () => render().find(node => node.type === 'Button' && text(node) === '同步到原对话').props.onClick()
  const select = label => render().find(node => node.type === 'button' && text(node) === label).props.onClick()
  const failure = () => render().find(node => node.type === 'Failure').props.text

  pendingSave = Promise.reject(new Error(error))
  save()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failure(), error)
  select('技能')
  assert.ok(render().some(node => node.type === 'BotSkillsPanel'))
  assert.equal(failure(), '')

  select('运行方式')
  let rejectSave
  pendingSave = new Promise((resolve, reject) => { rejectSave = reject })
  save()
  select('技能')
  rejectSave(new Error(error))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(failure(), '')
})
