/** Partner sidebar contract (1A 2A 3A 4A), the in-conversation 设置 view, and the profile-card upgrades. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const h = (type, props, ...children) => ({ type, props: props ?? {}, children })

function partnerScope(extra = {}) {
  const scope = { kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key, h, ...extra }
  vm.runInNewContext(`${source.slice(source.indexOf('  /** Latest activity across the bot'), source.indexOf('  /** Everything waiting for you across bots'))}
${source.slice(source.indexOf('  /** Unread bot notifications'), source.indexOf('  /** The bot\'s sessions waiting on you'))}
Object.assign(globalThis, { botLastActiveAt, botShortTime, botLastSnippet, botNotificationUnread, markBotNotificationsRead })`, scope)
  return scope
}

/** The roster store plus the pushed-notification handlers, with no React and no network. */
function pushScope({ bots = [], service } = {}) {
  const scope = {
    fetchHost: async () => { throw new Error('no network in this scope') },
    parseHostJson: response => response.json(),
    kodeEmbedded: () => false,
    stopBotsPartialPoll() {}, followBotsPartial() {},
    avatarContext: { get: name => name === 'kodeNotifications' ? service : undefined },
  }
  vm.runInNewContext(`${source.slice(source.indexOf('  let botsSnapshot = {'), source.indexOf('  async function refreshBots('))}
${source.slice(source.indexOf('  const unreadCount = value =>'), source.indexOf('  // Avatars change outside this view'))}
Object.assign(globalThis, { publishBots, botsStore, applyBotNotificationEvent, followBotNotifications })`, scope)
  scope.publishBots({ data: { bots }, error: '' })
  let publishes = 0
  scope.botsStore.subscribe(() => publishes++)
  return { ...scope, publishes: () => publishes }
}

test('a pushed bot-notifications-updated event sets that partner to the absolute count', () => {
  const { applyBotNotificationEvent, publishes, botsStore } = pushScope({ bots: [{ id: 'b1', notification_unread: 4 }, { id: 'b2', notification_unread: 1 }] })
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 0 }), true)
  assert.deepEqual(botsStore.getSnapshot().data.bots.map(row => row.notification_unread), [0, 1], 'only the named partner moves, and 0 is a real value')
  assert.equal(publishes(), 1)
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 0 }), false, 'an unchanged count publishes nothing')
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'missing', notification_unread: 3 }), false, 'an unknown partner is ignored')
  assert.equal(applyBotNotificationEvent({ kind: 'something-else' }), false)
  assert.equal(applyBotNotificationEvent(undefined), false)
  assert.equal(publishes(), 1, 'nothing else republishes the roster')
})

test('a pushed bot-notifications-snapshot event syncs every partner, and absence means zero', () => {
  const { applyBotNotificationEvent, botsStore } = pushScope({ bots: [{ id: 'b1', notification_unread: 4 }, { id: 'b2', notification_unread: 1 }, { id: 'b3' }] })
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-snapshot', unread_by_bot: { b1: 2 } }), true)
  assert.deepEqual(botsStore.getSnapshot().data.bots.map(row => row.notification_unread), [2, 0, 0], 'a partner missing from the snapshot reads as 0')
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-snapshot', unread_by_bot: { b1: 2 } }), false, 'an identical snapshot publishes nothing')
  assert.equal(applyBotNotificationEvent({ kind: 'bot-notifications-snapshot' }), true, 'an empty snapshot clears every partner')
  assert.deepEqual(botsStore.getSnapshot().data.bots.map(row => row.notification_unread), [0, 0, 0])
})

test('a pushed count never becomes negative or fractional', () => {
  const { applyBotNotificationEvent, botsStore } = pushScope({ bots: [{ id: 'b1', notification_unread: 1 }] })
  applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'b1', notification_unread: -5 })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 0)
  applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 2.7 })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 2)
  applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 'oops' })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 0)
})

test('the subscription is installed once, tolerates a missing method and ignores other hosts', () => {
  const handlers = []
  let subscriptions = 0
  const service = { onBotNotifications: handler => { subscriptions++; handlers.push(handler); return () => { handlers.length = 0 } } }
  const { followBotNotifications, botsStore } = pushScope({ bots: [{ id: 'b1', notification_unread: 1 }], service })
  followBotNotifications()
  followBotNotifications()
  assert.equal(subscriptions, 1, 'one subscription for the whole client')
  handlers[0]('local', { kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 7 })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 7)
  handlers[0]('ssh/m4', { kind: 'bot-notifications-updated', bot: 'b1', notification_unread: 9 })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 7, 'another host never touches this roster')
  handlers[0](undefined, { kind: 'bot-notifications-snapshot', unread_by_bot: { b1: 3 } })
  assert.equal(botsStore.getSnapshot().data.bots[0].notification_unread, 3)

  // An older transport simply has no method; nothing throws and nothing subscribes.
  const bare = pushScope({ bots: [{ id: 'b1' }], service: {} })
  assert.equal(bare.followBotNotifications(), undefined)
  const absent = pushScope({ bots: [{ id: 'b1' }] })
  assert.equal(absent.followBotNotifications(), undefined)
  assert.match(source, /useEffect\(\(\) => \{ followBotsFreshness\(\); followBotNotifications\(\); void refreshBots\(\) \}, \[\]\)/)
  assert.doesNotMatch(source, /onBotNotificationClick|notification\.onclick/, 'system-notification clicks stay owned by the transport')
})

test('1A: the default partner is gone from every client include', () => {
  const client = source.slice(source.indexOf('  const BOT_CEILINGS'), source.indexOf('  // @include bot-watches.js'))
  assert.doesNotMatch(client, /default_bot|defaultBot|set_default|默认伙伴|设为默认|kode-bot-rail-star/)
  assert.doesNotMatch(source, /action: 'set_default'/)
  // A new board task belongs to the filtered partner, else the first partner that exists.
  assert.match(source, /botFilter !== 'all' && data\.bots\.some\(row => row\.id === botFilter\)\) \{ setNewBotId\(botFilter\); return \}/)
  assert.doesNotMatch(source, /data\.default_bot/)
})

test('sidebar partner cards remove pin/group headers, use round avatar frame, preserve banner on select and flush-align timestamps', () => {
  const botsNest = source.slice(source.indexOf('  function BotsNest('), source.indexOf('  function BotModelPicker('))
  assert.doesNotMatch(source, /kode-bot-pin|kode-bot-pin-rail|kode-bot-group-label|切换为置顶头像轨样式|切换为分区卡片样式|action: 'set_pinned'/)
  assert.doesNotMatch(botsNest, /全部伙伴|groupLabel|已置顶/, 'sidebar BotsNest renders partner cards flat with no group labels')
  assert.doesNotMatch(source, /\.kode-bot-row\.is-selected::before/, 'selected state never hijacks ::before used by banner images')
  assert.match(source, /const byActivity = \(a, b\) => botLastActiveAt\(b\.bot\) - botLastActiveAt\(a\.bot\)/)
  assert.match(source, /const ordered = \[\.\.\.rows\]\.sort\(byActivity\)/)
  assert.match(source, /\.kode-bot-avatar-frame\{[^}]*border-radius:50%;corner-shape:round/)
  assert.match(source, /\.kode-bot-row\{[^}]*border-radius:var\(--dsw-radius-md,8px\);corner-shape:round/)
  assert.match(source, /\.kode-bot-row\.is-selected:not\(\.has-banner\)\{background:var\(--dsw-specific-sidebar-nav-item-active/)
  assert.match(source, /\.kode-bot-row\.has-banner\.is-selected\{[^}]*border-color:#7c3aed/)
  assert.match(source, /\.kode-bot-item\.has-banner\.is-image\.is-selected::before\{opacity:\.82\}/)
  assert.match(source, /\.kode-bot-meta-top\{position:relative;display:flex;align-items:center;gap:6px;min-width:0\}/)
  assert.match(source, /\.kode-bot-time\{flex:none;margin-left:auto;/)
  assert.match(source, /\.kode-bot-row:not\(:hover\):not\(:focus-within\) \.kode-bot-gear\{display:none\}/)
  assert.match(source, /\.kode-bot-row:hover \.kode-bot-time,\.kode-bot-row:focus-within \.kode-bot-time\{opacity:0\}/)
})

test('2A: the second line prefers the server preview and marks who sent it', () => {
  const scope = partnerScope()
  const preview = text => ({ last_message_preview: { text, role: 'assistant', ts: 1 } })
  assert.equal(scope.botLastSnippet({ last_message_preview: { text: '  评审完成  ', role: 'assistant', ts: 1 } }, {}), '评审完成')
  assert.equal(scope.botLastSnippet({ last_message_preview: { text: '帮我看看', role: 'user', ts: 1 } }, {}), '你：帮我看看')
  assert.equal(scope.botLastSnippet({ ...preview('x'), last_message: '旧字段' }, {}), 'x', 'the server preview wins over legacy fields')
  assert.equal(scope.botLastSnippet({ last_message: '旧字段' }, {}), '旧字段')
  assert.equal(scope.botLastSnippet({ main_session_id: 'm' }, { m: { title: '主对话标题' } }), '主对话标题')
  assert.equal(scope.botLastSnippet({ tagline: '一句话定位' }, {}), '一句话定位')
  assert.equal(scope.botLastSnippet({}, {}), '')
  // Time: the service stamp wins, the roster stamp is the fallback.
  assert.equal(scope.botLastActiveAt({ last_active_at: 5, updated_at: 9, sessions: [{ updated_at: 20 }] }), 20)
  assert.equal(scope.botLastActiveAt({ updated_at: 9 }), 9)
  assert.equal(scope.botLastActiveAt({}), 0)
})

test('3A: only an explicit notification_unread raises a partner badge', () => {
  const scope = partnerScope()
  assert.equal(scope.botNotificationUnread({ notification_unread: 3 }), 3)
  assert.equal(scope.botNotificationUnread({ notification_unread: 0 }), 0)
  assert.equal(scope.botNotificationUnread({ completionUnread: true }), 0, 'a child finishing never raises a badge')
  assert.equal(scope.botNotificationUnread({}), 0)
  assert.equal(scope.botNotificationUnread({ id: 'b1' }, { notification_unread: { b1: 2 } }), 2)
})

test('3A: opening or switching to a partner marks its notifications read', async () => {
  const calls = []
  const scope = partnerScope({ botsCall: async body => { calls.push(body); return { bots: [] } }, publishBots: () => {} })
  scope.markBotNotificationsRead({ id: 'b1', notification_unread: 2 })
  scope.markBotNotificationsRead({ id: 'b1', notification_unread: 2 })
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [{ action: 'mark_notifications_read', id: 'b1' }], 'one in-flight request per partner')
  await new Promise(resolve => setImmediate(resolve))
  scope.markBotNotificationsRead({ id: 'b2', notification_unread: 0 })
  assert.equal(calls.length, 1, 'nothing unread means nothing to clear')
  assert.match(source, /const openBot = bot => \{ clearHoverTimers\(\); setHovered\(null\); markBotNotificationsRead\(bot\)/)
  assert.match(source, /useEffect\(\(\) => \{ if \(currentBot\) markBotNotificationsRead\(currentBot\) \}, \[currentBot\?\.id, currentBot\?\.notification_unread\]\)/)
})

test('4A: ordinary workspace sessions keep their own completion badge', () => {
  const sidebar = source.slice(source.indexOf('  function rowActivityState('), source.indexOf('  const rowIsWorking'))
  assert.match(sidebar, /if \(status\?\.completionUnread \?\? row\.completed\) return 'done'/)
  const partner = source.slice(source.indexOf('  function useBotAvatarStatus('), source.indexOf('  function BotAvatar('))
  assert.doesNotMatch(partner, /completionUnread/)
})

test('the 设置 view is registered only while a partner conversation is open and unifies all bot settings entries', () => {
  assert.match(source, /id: 'kode-bot-settings', order: 20, label: \(\) => kodeT\('设置'\)/, 'it follows 轨迹 (order 10)')
  assert.match(source, /botOfSession\(botsSnapshot\.data, current\.id, byId, sessionTreeStore\?\.links\)/)
  assert.match(source, /const keepPartial = local && current && Boolean\(dispose\) && lastBotSessionId === current\.id && Boolean\(botsSnapshot\.data\?\.partial\)/, 'cold start partial data preserves an active 设置 view')
  assert.match(source, /function BotSettingsViewBridge/)
  assert.match(source, /async function openBotSettings\(target, tab = 'identity'\)/)
  assert.match(source, /function BotSessionSettingsView/)
  assert.match(source, /className: 'kode-settings-main kode-bot-settings-view'/, 'settings view uses kode-settings-main scroll container')
  assert.match(source, /className: `kode-bot-settings-topbar\$\{dirty \? ' is-dirty-bar' : ''\}`/, 'Plan A sticky topbar with coaxial dirty indicator')
  assert.match(source, /\['identity', '身份与人设'\], \['appearance', '个性化设置'\], \['runtime', '运行与权限'\], \['connectors', '连接器'\], \['automation', '自动化与看板'\], \['skills', '技能与高级'\]/)
  assert.doesNotMatch(source, /h\(AdvancedSection,\s*\{[^}]*title:\s*'伙伴设置'/, 'redundant AdvancedSection 伙伴设置 is removed from BotsPage')
  assert.doesNotMatch(source, /kode-bot-settings-foot/, 'legacy bottom footer bar is removed in favor of Plan A sticky topbar')
  assert.match(source, /className: 'kode-bot-pop-top-gear'/, 'BotProfilePopover exposes explicit top-right ⚙ 伙伴设置 capsule')
  assert.match(source, /className: 'kode-identity-settings-btn'/, 'right panel partner identity exposes explicit ⚙ 设置 capsule')
})

test('the board and parent row retain semantic glyphs and round state dots', () => {
  const panel = source.slice(source.indexOf('  function PanelRowSymbol('), source.indexOf('  function useSlotEntry('))
  assert.match(panel, /const boardItemIcon = type => type === 'automation' \? IconClockOutlineRegular : type === 'run' \? IconPlayOutlineRegular : IconGoalOutlineRegular/)
  assert.match(source, /h\(PanelRowSymbol, \{ icon: boardItemIcon\(item\.itemType\)/)
  assert.match(source, /h\(PanelRowSymbol, \{ icon: IconChevronRightOutlineRegular/)
  const styles = source.slice(source.indexOf('.kode-panel-symbol{'), source.indexOf('.kode-relay-jump{'))
  assert.match(styles, /\.kode-panel-symbol-dot\{[^}]*border-radius:50%;corner-shape:round/, 'the dot is an explicit circle')
  assert.match(styles, /\.kode-panel-symbol-dot\[data-st=delegating\]\{background:#7c3aed\}/)
})

test('the board card filters, folds past three and hides itself when empty', () => {
  assert.match(source, /if \(watchData && !all\.length\) return null/, 'an empty board hides the whole block')
  assert.match(source, /'aria-pressed': filter === id,\n {6}onClick: \(\) => setFilter\(filter === id \? '' : id\)/, 'the pills filter and toggle off')
  assert.match(source, /h\(PanelList, \{ key: `\$\{cardKey\(sessionId\)\}:\$\{filter\}`, rows, renderFactorySlot, visibleLimit: 3, renderRow: item =>/)
  assert.match(source, /className: 'kode-section-icon-button', title: '打开完整看板'/)
  assert.doesNotMatch(source, /kode-session-bot-add/, 'the quick-add row is gone')
  assert.match(source, /const connectors = \(bot\.connectors \?\? \[\]\)\.filter\(row => row\.enabled !== false\)\n {4}\/\/ An empty connector list hides the whole block here[\s\S]*?if \(!connectors\.length\) return null/)
})

test('P0: an ordinary profile card lists every session-tree child and jumps to its parent', () => {
  assert.match(source, /const rows = sessionTreeDescendantLinks\(links, sessionId\)\.filter\(link => !link\.archived\)/)
  assert.match(source, /h\(PanelList, \{ key: cardKey\(sessionId\), rows, renderFactorySlot, visibleLimit: 3, renderRow: link =>/)
  assert.match(source, /const link = \(links \?\? \[\]\)\.find\(row => row\.child === sessionId && row\.parent && row\.parent !== sessionId\)/)
  assert.match(source, /if \(host !== 'local' \|\| botOfSession\(roster, sessionId\)\) return null/, 'a bot keeps its own 子任务与会话 block')
  // The dock only lists direct children; the property card also finds descendants.
  assert.match(source, /const childSessions = sessionTreeChildLinks\(links, sessionId\)/)
  assert.match(source, /function sessionTreeChildLinks\(links, sessionId\)/)
  assert.match(source, /function sessionTreeDescendantLinks\(links, sessionId\)/)
})

test('P2: permission, archive, skills, memory and communication jump are all present', () => {
  assert.match(source, /function SessionPolicySection/)
  assert.match(source, /function SessionSkillsSection/)
  assert.match(source, /function SessionSharedMemorySection/)
  assert.match(source, /className: 'kode-relay-jump', onClick: \(\) => void avatarContext\?\.get\('uiWorkspace'\)\?\.openSession\(row\.sessionId\)/)
  assert.match(source, /id: 'kode-shared-memory', order: 240, label: \(\) => kodeT\('共享记忆'\)/)
})

test('Bug-Bot Dialog & Layout: left-text alignment, sidebar header actions, flush panel rows and Plan A nav are in place', () => {
  assert.match(source, /\.kode-field-select\{[^}]*text-align:left/)
  assert.match(source, /\.kode-field-select>span\{min-width:0;text-align:left;/)
  assert.match(source, /\.kode-agent-editor \.kode-field>span,\.kode-bot-quick-create \.kode-field>span,\.kode-bot-start \.kode-field>span\{display:block;min-width:0;text-align:left\}/)
  assert.match(source, /\.kode-bot-workspaces-field,\.kode-bot-workspaces-title>strong,\.kode-bot-workspace-text,\.kode-bot-workspace-text>strong,\.kode-bot-workspace-text>span,\.kode-bot-workspaces-note,\.kode-bot-workspaces-manual>summary\{text-align:left\}/)
  assert.match(source, /className: 'kode-bot-routine-picks'/)
  assert.match(source, /\.kode-bot-nameplate-body\{display:flex;flex-direction:column;gap:8px;padding:46px 18px 14px\}/, 'the nameplate body lines up with the 2px-offset avatar')
  assert.match(source, /\.kode-internal-body\{padding:12px 16px 16px 38px;/)
  assert.match(source, /\.kode-dispatch-receipt\{[^}]*justify-content:flex-start[^}]*text-align:left/)
  assert.match(source, /\.kode-session-bot-board,\.kode-session-bot-connectors\{display:flex;flex-direction:column;gap:8px\}/, 'right panel bot sections sit flush with sibling panel rows')
  assert.match(source, /\.kode-bots-header-actions\{position:absolute;right:30px;top:50%;transform:translateY\(-50%\);z-index:2;/, 'sidebar bot header actions float cleanly left of the native Pin button')
  assert.match(source, /\[class\*="panelEntry"\]:has\(\.kode-bots-trailing\) button\[class\*="panelRow"\]\{width:100%;padding-right:58px\}/)
  assert.match(source, /\.kode-avatar-background-toggle\{display:inline-flex;align-items:center;gap:8px;/)
  assert.match(source, /\.kode-bot-row\{[^}]*box-sizing:border-box/)
  assert.match(source, /\.kode-connector-how-label\{[^}]*min-width:4em/)
  assert.match(source, /\.kode-bot-settings-nav\{position:static;display:inline-flex;flex-direction:row;flex-wrap:nowrap;align-items:center;/, 'the settings navigation is a single-row horizontal segmented pill bar')
})

test('Bug-Bot Voice: sync_main, a fresh greeting and saved_id are wired', () => {
  assert.match(source, /action: 'sync_main', id: bot\.id, session_id: bot\.main_session_id/)
  assert.match(source, /main_agent_mismatch|main_model_mismatch|main_workspace_mismatch|main_prompt_mismatch/)
  assert.match(source, /action: 'greet', id: bot\.id, fresh: true, force: true, idempotency_key/)
  assert.match(source, /const created = \(view\.saved_id && view\.bots\.find\(row => row\.id === view\.saved_id\)\) \?\? view\.bots\.find\(row => !before\.has\(row\.id\)\)/)
})
