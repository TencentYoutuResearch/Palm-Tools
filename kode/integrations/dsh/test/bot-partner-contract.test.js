/** Partner sidebar contract (1A 2A 3A 4A), the in-conversation 设置 view, and the profile-card upgrades. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const statusSource = await readFile(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children })

function partnerScope(extra = {}) {
  const scope = { kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key, h, ...extra }
  vm.runInNewContext(`${statusSource}
${source.slice(source.indexOf('  /** Latest activity across the bot'), source.indexOf('  /** Everything waiting for you across bots'))}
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
  assert.match(source, /useEffect\(\(\) => \{\s*if \(targetHost === 'local'\) \{ followBotsFreshness\(\); followBotNotifications\(\); void refreshBots\(\) \}\s*else void refreshBots\(\{ host: targetHost \}\)\s*\}, \[targetHost\]\)/)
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

test('sidebar partner cards use unified dynamic sort with top-right pin button, remove top-right gear button, keep round avatar frame, preserve banner on select and flush-align timestamps', () => {
  const botsNest = source.slice(source.indexOf('  function BotsNest('), source.indexOf('  function BotModelPicker('))
  assert.doesNotMatch(source, /\.kode-bot-gear|className:\s*'kode-bot-gear'|kode-bot-group-label|切换为置顶头像轨样式|切换为分区卡片样式/)
  assert.doesNotMatch(botsNest, /全部伙伴|groupLabel|已置顶|pinnedRows|regularRows/, 'sidebar BotsNest renders partners flat without split group labels')
  assert.doesNotMatch(source, /\.kode-bot-row\.is-selected::before/, 'selected state never hijacks ::before used by banner images')
  assert.match(botsNest, /const body = style === 'rail'\s*\? \(rows\.length > 0/)
  assert.match(botsNest, /: rows\.map\(card\)/, 'cards render sorted rows')
  assert.match(botsNest, /action: 'set_pinned', id: bot\.id, pinned: nextPinned/)
  assert.match(botsNest, /sortSidebarBots\(/)
  const sidebar = source.slice(source.indexOf('  function BotsSidebarSection('), source.indexOf('  const BOT_VIEW_FIELDS'))
  assert.match(sidebar, /sortSidebarBots\(\s*list,\s*bot => compactEntryById\.get\(bot\.id\)/, 'narrow rail avatars share unified sortSidebarBots order')
  assert.match(sidebar, /liveBotLastActiveAt\(bot, rows, dirSessions\)/, 'sidebar external store snapshot tracks live activity timestamps')
  assert.match(source, /\.kode-bot-avatar-frame\{[^}]*border-radius:50%;corner-shape:round/)
  assert.match(source, /\.kode-bot-row\{[^}]*border-radius:var\(--dsw-radius-md,8px\);corner-shape:round/)
  assert.match(source, /\.kode-bot-row\.is-selected:not\(\.has-banner\)\{background:var\(--dsw-alias-bg-module-platform\);color:var\(--dsw-alias-label-primary\)\}/)
  assert.doesNotMatch(source, /\.kode-bot-row\.has-banner\.is-selected\{[^}]*border-color:#7c3aed/, 'selected banner card yields outer border to status aura')
  assert.doesNotMatch(source, /--kode-tab-bg|80%,rgba\(0,0,0,\.12\) 96%,transparent 100%/, 'Proposal A tab bridge and right-edge black fog fade are removed')
  assert.match(source, /\.kode-bots-list\.is-sections\{padding:6px 16px 10px 4px\}/)
  assert.match(source, /\.kode-bot-line\[data-selected=true\]\{[^}]*transform:translate3d\(4px,0,0\)\}/)
  assert.match(source, /\.kode-bot-row\.is-selected::after\{[^}]*right:0;top:0;bottom:0;width:3px;/)
  assert.match(source, /\.kode-bot-line\[data-selected=true\]::before\{[^}]*left:calc\(100% \+ 3\.75px\);top:50%;width:5px;height:20px;[^}]*animation:kode-bot-pointer-ghost 2200ms /)
  assert.match(source, /\.kode-bot-line\[data-selected=true\]::after\{[^}]*left:calc\(100% \+ 2\.75px\);top:50%;width:7px;height:22px;[^}]*animation:kode-bot-pointer-main 2200ms /)
  assert.doesNotMatch(source, /\.kode-bot-line\[data-selected=true\]::(?:before|after)\{[^}]*filter:\s*drop-shadow/)
  assert.match(source, /@keyframes kode-bot-pointer-main\{0%,18%,100%\{transform:translate3d\(0,-50%,0\)\}46%,56%\{transform:translate3d\(1\.75px,-50%,0\)\}\}/)
  assert.match(source, /@keyframes kode-bot-pointer-ghost\{0%,14%\{transform:translate3d\(0,-50%,0\) scaleY\(\.96\);opacity:0\}38%\{transform:translate3d\(1\.3px,-50%,0\) scaleY\(1\);opacity:\.38\}78%,100%\{transform:translate3d\(3px,-50%,0\) scaleY\(1\.03\);opacity:0\}\}/)
  assert.match(source, /@media\(prefers-reduced-motion:reduce\)\{\.kode-bot-line\[data-selected=true\]::before,\.kode-bot-line\[data-selected=true\]::after\{animation:none !important;will-change:auto\}\.kode-bot-line\[data-selected=true\]::before\{opacity:0 !important\}\}/)
  assert.match(source, /\.kode-bot-item\.has-banner\.is-image\.is-selected::before\{opacity:\.9;/)
  assert.match(source, /\.kode-bots-list\.is-rail \.kode-bot-pin-rail\{display:flex;flex-wrap:wrap;/)
  assert.match(source, /\.kode-bots-list\.is-rail \.kode-bot-rail-item\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #182235\}/)
  assert.match(source, /body\[data-ds-dark-theme\] \.kode-bots-list\.is-rail \.kode-bot-rail-item\.is-selected \.kode-bot-avatar-frame\{box-shadow:0 0 0 2px #eef2fa\}/)
  assert.match(source, /\.kode-bots-list\.is-rail \.kode-bot-rail-name\{max-width:56px;/)
  assert.match(source, /\.kode-bot-meta-top\{position:relative;display:flex;align-items:center;gap:6px;min-width:0\}/)
  assert.match(source, /\.kode-bot-time\{flex:none;margin-left:auto;/)
  assert.match(source, /\.kode-bot-line\{position:relative;display:flex;align-items:center;gap:2px\}/)
  assert.match(source, /\.kode-bot-pin\{position:absolute;right:8px;top:7px;z-index:4;[^}]*opacity:0;pointer-events:none;/)
  assert.match(source, /\.kode-bot-line:is\(:hover,:focus-within\)>\.kode-bot-pin\{opacity:1;pointer-events:auto\}/)
  assert.match(source, /\.kode-bot-line:is\(:hover,:focus-within\) \.kode-bot-time,\.kode-bot-line:is\(:hover,:focus-within\) \.kode-pin-inline\{opacity:0\}/)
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
  assert.match(source, /const openBot = bot => \{ clearHoverTimers\(\); setHovered\(null\); markBotNotificationsRead\(bot, host\)/)
  assert.match(source, /const currentUnread = currentBot \? partnerStatus\(currentBot, watches, statuses, catalogById\)\.unreadCount : 0/)
  assert.match(source, /useEffect\(\(\) => \{ if \(currentBot\) markBotNotificationsRead\(currentBot, host\) \}, \[currentBot\?\.id, currentUnread, host\]\)/)
})

test('3A: the mark-read gate uses the same unreadCount as the badge, locally only', () => {
  const calls = []
  const scope = partnerScope({
    botsCall: async (body, host) => { calls.push({ ...body, host }); return { bots: [] } },
    publishBots: () => {},
    watchesSnapshot: { data: { unseen: { b1: 51 } }, error: '' },
  })
  const badge = bot => scope.partnerStatus(bot, scope.watchesSnapshot.data).unreadCount
  const bot = { id: 'b1', notification_unread: 2 }
  assert.equal(badge(bot), 51, 'unseen watch runs alone raise the badge')

  // One request for one unread value, even when the roster push and the board
  // push arrive separately and only one half of the badge has dropped.
  scope.markBotNotificationsRead(bot, 'local')
  scope.markBotNotificationsRead(bot, 'local')
  scope.markBotNotificationsRead({ ...bot, notification_unread: 0 }, 'local')
  assert.deepEqual(calls, [{ action: 'mark_notifications_read', id: 'b1', host: 'local' }], 'no retry storm on a partial push')

  // A remote roster never reads the local board's unseen counts.
  scope.markBotNotificationsRead({ id: 'b1', notification_unread: 0 }, 'ssh/peer')
  assert.equal(calls.length, 1, 'remote does not clear local unseen runs')
  scope.markBotNotificationsRead({ id: 'b1', notification_unread: 4 }, 'ssh/peer')
  assert.deepEqual(calls[1], { action: 'mark_notifications_read', id: 'b1', host: 'ssh/peer' }, 'a remote host still clears its own notifications')

  // Once the board confirms zero, the guard is released; a genuinely new unread
  // value on the local host is cleared again.
  scope.watchesSnapshot.data = { unseen: {} }
  scope.markBotNotificationsRead({ ...bot, notification_unread: 0 }, 'local')
  assert.equal(calls.length, 2, 'a cleared badge never calls the service')
  scope.markBotNotificationsRead({ ...bot, notification_unread: 3 }, 'local')
  assert.equal(calls.length, 3)
  assert.equal(calls[2].host, 'local')
  assert.match(source, /const watches = targetHost === 'local' && typeof watchesSnapshot === 'object' \? watchesSnapshot\?\.data : undefined/)
  assert.match(source, /const unread = partnerStatus\(bot, watches\)\.unreadCount/)
})

test('4A: ordinary workspace sessions keep their own completion badge while partner child completionUnread stays idle and only main completionUnread turns done', () => {
  const sidebar = source.slice(source.indexOf('  function rowActivityState('), source.indexOf('  const rowIsWorking'))
  assert.match(sidebar, /if \(status\?\.completionUnread \?\? row\.completed\) return 'done'/)
  let statuses = new Map()
  const scope = {
    pendingBadges: {},
    useSyncExternalStore: (_sub, get) => get(),
    avatarContext: {
      get: name => name === 'uiSession' ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } } : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    },
  }
  vm.runInNewContext([
    statusSource,
    source.slice(source.indexOf('  /** Unread bot notifications'), source.indexOf('  function BotsSidebarSection(')),
    source.slice(source.indexOf('  function useBotAvatarStatus('), source.indexOf('  function BotAvatar(')),
    'Object.assign(globalThis, { botVisualState, useBotAvatarStatus, botNotificationUnread })',
  ].join('\n'), scope)
  const bot = { id: 'b1', main_session_id: 'main', sessions: [{ id: 'main' }, { id: 'child-1' }], notification_unread: 0 }
  statuses = new Map([['child-1', { running: false, completionUnread: true }]])
  assert.equal(scope.botVisualState(bot, statuses, {}), 'idle')
  assert.equal(scope.useBotAvatarStatus(bot, true), 'idle')
  statuses = new Map([['main', { running: false, completionUnread: true }]])
  assert.equal(scope.botVisualState(bot, statuses, {}), 'done')
  assert.equal(scope.useBotAvatarStatus(bot, true), 'done')
  assert.equal(scope.botNotificationUnread(bot), 0, 'main session completion does not fabricate a numeric notification badge')
})

test('the stable 设置 slot is filtered per conversation and unifies all bot settings entries', () => {
  assert.match(source, /id: 'kode-bot-settings', order: 20, label: \(\) => kodeT\('设置'\)/, 'it follows 轨迹 (order 10)')
  assert.match(source, /botOfSession\(data, sessionId, catalog, links\)/)
  assert.match(source, /data\?\.partial && lastPartner\.current === sessionId/, 'partial data preserves the active partner tab')
  assert.match(source, /function BotSettingsViewBridge/)
  assert.match(source, /async function openBotSettings\(target, tab = 'identity'\)/)
  assert.match(source, /function BotSessionSettingsView/)
  assert.match(source, /className: 'kode-settings-main kode-bot-settings-view'/, 'settings view uses kode-settings-main scroll container')
  assert.match(source, /className: `kode-bot-settings-topbar\$\{dirty \? ' is-dirty-bar' : ''\}\$\{topbarBanner \? ` has-banner is-\$\{topbarBanner\.kind\}` : ''\}`/, 'Plan A sticky topbar with coaxial dirty indicator and banner')
  assert.match(source, /\['identity', '身份'\][\s\S]*?\['appearance', '外观'\][\s\S]*?\['runtime', '模型与运行'\][\s\S]*?\['delegation', '委派'\][\s\S]*?\['memory', '记忆'\][\s\S]*?\['channels', '连接渠道'\][\s\S]*?\['skills', '插件与技能'\][\s\S]*?\['routines', '关注与定时'\][\s\S]*?\['advanced', '更多'\]/)
  assert.doesNotMatch(source, /h\(AdvancedSection,\s*\{[^}]*title:\s*'伙伴设置'/, 'redundant AdvancedSection 伙伴设置 is removed from BotsPage')
  assert.doesNotMatch(source, /kode-bot-settings-foot/, 'legacy bottom footer bar is removed in favor of Plan A sticky topbar')
  const popoverSection = source.slice(source.indexOf('  function BotProfilePopover('), source.indexOf('  // Orca-style quick scratch creator'))
  assert.doesNotMatch(source, /kode-bot-pop-top-gear/, 'BotProfilePopover removes redundant top-right 伙伴设置 capsule and unused CSS')
  assert.match(popoverSection, /className: 'kode-bot-popover-actions'[\s\S]*?onClick: onEdit[\s\S]*?'伙伴设置'/, 'BotProfilePopover retains explicit 伙伴设置 button in bottom actions bar')
  assert.match(source, /className: 'kode-identity-settings-btn'/, 'right panel partner identity exposes explicit ⚙ 设置 capsule')
})

test('the board retains semantic glyphs and round state dots while parent row renders the parent avatar', () => {
  const panel = source.slice(source.indexOf('  function PanelRowSymbol('), source.indexOf('  function useSlotEntry('))
  assert.match(panel, /const boardItemIcon = type => type === 'automation' \? IconClockOutlineRegular : type === 'run' \? IconPlayOutlineRegular : IconGoalOutlineRegular/)
  assert.match(source, /h\(PanelRowSymbol, \{ icon: boardItemIcon\(item\.itemType\)/)
  assert.match(source, /function SessionParentSection\([\s\S]*?h\(AgentAvatar, \{ profile: parentInfo\.profile, host: 'local', size: 18, status: state, compact: true \}\)/)
  const styles = source.slice(source.indexOf('.kode-panel-symbol{'), source.indexOf('/* ── Partner sidebar:'))
  assert.match(styles, /\.kode-panel-symbol-dot\{[^}]*border-radius:50%;corner-shape:round/, 'the dot is an explicit circle')
  assert.match(styles, /\.kode-panel-symbol-dot\[data-st=delegating\]\{background:#7c3aed\}/)
})

test('the board card filters, folds past three and hides itself when empty', () => {
  assert.match(source, /if \(watchData && !all\.length\) return null/, 'an empty board hides the whole block')
  assert.match(source, /'aria-pressed': filter === id,[\s\S]*?onClick: \(\) => onSelectFilter\(item\.resetOnActive && filter === id \? '' : id\)/, 'the pills filter and toggle off')
  assert.match(source, /h\(PanelList, \{ key: listKey, rows, renderFactorySlot, visibleLimit, renderRow \}\)/)
  assert.match(source, /function BotSessionBoardSection[\s\S]*?h\(PanelFilterBoard, \{[\s\S]*?listKey: `\$\{cardKey\(sessionId\)\}:\$\{filter\}`,[\s\S]*?visibleLimit: 3,/)
  assert.match(source, /className: 'kode-section-icon-button', title: '打开完整看板'/)
  assert.doesNotMatch(source, /kode-session-bot-add/, 'the quick-add row is gone')
  assert.match(source, /const connectors = \(bot\.connectors \?\? \[\]\)\.filter\(row => row\.enabled !== false\)\n {4}\/\/ An empty connector list hides the whole block here[\s\S]*?if \(!connectors\.length\) return null/)
})

test('P0: an ordinary profile card lists every session-tree child and child sessions (ordinary or partner) jump to their parent', () => {
  assert.match(source, /const rows = sessionTreeDescendantLinks\(links, sessionId\)\.filter\(link => !link\.archived\)/)
  assert.match(source, /h\(PanelList, \{ key: cardKey\(sessionId\), rows, renderFactorySlot, visibleLimit: 3, renderRow: link =>/)
  assert.match(source, /const treeLink = \(links \?\? \[\]\)\.find\(row => row\?\.child === sessionId && row\.parent && row\.parent !== sessionId\)/)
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
  // The in-session jump owns the suffixed `kode-relay-jump-notice` / `-flash` tokens; the bare class of the retired bottom button must not return.
  assert.doesNotMatch(source, /kode-relay-jump(?![a-z0-9-])/, 'expanded communication card no longer repeats a bottom jump button')
  assert.match(source, /className: 'kode-relay-peer-link',[\s\S]*?openPeerSession\(row\.sessionId\)/, 'direct peer jump sits on the From/To avatar+name element')
  const communication = source.slice(source.indexOf('  function CommunicationRows('), source.indexOf('  function KodeCommunication('))
  // Clicking a row locates that relay message inside the current session, scrolls to it and flashes it.
  assert.match(communication, /h\(SessionPanelRow, \{ key: row\.id, \.\.\.rowProps\(row\), compact: true, onClick: \(\) => handleJump\(row\) \}\)/, 'the communication row itself is the in-session jump trigger')
  assert.match(communication, /void jumpToRelayMessage\(\{\s*row,\s*sessionId,\s*sessions,\s*isCurrent,/, 'the jump is scoped to the open session and can be cancelled')
  assert.match(communication, /target\.scrollIntoView\?\.\(\{ behavior: reducedMotion \? 'auto' : 'smooth', block: 'center' \}\)\s*flashRelayTarget\(target\)/, 'the located message is scrolled into view and flashed')
  assert.match(communication, /target\.setAttribute\('data-kode-relay-highlight', ''\)/, 'the flash is the data-kode-relay-highlight attribute')
  // The peer link stays an independent button: it stops the event, so a click never also triggers the row jump.
  assert.match(communication, /onClick: event => \{\s*event\?\.stopPropagation\?\.\(\)\s*dismissOverlay\?\.\(\)\s*void openPeerSession\(row\.sessionId\)/, 'the peer link stops propagation before navigating to the peer session')
  assert.match(communication, /detailInteractive: canJump,/, 'a jumpable peer makes the row a split row')
  assert.match(source, /splitToggle \? h\('span', \{ 'data-row-part': 'body', className: 'kode-panel-split-body',\s*onClick: event => \{ if \(!event\?\.target\?\.closest\?\.\('button,a'\)\) onClick\(event\) \} \}, body\)/, 'a split row is a span that ignores clicks on its own buttons, so nothing nests inside a button element')
  assert.match(communication, /h\('p', \{ className: 'kode-panel-meta kode-relay-jump-notice', role: 'status', 'aria-live': 'polite' \}/, 'the unavailable notice is a status paragraph, not a second jump control')
  assert.match(source, /id: 'kode-shared-memory', order: 240, label: \(\) => kodeT\('共享记忆'\)/)
})

test('Bug-Bot Dialog & Layout: left-text alignment, sidebar header actions, flush panel rows and Plan A nav are in place', () => {
  assert.match(source, /\.kode-field-select\{[^}]*text-align:left/)
  assert.match(source, /\.kode-field-select>span\{min-width:0;text-align:left;/)
  assert.match(source, /\.kode-agent-editor \.kode-field>span,\.kode-bot-quick-create \.kode-field>span,\.kode-bot-start \.kode-field>span\{display:block;min-width:0;text-align:left\}/)
  assert.match(source, /\.kode-bot-workspaces-field,\.kode-bot-workspaces-title>strong,\.kode-bot-workspace-text,\.kode-bot-workspace-text>strong,\.kode-bot-workspace-text>span,\.kode-bot-workspaces-note\{text-align:left\}/)
  assert.match(source, /className: 'kode-bot-routine-picks'/)
  assert.match(source, /\.kode-bot-nameplate-avatar\{position:absolute;left:14px;top:30px;display:inline-flex;align-items:center;justify-content:center;padding:4px;border-radius:50%;corner-shape:round;background:var\(--dsw-alias-bg-surface-l1,var\(--dsw-alias-bg-module-platform\)\)\}/, 'the nameplate avatar frame is an exact centered circle without clipping its status dot')
  assert.match(source, /\.kode-bot-nameplate-body\{display:flex;flex-direction:column;gap:8px;padding:46px 18px 14px\}/, 'the nameplate body lines up with the 2px-offset avatar')
  assert.match(source, /\.kode-internal-body\{padding:12px 16px 16px 38px;/)
  assert.match(source, /\.kode-dispatch-receipt\{[^}]*justify-content:flex-start[^}]*text-align:left/)
  assert.match(source, /\.kode-session-bot-board,\.kode-session-bot-connectors\{display:flex;flex-direction:column;gap:8px\}/, 'right panel bot sections sit flush with sibling panel rows')
  assert.match(source, /\.kode-bots-header-actions\{margin-left:auto;flex:none;display:inline-flex;align-items:center;gap:4px;opacity:0;pointer-events:none;transition:opacity 120ms ease\}/, 'sidebar bot header actions hide by default until hovered or focused')
  assert.match(source, /\.kode-bots-section-header:hover \.kode-bots-header-actions,\.kode-bots-section-header:focus-within \.kode-bots-header-actions,\.kode-bots-header-actions:focus-within\{opacity:1;pointer-events:auto\}/)
  assert.match(source, /\[class\*="root"\]\[class\*="collapsed"\] \.kode-bots-header-actions\{display:none\}/)
  assert.match(source, /\.kode-bots-section-header\{[^}]*height:var\(--workspace-toolbar-height,30px\)/)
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

test('partner sidebar header layout toggle switches BotsNest between sections cards and rail avatar grid without pin UI', () => {
  const storage = new Map()
  const opened = []
  const updates = []
  const botsPageOpens = []
  const starts = []
  const findAll = (node, predicate, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
    if (predicate(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, predicate, out)
    return out
  }
  const bots = [
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', last_active_at: 20, notification_unread: 2, pinned: true },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', last_active_at: 10 },
  ]
  const statuses = new Map([['m2', { pendingInteraction: { kind: 'approval' } }]])
  const uiSession = { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } }
  const watches = { runs: [{ bot: 'b1', status: 'running' }] }
  let activityEnabled = false
  const scope = {
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    h,
    clearTimeout,
    setTimeout,
    React: { Fragment: 'fragment' },
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: value => ({ current: value }),
    useEffect: () => {},
    useSyncExternalStore: (_, read) => read(),
    useActivityEnabled: () => activityEnabled,
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarStatuses: new Map(),
    useBots: () => ({ data: { bots }, error: '' }),
    useWatches: () => ({ data: watches }),
    useAvatarLibrary: () => ({}),
    IconChevronDownOutlineRegular: 'chevron',
    IconPlusOutlineRegular: 'plus',
    IconSettingsOutlineRegular: 'settings',
    openBotStart: id => starts.push(id),
    openBotsPage: () => botsPageOpens.push(true),
    openBotSettings: () => {},
    BotAvatar: 'avatar',
    botBannerStyle: () => null,
    botsCall: async input => { updates.push(input) },
    publishBots: () => {},
    pendingBadges: { approval: { label: '审批', title: '待审批' } },
    PendingBadge: 'pending',
    createPortal: (child, target) => ({ child, target, children: [] }),
    avatarContext: {
      get: name => name === 'uiSession' ? uiSession : undefined,
      sessions: {
        list: {
          subscribe: () => () => {},
          getSnapshot: () => ({ byId: { m1: { retainedBy: { mainView: 1 } } } }),
        },
      },
    },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
  }
  vm.runInNewContext([
    statusSource,
    source.slice(source.indexOf('  const BOTS_COLLAPSED_KEY'), source.indexOf('  function botBannerStyle(')),
    source.slice(source.indexOf('  function useCurrentSessionId()'), source.indexOf('  function BotModelPicker(')),
    'Object.assign(globalThis, { BotsSidebarSection, BotsNest, toggleBotsSidebarStyle })',
  ].join('\n'), scope)

  const renderSection = () => scope.BotsSidebarSection({ wide: true, openSession: id => opened.push(id) })
  const headerActions = () => findAll(renderSection(), n => n.props?.className === 'kode-bots-header-actions')[0]
  const sectionNode = renderSection()
  const headerNode = findAll(sectionNode, n => n.props?.className === 'kode-bots-section-header')[0]
  const actions = headerActions()
  assert.equal(actions.props.className, 'kode-bots-header-actions')
  assert.equal(actions.children.length, 3)
  const [toggleBtn, allBotsBtn, createBtn] = actions.children
  const collapseBtn = findAll(headerNode, n => n.props?.className?.includes?.('kode-bots-collapse-btn'))[0]
  assert.equal(headerNode.children[0].props.className, 'kode-bots-section-label')
  assert.equal(headerNode.children[1], collapseBtn, 'collapse button sits directly to the right of Bots title')
  assert.equal(toggleBtn.props['aria-pressed'], false)
  assert.equal(allBotsBtn.props['aria-label'], '全部伙伴')
  assert.equal(createBtn.props['aria-label'], '新建伙伴')
  assert.equal(collapseBtn.props['aria-label'], '折叠伙伴')
  assert.equal(collapseBtn.props['aria-expanded'], true)
  allBotsBtn.props.onClick({ stopPropagation() {} })
  assert.equal(botsPageOpens.length, 1)
  createBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(starts, [null])

  // Whole-header click outside icon buttons toggles collapse; clicking icon button does not double-toggle
  headerNode.props.onClick({ target: { closest: () => null } })
  assert.equal(storage.get('kode.dsh.botsCollapsed'), '1')
  headerNode.props.onClick({ target: { closest: sel => sel.includes('header-actions') ? actions : null } })
  assert.equal(storage.get('kode.dsh.botsCollapsed'), '1')
  headerNode.props.onClick({ target: { closest: () => null } })
  assert.equal(storage.get('kode.dsh.botsCollapsed'), '0')

  // Default: sections card layout
  const renderNest = () => scope.BotsNest({ collapsed: false, data: { bots }, watches, statuses, openSession: id => opened.push(id) })
  const sectionsTree = renderNest()
  assert.equal(sectionsTree.props.className, 'kode-bots-list is-sections')
  assert.equal(findAll(sectionsTree, n => n.props?.className?.includes?.('kode-bot-row')).length, 2)
  assert.equal(findAll(sectionsTree, n => n.props?.className === 'kode-bot-pin-rail').length, 0)

  // Toggle to compact rail layout
  toggleBtn.props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'rail')
  assert.equal(headerActions().children[0].props['aria-pressed'], true)

  const railTree = renderNest()
  assert.equal(railTree.props.className, 'kode-bots-list is-rail')
  const railBox = findAll(railTree, n => n.props?.className === 'kode-bot-pin-rail')[0]
  assert.ok(railBox)
  const railItems = findAll(railBox, n => n.props?.className?.includes?.('kode-bot-rail-item'))
  assert.equal(railItems.length, 2)
  assert.equal(railItems[0].props.className, 'kode-bot-rail-item is-selected')
  assert.equal(railItems[1].props.className, 'kode-bot-rail-item')
  assert.equal(findAll(railTree, n => n.props?.className?.includes?.('kode-bot-row')).length, 0, 'rail does not render a second card list')
  assert.deepEqual(findAll(railBox, n => n.type === 'avatar').map(n => n.props.size), [36, 36])
  assert.equal(findAll(railItems[0], n => n.props?.className === 'kode-bot-badge')[0]?.children?.[0], 2)
  assert.equal(findAll(railItems[0], n => n.props?.className === 'kode-bot-busy').length, 0)
  assert.equal(findAll(railItems[0], n => n.props?.className === 'kode-bot-rail-pin').length, 1)
  assert.equal(findAll(railItems[1], n => n.type === 'pending').length, 1)
  findAll(railItems[0], n => n.props?.className === 'kode-bot-rail-open')[0].props.onClick()
  assert.deepEqual(opened, ['m1'])
  assert.equal(updates.length, 1)
  assert.equal(updates[0].action, 'mark_notifications_read')

  // Toggle back to sections
  headerActions().children[0].props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.botsSidebarStyle'), 'sections')
  assert.equal(headerActions().children[0].props['aria-pressed'], false)
  assert.equal(renderNest().props.className, 'kode-bots-list is-sections')

  // Activity reminder capability owns the global unread badge; legacy numeric partner counts step aside.
  const collapsedStatus = () => findAll(renderSection(), n => n.props?.className === 'kode-bots-section-status')[0]
  assert.equal(findAll(renderNest(), n => n.props?.className === 'kode-bot-badge').length, 1, 'sections roster keeps legacy unread before activity capability')
  findAll(renderSection(), n => n.props?.className === 'kode-bots-section-header')[0].props.onClick({ target: { closest: () => null } })
  assert.equal(findAll(collapsedStatus(), n => n.props?.className === 'kode-bot-badge').length, 1, 'collapsed header keeps legacy unread before activity capability')
  findAll(renderSection(), n => n.props?.className === 'kode-bots-section-header')[0].props.onClick({ target: { closest: () => null } })
  activityEnabled = true
  assert.equal(findAll(renderNest(), n => n.props?.className === 'kode-bot-badge').length, 0, 'sections roster drops the second unread count once activity reminders are live')
  assert.equal(findAll(renderNest(), n => n.type === 'pending').length, 1, 'sections roster keeps pending interaction markers')
  findAll(renderSection(), n => n.props?.className === 'kode-bots-section-header')[0].props.onClick({ target: { closest: () => null } })
  assert.equal(findAll(collapsedStatus(), n => n.props?.className === 'kode-bot-badge').length, 0, 'collapsed header drops its legacy unread count once activity reminders are live')
  assert.equal(findAll(collapsedStatus(), n => n.type === 'pending').length, 1, 'collapsed header keeps pending interaction markers')
})


/** Mini React + DSH host harness using real SessionSnapshot ({ sessionId }, no id) and props.actions.setView. */
function createBotSettingsHostHarness({ bots, initialSessionId = null, onBotsCall, openViewTrap } = {}) {
  const win = new EventTarget()
  win.innerWidth = 1200
  win.innerHeight = 800
  const doc = { body: {}, addEventListener() {}, removeEventListener() {}, hidden: false }

  const findAll = (node, predicate, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
    if (predicate(node)) out.push(node)
    for (const child of node.children ?? []) findAll(child, predicate, out)
    return out
  }

  // Simulated DSH sessions.list store
  const sessionListListeners = new Set()
  let activeSessionId = initialSessionId
  const sessionsById = {}
  const ensureSessionRow = id => {
    if (!id) return
    if (!sessionsById[id]) sessionsById[id] = { id, retainedBy: { mainView: 0 } }
  }
  for (const bot of bots) {
    ensureSessionRow(bot.main_session_id)
    for (const s of bot.sessions ?? []) ensureSessionRow(s.id)
  }
  ensureSessionRow(initialSessionId)
  const setActiveSession = nextId => {
    ensureSessionRow(nextId)
    for (const row of Object.values(sessionsById)) row.retainedBy = { mainView: 0 }
    if (nextId) sessionsById[nextId].retainedBy = { mainView: 1 }
    activeSessionId = nextId
    for (const fn of [...sessionListListeners]) fn()
  }
  setActiveSession(initialSessionId)

  // Simulated DSH conversation.view slots + active view per session
  const registeredViews = new Map()
  const activeViewBySession = new Map()
  const setViewCalls = []
  const openViewCalls = []
  const openSessionCalls = []
  const botsPageOpens = []
  let activeSlotEntry = null

  const getViews = () => [{ id: 'chat' }, ...registeredViews.values()]
  const setViewForSession = (sid, viewId) => {
    setViewCalls.push({ sessionId: sid, viewId })
    if (!getViews().some(v => v.id === viewId)) return
    activeViewBySession.set(sid, viewId)
  }

  const slots = {
    register(options, component) {
      const entry = { ...options, component }
      registeredViews.set(options.id, entry)
      activeSlotEntry = entry
      return () => {
        if (registeredViews.get(options.id) === entry) {
          registeredViews.delete(options.id)
          activeSlotEntry = null
          // Real DSH host falls back to 'chat' if the active custom view tab is unregistered.
          for (const [sid, vid] of activeViewBySession.entries()) {
            if (vid === options.id) activeViewBySession.set(sid, 'chat')
          }
        }
      }
    },
  }

  const avatarContext = {
    sessions: {
      list: {
        subscribe: fn => { sessionListListeners.add(fn); return () => sessionListListeners.delete(fn) },
        getSnapshot: () => ({ byId: sessionsById }),
      },
    },
    slots,
    get: name => name === 'uiWorkspace' ? {
      openSession: async id => {
        openSessionCalls.push(id)
        setActiveSession(id)
      },
    } : undefined,
  }

  // Minimal stateful React runtime per mounted component instance
  const createComponentHost = () => {
    const states = []
    const refs = []
    const effects = []
    let stateIdx = 0
    let refIdx = 0
    let effectIdx = 0
    return {
      begin() { stateIdx = 0; refIdx = 0; effectIdx = 0 },
      useState(initial) {
        const i = stateIdx++
        if (!(i in states)) states[i] = typeof initial === 'function' ? initial() : initial
        const setter = next => { states[i] = typeof next === 'function' ? next(states[i]) : next }
        return [states[i], setter]
      },
      useRef(initial) {
        const i = refIdx++
        if (!(i in refs)) refs[i] = { current: initial }
        return refs[i]
      },
      useEffect(fn, deps) {
        const i = effectIdx++
        const prev = effects[i]
        const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps[k]))
        if (changed) {
          prev?.cleanup?.()
          effects[i] = { deps, cleanup: fn() }
        }
      },
      unmount() {
        for (const item of effects) item?.cleanup?.()
        effects.length = 0
      },
    }
  }

  let currentHost = createComponentHost()
  const renderedSettingsPages = []
  let requestedBotStartVal

  const scope = {
    window: win,
    document: doc,
    CustomEvent,
    setTimeout,
    clearTimeout,
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    h,
    React: {
      Fragment: 'fragment',
      useRef: initial => currentHost.useRef(initial),
    },
    useState: initial => currentHost.useState(initial),
    useRef: initial => currentHost.useRef(initial),
    useEffect: (fn, deps) => currentHost.useEffect(fn, deps),
    useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
    createPortal: (child, target) => ({ type: 'portal', props: { target }, children: [child] }),
    avatarContext,
    transport: { current: 'local', path: p => p },
    sessionTreeStore: { links: [], listeners: new Set() },
    avatarSnapshot: { loaded: false, avatars: [] },
    avatarPending: false,
    loadAvatars: async () => {},
    kodeEmbedded: () => false,
    fetchHost: async () => { throw new Error('unexpected fetchHost') },
    parseHostJson: async r => r.json(),
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarSnapshot: new Map(),
    emptyAvatarStatuses: new Map(),
    pendingBadges: {},
    PendingBadge: 'PendingBadge',
    Button: 'Button',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    IconSettingsOutlineRegular: 'IconSettingsOutlineRegular',
    IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
    IconPlusOutlineRegular: 'IconPlusOutlineRegular',
    BotNameplate: 'BotNameplate',
    AgentAvatar: 'AgentAvatar',
    useAvatarLibrary: () => ({ loaded: true, avatars: [] }),
    useWatches: () => ({ data: { watches: [{ bot: 'b1', enabled: true }], tasks: [{ id: 't1', bot: 'b1', kind: 'task', status: 'needs_user', closed: false, updated: 1 }], runs: [], unseen: { b1: 2 } } }),
    useMemo: fn => fn(),
    useSessionCatalog: () => avatarContext.sessions.list.getSnapshot().byId,
    useSessionTreeLinks: () => [],
    navigationStrokeWidth: 1.5,
    sidebarIconSize: 16,
    closeKodePanel: () => {},
    openBotsPage: () => botsPageOpens.push(requestedBotStartVal),
    openBotChat: async id => {
      openSessionCalls.push(id)
      setActiveSession(id)
    },
    get requestedBotStart() { return requestedBotStartVal },
    set requestedBotStart(v) { requestedBotStartVal = v },
    BOT_SETTINGS_TABS: [['identity', '身份'], ['appearance', '外观'], ['runtime', '模型与运行'], ['delegation', '委派'], ['memory', '记忆'], ['channels', '连接渠道'], ['skills', '插件与技能'], ['routines', '关注与定时'], ['advanced', '更多']],
    BOT_SETTINGS_TAB_IDS: { profile: 'identity', persona: 'identity', run: 'runtime', delegate: 'delegation', roles: 'delegation', memories: 'memory', connectors: 'channels', plugins: 'skills', capabilities: 'skills', automation: 'routines', tasks: 'routines', watches: 'routines', more: 'advanced' },
    BotSettingsPage: props => {
      renderedSettingsPages.push({ botId: props.bot?.id, initialTab: props.initialTab, requestSeq: props.requestSeq })
      return h('BotSettingsPage', props)
    },
    botsCall: async body => {
      if (onBotsCall) return onBotsCall(body)
      return { bots }
    },
  }

  // Extract real code from agent-client/bot-profile.js + bots-page.js + agent-client.js slot sync
  const botsStoreCode = source.slice(source.indexOf('  let botsSnapshot = {'), source.indexOf('  const unreadCount = value =>'))
  const openBotStartCode = source.slice(source.indexOf('  function openBotStart('), source.indexOf('  // Sidebar nameplate & card banner presets.'))
  const botOfSessionToNestCode = source.slice(source.indexOf('  const BOTS_COLLAPSED_KEY'), source.indexOf('  function BotModelPicker('))
  const popoverCode = source.slice(source.indexOf('  function BotProfilePopover('), source.indexOf('  // Orca-style quick scratch creator'))
  const sessionSettingsViewCode = source.slice(source.indexOf('  function BotSessionSettingsView('), source.indexOf('  // Where bots without a chosen workspace'))

  vm.runInNewContext([
    statusSource,
    botsStoreCode,
    'function useBots() { return useSyncExternalStore(botsStore.subscribe, botsStore.getSnapshot) }',
    openBotStartCode,
    botOfSessionToNestCode,
    popoverCode,
    sessionSettingsViewCode,
    'Object.assign(globalThis, { publishBots, refreshBots, botsStore, botOfSession, bindBotMainSession, greetPartner, partnerSettingsPending, openBotSettings, BotSettingsViewBridge, BotsNest, BotProfilePopover, BotSessionSettingsView, getPendingBotSettings: () => pendingBotSettings })',
  ].join('\n'), scope)

  scope.publishBots({ data: { bots, agents: [{ backend_key: 'claude', name: 'Claude' }], workspaces: [] }, error: '' })
  const disposeSlot = slots.register({ id: 'kode-bot-settings' }, scope.BotSessionSettingsView)

  const bridgeHosts = new Map()
  const settingsViewHosts = new Map()
  const nestHost = createComponentHost()
  const popoverHost = createComponentHost()

  const renderBridge = (sid, { omitPropsSessionId = false } = {}) => {
    if (!sid) return null
    if (!bridgeHosts.has(sid)) bridgeHosts.set(sid, createComponentHost())
    currentHost = bridgeHosts.get(sid)
    currentHost.begin()
    // Real DSH SessionSnapshot has `sessionId` and NO `id`.
    const snapshot = { sessionId: sid }
    const props = {
      native: 'NativeConversationSession',
      ...(omitPropsSessionId ? {} : { sessionId: sid }),
      useSession: select => select(snapshot),
      useConversationViews: select => select(getViews()),
      openView: (...args) => {
        openViewCalls.push(args)
        openViewTrap?.(...args)
      },
      actions: { setView: viewId => setViewForSession(sid, viewId) },
    }
    return scope.BotSettingsViewBridge(props)
  }

  const renderActiveSettingsView = () => {
    if (!activeSessionId || activeViewBySession.get(activeSessionId) !== 'kode-bot-settings') return null
    if (!registeredViews.has('kode-bot-settings')) return null
    if (!settingsViewHosts.has(activeSessionId)) settingsViewHosts.set(activeSessionId, createComponentHost())
    currentHost = settingsViewHosts.get(activeSessionId)
    currentHost.begin()
    const tree = scope.BotSessionSettingsView({ sessionId: activeSessionId })
    if (tree?.children?.[0]?.type === scope.BotSettingsPage) {
      scope.BotSettingsPage(tree.children[0].props)
    }
    return tree
  }

  const renderBotsNest = () => {
    currentHost = nestHost
    currentHost.begin()
    return scope.BotsNest({
      collapsed: false,
      data: scope.botsStore.getSnapshot().data,
      error: '',
      watches: { runs: [] },
      statuses: new Map(),
      catalogById: sessionsById,
      openSession: async id => {
        openSessionCalls.push(id)
        setActiveSession(id)
      },
    })
  }

  const renderPopover = (bot, handlers) => {
    currentHost = popoverHost
    currentHost.begin()
    return scope.BotProfilePopover({
      bot,
      data: scope.botsStore.getSnapshot().data,
      busy: false,
      ...handlers,
    })
  }

  const unmountAll = () => {
    disposeSlot()
    for (const hst of bridgeHosts.values()) hst.unmount()
    for (const hst of settingsViewHosts.values()) hst.unmount()
    nestHost.unmount()
    popoverHost.unmount()
  }

  return {
    scope,
    findAll,
    renderBridge,
    renderActiveSettingsView,
    renderBotsNest,
    renderPopover,
    setActiveSession,
    getActiveSession: () => activeSessionId,
    getActiveView: sid => activeViewBySession.get(sid ?? activeSessionId) ?? 'chat',
    hasSettingsTab: () => renderBridge(activeSessionId).props.useConversationViews(views => views.some(view => view.id === 'kode-bot-settings')),
    setViewCalls,
    openViewCalls,
    openSessionCalls,
    renderedSettingsPages,
    botsPageOpens,
    getRequestedBotStart: () => requestedBotStartVal,
    unmountAll,
  }
}

test('sidebar .kode-bot-pin replaces .kode-bot-gear as non-nested sibling button, toggles set_pinned without opening chat, guards concurrency and rolls back on failure', async () => {
  const calls = []
  let failPin = false
  let pendingResolver = null
  const initialBots = [
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', sessions: [{ id: 'm1' }], last_active_at: 10, pinned: false },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', sessions: [{ id: 'm2' }], last_active_at: 20, pinned: false },
  ]
  const harness = createBotSettingsHostHarness({
    bots: initialBots,
    initialSessionId: 'm1',
    onBotsCall: async body => {
      calls.push(body)
      if (body?.action === 'set_pinned') {
        if (pendingResolver) return pendingResolver
        if (failPin) throw new Error('置顶保存失败')
        return {
          bots: initialBots.map(row => row.id === body.id ? { ...row, pinned: body.pinned, pinned_at: body.pinned ? 500 : null } : row),
        }
      }
      return { bots: initialBots }
    },
  })
  try {
    let nestTree = harness.renderBotsNest()
    assert.equal(harness.findAll(nestTree, n => n.props?.className === 'kode-bot-gear').length, 0, 'sidebar card no longer renders top-right settings gear button')
    const lines = harness.findAll(nestTree, n => n.props?.className === 'kode-bot-line')
    assert.equal(lines.length, 2)
    const directChildren = lines[0].children
    assert.equal(directChildren.length, 3, '.kode-bot-line has outer aura glow, .kode-bot-row container and sibling .kode-bot-pin')
    assert.equal(directChildren[0].props.className, 'kode-bot-aura-glow')
    assert.equal(directChildren[0].props['aria-hidden'], true)
    assert.equal(directChildren[0].children[0].props.className, 'kode-bot-outer-aura')
    assert.equal(directChildren[1].type, 'div', '.kode-bot-row is a non-button container so badges never nest inside a button')
    assert.ok(directChildren[1].props.className.includes('kode-bot-row'))
    const openBtn = harness.findAll(directChildren[1], n => n.type === 'button' && n.props?.className === 'kode-bot-open')
    assert.equal(openBtn.length, 1, '.kode-bot-row contains an overlay primary .kode-bot-open button')
    assert.equal(directChildren[2].type, 'button')
    assert.equal(directChildren[2].props.className, 'kode-bot-pin')
    assert.equal(directChildren[2].props['aria-pressed'], false)
    assert.equal(directChildren[2].props['aria-label'], '置顶')
    assert.equal(directChildren[2].props.title, '置顶')
    for (const line of lines) {
      const allButtons = harness.findAll(line, n => n.type === 'button')
      for (const btn of allButtons) {
        const nested = harness.findAll(btn, n => n !== btn && (n.type === 'button' || n.props?.role === 'button'))
        assert.equal(nested.length, 0, 'no <button> contains a nested <button> or role=button')
      }
    }

    // Beta (last_active_at=20) sorts before Alpha (last_active_at=10); click Alpha's Pin button while checking concurrency guard
    const alphaLine = lines.find(l => harness.findAll(l, n => n.props?.className === 'kode-bot-name')[0]?.children?.includes('Alpha'))
    const alphaPin = harness.findAll(alphaLine, n => n.props?.className?.includes?.('kode-bot-pin'))[0]
    let stopped = false, prevented = false
    const deferred = Promise.withResolvers()
    pendingResolver = deferred.promise
    alphaPin.props.onClick({ stopPropagation: () => { stopped = true }, preventDefault: () => { prevented = true } })
    // Second rapid click while in-flight is ignored
    alphaPin.props.onClick({ stopPropagation() {}, preventDefault() {} })
    assert.equal(stopped, true)
    assert.equal(prevented, true)
    assert.equal(harness.openSessionCalls.length, 0, 'pin click never opens conversation')
    assert.equal(calls.length, 1, 'concurrent duplicate pin click is debounced')
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0])), { action: 'set_pinned', id: 'b1', pinned: true })

    deferred.resolve({
      bots: initialBots.map(row => row.id === 'b1' ? { ...row, pinned: true, pinned_at: 500 } : row),
    })
    pendingResolver = null
    await new Promise(resolve => setImmediate(resolve))
    nestTree = harness.renderBotsNest()
    const pinnedLines = harness.findAll(nestTree, n => n.props?.className === 'kode-bot-line')
    assert.equal(harness.findAll(pinnedLines[0], n => n.props?.className === 'kode-bot-name')[0].children[0], 'Alpha', 'pinned Alpha rises to first position')
    const pinnedBtn = harness.findAll(pinnedLines[0], n => n.props?.className?.includes?.('kode-bot-pin'))[0]
    assert.equal(pinnedBtn.props['aria-pressed'], true)
    assert.equal(pinnedBtn.props['aria-label'], '取消置顶')
    assert.equal(pinnedBtn.props.title, '取消置顶')

    // Failure case on Beta: rolls back optimistic state (aria-pressed stays false) and renders error feedback
    failPin = true
    const betaPin = harness.findAll(pinnedLines[1], n => n.props?.className?.includes?.('kode-bot-pin'))[0]
    betaPin.props.onClick({ stopPropagation() {}, preventDefault() {} })
    await new Promise(resolve => setImmediate(resolve))
    nestTree = harness.renderBotsNest()
    const betaLineAfterFail = harness.findAll(nestTree, n => n.props?.className === 'kode-bot-line')
      .find(l => harness.findAll(l, n => n.props?.className === 'kode-bot-name')[0]?.children?.includes('Beta'))
    const betaPinAfterFail = harness.findAll(betaLineAfterFail, n => n.props?.className?.includes?.('kode-bot-pin'))[0]
    assert.equal(betaPinAfterFail.props['aria-pressed'], false, 'failed pin never leaves button mislabeled as pinned')
    assert.equal(betaPinAfterFail.props['aria-label'], '置顶')
    const alertNode = harness.findAll(nestTree, n => n.props?.role === 'alert')[0]
    assert.ok(alertNode, 'failed pin renders error feedback')
    assert.match(alertNode.children.join(''), /置顶保存失败/)
  } finally {
    harness.unmountAll()
  }
})

test('same-session click on BotProfilePopover entries switches to kode-bot-settings via actions.setView and selects sub-tab while sidebar card keeps only Pin button', async () => {
  const bots = [
    {
      id: 'b1', name: 'Alpha', agent: 'claude', main_session_id: 'm1',
      sessions: [{ id: 'm1' }], connectors: [{ type: 'wecom', enabled: true }], last_active_at: 100,
    },
  ]
  const harness = createBotSettingsHostHarness({
    bots,
    initialSessionId: 'm1',
    openViewTrap: () => { throw new Error('openView must not be called for custom conversation.view slot') },
  })
  try {
    await Promise.resolve()
    // Omit props.sessionId to prove useSession(state => state?.sessionId ?? state?.id) reads real SessionSnapshot.sessionId.
    harness.renderBridge('m1', { omitPropsSessionId: true })
    assert.equal(harness.hasSettingsTab(), true)
    assert.equal(harness.getActiveView('m1'), 'chat')

    // 1. Sidebar card has Pin button and no top-right settings gear button
    const nestTree = harness.renderBotsNest()
    assert.equal(harness.findAll(nestTree, n => n.props?.className === 'kode-bot-gear').length, 0)
    assert.equal(harness.findAll(nestTree, n => n.props?.className?.includes?.('kode-bot-pin')).length, 1)

    // 2. Click every BotProfilePopover entry: card body, footer 看板 / 连接器 / 伙伴设置, and notice bar (no top gear)
    const popTree = harness.renderPopover(bots[0], {
      onMessage: () => {},
      onBoard: () => void harness.scope.openBotSettings(bots[0], 'automation'),
      onConnectors: () => void harness.scope.openBotSettings(bots[0], 'connectors'),
      onEdit: () => void harness.scope.openBotSettings(bots[0], 'identity'),
      onWatches: () => void harness.scope.openBotSettings(bots[0], 'automation'),
      onClose: () => {},
    })

    assert.equal(harness.findAll(popTree, n => n.props?.className === 'kode-bot-pop-top-gear').length, 0, 'BotProfilePopover does not render top-right 伙伴设置 button')
    const cardBody = harness.findAll(popTree, n => n.props?.className === 'kode-bot-popover-edit')[0]
    const noticeBar = harness.findAll(popTree, n => n.props?.className === 'kode-bot-popover-notice')[0]
    const actionsBar = harness.findAll(popTree, n => n.props?.className === 'kode-bot-popover-actions')[0]
    assert.ok(actionsBar, 'BotProfilePopover renders bottom actions bar')
    const buttons = harness.findAll(actionsBar, n => n.type === 'Button')
    const boardBtn = buttons.find(b => b.children.includes('看板'))
    const connectorsBtn = buttons.find(b => b.children.includes('连接器'))
    const footerSettingsBtn = buttons.find(b => b.children.includes('伙伴设置'))
    assert.ok(cardBody && noticeBar && boardBtn && connectorsBtn && footerSettingsBtn)

    // Footer 伙伴设置 -> identity switches active view to kode-bot-settings via actions.setView
    footerSettingsBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(harness.openViewCalls.length, 0)
    harness.renderBridge('m1', { omitPropsSessionId: true })
    assert.equal(harness.getActiveView('m1'), 'kode-bot-settings')
    assert.deepEqual(harness.setViewCalls.at(-1), { sessionId: 'm1', viewId: 'kode-bot-settings' })
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).botId, 'b1')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'identity')

    // Notice bar -> automation (normalized to routines)
    noticeBar.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'routines')

    // Footer 连接器 -> connectors (normalized to channels)
    connectorsBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'channels')

    // Footer 看板 -> automation (normalized to routines)
    boardBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'routines')

    // Card body -> identity
    cardBody.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'identity')

    // Footer 伙伴设置 -> identity (bumps requestSeq)
    const seqBefore = harness.renderedSettingsPages.at(-1).requestSeq
    footerSettingsBtn.props.onClick()
    await new Promise(resolve => setImmediate(resolve))
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'identity')
    assert.ok(harness.renderedSettingsPages.at(-1).requestSeq > seqBefore)
    assert.equal(harness.openViewCalls.length, 0)
  } finally {
    harness.unmountAll()
  }
})

test('cross-session settings click from plain session and another partner opens target session and switches to kode-bot-settings via BotSettingsViewBridge', async () => {
  const bots = [
    { id: 'b1', name: 'Alpha', agent: 'claude', main_session_id: 'm1', sessions: [{ id: 'm1' }], last_active_at: 20 },
    { id: 'b2', name: 'Beta', agent: 'claude', main_session_id: 'm2', sessions: [{ id: 'm2' }], last_active_at: 10 },
  ]
  const harness = createBotSettingsHostHarness({
    bots,
    initialSessionId: 'plain-1',
    openViewTrap: () => { throw new Error('openView must not be called') },
  })
  try {
    // Case A: Starting from an ordinary non-partner session
    harness.renderBridge('plain-1', { omitPropsSessionId: true })
    assert.equal(harness.hasSettingsTab(), false)

    const ok1 = await harness.scope.openBotSettings(bots[0], 'connectors')
    assert.equal(ok1, true)
    assert.deepEqual(harness.openSessionCalls, ['m1'])
    assert.equal(harness.getActiveSession(), 'm1')
    assert.equal(harness.hasSettingsTab(), true)

    // Host mounts BotSettingsViewBridge for m1 AFTER openSession completes -> useEffect switches view
    harness.renderBridge('m1', { omitPropsSessionId: true })
    assert.equal(harness.getActiveView('m1'), 'kode-bot-settings')
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).botId, 'b1')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'channels')
    assert.equal(harness.scope.getPendingBotSettings(), null, 'pending target is cleared once BotSessionSettingsView resolves bot')

    // Case B: Switching from partner b1 (m1) to partner b2 (m2)
    const ok2 = await harness.scope.openBotSettings(bots[1], 'automation')
    assert.equal(ok2, true)
    assert.deepEqual(harness.openSessionCalls, ['m1', 'm2'])
    assert.equal(harness.getActiveSession(), 'm2')
    assert.equal(harness.hasSettingsTab(), true)

    harness.renderBridge('m2', { omitPropsSessionId: false })
    assert.equal(harness.getActiveView('m2'), 'kode-bot-settings')
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).botId, 'b2')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'routines')
    assert.equal(harness.openViewCalls.length, 0)
  } finally {
    harness.unmountAll()
  }
})

test('partner without main_session_id greeted into settings stays on kode-bot-settings despite delayed/stale refreshBots race, and greet failure falls back cleanly', async () => {
  const botNoMain = { id: 'b-new', name: 'Newbie', agent: 'claude', main_session_id: null, sessions: [], last_active_at: 5 }
  let resolveRefresh
  let mode = 'greet-ok'
  const harness = createBotSettingsHostHarness({
    bots: [botNoMain],
    initialSessionId: 'plain-1',
    onBotsCall: async body => {
      if (body?.action === 'greet') {
        if (mode === 'greet-fail') throw new Error('Agent 未就绪')
        return { sessionId: 'm-greeted' }
      }
      // Simulate refreshBots returning stale data that does not yet list m-greeted
      return new Promise(resolve => { resolveRefresh = () => resolve({ bots: [botNoMain], agents: [], workspaces: [] }) })
    },
  })
  try {
    harness.renderBridge('plain-1', { omitPropsSessionId: true })

    // Start openBotSettings; greet returns m-greeted, bindBotMainSession binds it immediately, refreshBots is in-flight
    const pendingOpen = harness.scope.openBotSettings(botNoMain, 'runtime')
    await new Promise(resolve => setImmediate(resolve))
    // Even before refreshBots resolves, botsSnapshot already knows main_session_id = m-greeted
    assert.equal(harness.scope.botsStore.getSnapshot().data.bots[0].main_session_id, 'm-greeted')
    // Resolve refreshBots with stale payload (no main_session_id) -> optimistic binding must be preserved
    resolveRefresh()
    const opened = await pendingOpen
    assert.equal(opened, true)
    assert.equal(harness.getActiveSession(), 'm-greeted')
    assert.equal(harness.hasSettingsTab(), true)

    harness.renderBridge('m-greeted', { omitPropsSessionId: true })
    assert.equal(harness.getActiveView('m-greeted'), 'kode-bot-settings')
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).botId, 'b-new')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'runtime')

    // Trigger another session list sync after pendingBotSettings is cleared: tab must NOT unmount back to chat
    harness.setActiveSession('m-greeted')
    assert.equal(harness.hasSettingsTab(), true)
    assert.equal(harness.getActiveView('m-greeted'), 'kode-bot-settings')

    // Now test greet failure boundary on a partner with no session
    mode = 'greet-fail'
    const botBroken = { id: 'b-broken', name: 'Broken', agent: 'claude', main_session_id: null, sessions: [] }
    harness.scope.publishBots({ data: { bots: [botBroken], agents: [], workspaces: [] }, error: '' })
    const failedResult = await harness.scope.openBotSettings(botBroken, 'connectors')
    assert.equal(failedResult, false)
    assert.equal(harness.botsPageOpens.length, 1, 'opens KodeBotsPage fallback instead of failing silently')
    assert.deepEqual({ ...harness.getRequestedBotStart() }, { id: 'b-broken', tab: 'channels', error: 'Agent 未就绪' })
  } finally {
    harness.unmountAll()
  }
})

test('a pending chat greeting is shared with two settings requests and only the newest opens', async () => {
  const bot = { id: 'race', name: 'Race', sessions: [] }
  const greeting = Promise.withResolvers()
  let requests = 0
  const harness = createBotSettingsHostHarness({ bots: [bot], initialSessionId: 'plain',
    onBotsCall: async body => {
      if (body?.action === 'greet') {
        requests++
        return greeting.promise
      }
      return { bots: [{ ...bot, main_session_id: 'greeted', sessions: [{ id: 'greeted' }] }] }
    },
  })
  try {
    const chat = harness.scope.greetPartner(bot.id).then(() => {
      assert.equal(harness.scope.partnerSettingsPending(bot.id), true)
    })
    const first = harness.scope.openBotSettings(bot, 'runtime')
    const second = harness.scope.openBotSettings(bot, 'skills')
    assert.equal(requests, 1)
    assert.deepEqual(harness.openSessionCalls, [])
    greeting.resolve({ sessionId: 'greeted' })
    assert.deepEqual(await Promise.all([chat, first, second]), [undefined, false, true])
    assert.deepEqual(harness.openSessionCalls, ['greeted'])
    harness.renderBridge('greeted', { omitPropsSessionId: true })
    harness.renderActiveSettingsView()
    assert.equal(harness.getActiveView('greeted'), 'kode-bot-settings')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'skills')
  } finally {
    harness.unmountAll()
  }
})

test('BotSessionSettingsView does not discard pendingBotSettings before botOfSession resolves and falls back via pendingBotSettings.botId', async () => {
  const botNoMain = { id: 'b-race', name: 'Racer', agent: 'claude', main_session_id: null, sessions: [] }
  const harness = createBotSettingsHostHarness({
    bots: [botNoMain],
    initialSessionId: 'm-race',
  })
  try {
    // Simulate a direct pendingBotSettings state before refreshBots has bound m-race to b-race
    await harness.scope.openBotSettings({ id: 'b-race', main_session_id: 'm-race' }, 'skills')
    harness.renderBridge('m-race', { omitPropsSessionId: true })
    assert.equal(harness.hasSettingsTab(), true, 'pendingMatch keeps kode-bot-settings tab alive')
    assert.equal(harness.getActiveView('m-race'), 'kode-bot-settings')

    // First render while botsSnapshot still has main_session_id: null -> renders via botId fallback and keeps pendingBotSettings intact
    harness.renderActiveSettingsView()
    assert.equal(harness.renderedSettingsPages.at(-1).botId, 'b-race')
    assert.equal(harness.renderedSettingsPages.at(-1).initialTab, 'skills')
    assert.ok(harness.scope.getPendingBotSettings(), 'pendingBotSettings is preserved until botOfSession matches')

    // A concurrent session list sync must NOT unmount kode-bot-settings
    harness.setActiveSession('m-race')
    assert.equal(harness.hasSettingsTab(), true)
    assert.equal(harness.getActiveView('m-race'), 'kode-bot-settings')

    // Once refreshBots binds m-race to b-race, BotSessionSettingsView consumes pendingBotSettings cleanly
    harness.scope.bindBotMainSession('b-race', 'm-race')
    harness.renderActiveSettingsView()
    assert.equal(harness.scope.getPendingBotSettings(), null)
    harness.setActiveSession('m-race')
    assert.equal(harness.hasSettingsTab(), true)
    assert.equal(harness.getActiveView('m-race'), 'kode-bot-settings')
  } finally {
    harness.unmountAll()
  }
})

test('Bug-Bot Board Fix: right-panel board rows sit in a zero-gap list, counts/empty align at 6px, trailing Continue button is centered & clickable, and full Kanban keeps 12px gap', () => {
  // 1. Render BotSessionBoardSection and verify PanelList rows + fold button are wrapped inside .kode-session-bot-list
  const opened = []
  const acts = []
  const bot = { id: 'b1', name: '小奏', main_session_id: 's1' }
  const tasks = [
    { id: 't1', bot: 'b1', kind: 'task', status: 'needs_user', title: '确认部署方案' },
    { id: 't2', bot: 'b1', kind: 'task', status: 'in_progress', title: '运行回归测试' },
    { id: 't3', bot: 'b1', kind: 'task', status: 'waiting', title: '等待评审意见' },
    { id: 't4', bot: 'b1', kind: 'task', status: 'planned', title: '整理发布说明' },
  ]
  const flatten = (node, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const child of node) flatten(child, out); return out }
    if (typeof node.type === 'function') return flatten(node.type(node.props ?? {}), out)
    out.push(node)
    for (const child of node.children ?? []) flatten(child, out)
    return out
  }
  const scope = {
    h,
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    React: { Fragment: 'fragment' },
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    transport: { current: 'local' },
    Tooltip: ({ children }) => children,
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    IconClockOutlineRegular: 'IconClock',
    IconPlayOutlineRegular: 'IconPlay',
    IconGoalOutlineRegular: 'IconGoal',
    IconLoadingOutlineRegular: 'IconLoading',
    IconCloseOutlineRegular: 'IconClose',
    useWorkspaceDirectory: () => ({ current: 'local' }),
    useBotsData: () => ({ bots: [bot] }),
    botOfSession: (roster, sid) => roster?.bots?.find(item => item.main_session_id === sid),
    useWatches: () => ({ data: { tasks, runs: [], watches: [] } }),
    openBotSettings: (target, tab) => opened.push({ bot: target.id, tab }),
    taskAct: async payload => { acts.push(payload) },
  }
  vm.runInNewContext([
    source.slice(source.indexOf('  // The board and the parent navigation row keep semantic icons.'), source.indexOf('  // ── Profile-card child rows:')),
    source.slice(source.indexOf('  const panelAvatarStates ='), source.indexOf('  // Only these types have a packaged icon')),
    source.slice(source.indexOf('  /** A pending prompt outranks running'), source.indexOf('  function panelAgentTypeFromName(')),
    source.slice(source.indexOf('  function SessionPanelRow('), source.indexOf('  function SessionGitLocation(')),
    source.slice(source.indexOf('  function PanelList('), source.indexOf('  function DisclosurePanelRows(')),
    '  const cardKey = sessionId => `${transport?.current ?? \'local\'}:${sessionId}`',
    source.slice(source.indexOf('  function BotSessionBoardSection('), source.indexOf('  function BotSessionBoardAction(')),
    'Object.assign(globalThis, { BotSessionBoardSection })',
  ].join('\n'), scope)

  let boardTree = scope.BotSessionBoardSection({
    sessionId: 's1',
    renderFactorySlot: (name, props) => h('button', { type: 'button', 'data-fold-slot': name, 'data-expanded': String(props.expanded) }, props.label),
  })
  while (typeof boardTree?.type === 'function') boardTree = boardTree.type(boardTree.props ?? {})
  assert.equal(boardTree.props.className, 'kode-session-bot-board')
  const directChildren = boardTree.children.filter(Boolean)
  assert.equal(directChildren.length, 2, '.kode-session-bot-board has only filter bar and list wrapper as direct flex children')
  assert.equal(directChildren[0].props.className, 'kode-session-bot-counts')
  assert.equal(directChildren[1].props.className, 'kode-session-bot-list')

  const listNodes = flatten(directChildren[1])
  const panelRows = listNodes.filter(node => node.props && Object.hasOwn(node.props, 'data-session-panel-row'))
  const foldBtns = listNodes.filter(node => node.props?.['data-fold-slot'] === 'conversation.session.panel.fold')
  assert.equal(panelRows.length, 3, 'visibleLimit=3 renders three task rows inside .kode-session-bot-list')
  assert.equal(foldBtns.length, 1, 'fold toggle sits inside .kode-session-bot-list instead of directly under .kode-session-bot-board')

  // needs_user row renders the Continue button inside [data-row-part=trailing] and clicking it dispatches task_upsert without opening full board
  const trailingSlot = flatten(panelRows[0]).find(node => node.props?.['data-row-part'] === 'trailing')
  assert.ok(trailingSlot, 'needs_user task row renders a trailing slot')
  const continueBtn = flatten(trailingSlot).find(node => node.type === 'button' && node.props?.className === 'kode-session-bot-item-act')
  assert.ok(continueBtn, 'trailing slot contains the Continue action button')
  let stopped = false
  continueBtn.props.onClick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.equal(opened.length, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(acts)), [{ action: 'task_upsert', task: { id: 't1', status: 'in_progress' } }])

  // 2. Right-panel bot board CSS: zero-gap list wrapper, 6px horizontal padding on counts/empty, dead item styles removed
  assert.match(source, /\.kode-session-bot-list\{display:flex;flex-direction:column;gap:0;min-width:0\}/)
  assert.match(source, /\.kode-session-bot-counts\{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 6px\}/)
  assert.match(source, /\.kode-session-bot-empty\{margin:0;padding:0 6px;font-size:12px\}/)
  assert.doesNotMatch(source, /\.kode-session-bot-items\{|\.kode-session-bot-item\{|\.kode-session-bot-item-dot\{|\.kode-session-bot-item-title\{/, 'deprecated non-row board styles are removed')

  // 3. Interactive trailing button CSS: vertically centered via top:50% + translateY(-50%) and pointer-events:auto on hover/focus-visible/touch
  assert.match(source, /\[data-kode-panel-row\]>\[data-row-part=trailing\]:has\(button\)\{top:50%;transform:translateY\(-50%\);display:inline-flex;align-items:center\}/)
  assert.match(source, /\[data-kode-panel-row\]:is\(:hover,:has\(:focus-visible\)\)>\[data-row-part=trailing\]:has\(button\)\{opacity:1;pointer-events:auto\}/)
  assert.match(source, /\[data-kode-panel-row\]:is\(:hover,:has\(:focus-visible\)\):has\(>\[data-row-part=trailing\] button\) \[data-row-part=lines\]\{-webkit-mask-image:linear-gradient\(to left,transparent 0 42px,#000 56px\);mask-image:linear-gradient\(to left,transparent 0 42px,#000 56px\)\}/)
  assert.match(source, /\[data-kode-panel-row\]:has\(:focus-visible\)>\[data-row-part=trailing\]:has\(button\)\{opacity:1;pointer-events:auto\}/)
  assert.match(source, /@media\(hover:none\)\{\[data-kode-panel-row\]>\[data-row-part=trailing\]:has\(button\)\{position:static;top:auto;right:auto;transform:none;opacity:1;pointer-events:auto\}\}/)
  assert.match(source, /\.kode-session-bot-item-act\{[^}]*white-space:nowrap;/)

  // 4. Full Kanban board specificity: .kode-bots-section.kode-kanban outranks single-class .kode-bots-section (gap:0; margin-bottom:2px)
  assert.match(source, /\.kode-kanban,\.kode-bots-section\.kode-kanban\{display:flex;flex-direction:column;gap:12px;margin-bottom:0\}/)
  assert.match(source, /\.kode-bots-section\{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px\}/, 'sidebar partner section keeps 0px gap and 2px bottom margin')
})

test('followBotsFreshness marks background catalog changes dirty while hidden, bypasses 30s throttle on return, and avoids storms on unrelated ticks', async () => {
  let now = 1_800_000_000_000
  let hidden = false
  let botsCallCount = 0
  let avatarLoads = 0
  const winListeners = new Map()
  const docListeners = new Map()
  const listListeners = new Set()
  const timers = []
  let byId = {
    m1: { title: 'Main', running: false, updatedAt: 100 },
    c1: { title: 'Child 1', running: true, updatedAt: 100 },
    u1: { title: 'Other Session', running: false, updatedAt: 100 },
  }
  const initialBots = [{ id: 'b1', main_session_id: 'm1', sessions: [{ id: 'm1' }, { id: 'c1', status: 'busy' }] }]
  const addListener = (map, type, fn) => {
    if (!map.has(type)) map.set(type, new Set())
    map.get(type).add(fn)
  }
  const fire = (map, type) => {
    for (const fn of [...(map.get(type) ?? [])]) fn()
  }
  const emitCatalog = () => {
    for (const fn of [...listListeners]) fn()
  }
  const runTimers = () => {
    const batch = timers.splice(0, timers.length)
    for (const entry of batch) {
      if (entry && !entry.cleared) entry.fn()
    }
  }
  const scope = {
    Date: { now: () => now },
    window: { addEventListener: (type, fn) => addListener(winListeners, type, fn) },
    document: {
      get hidden() { return hidden },
      addEventListener: (type, fn) => addListener(docListeners, type, fn),
    },
    setTimeout: (fn, ms) => {
      const entry = { fn, ms, cleared: false }
      timers.push(entry)
      return entry
    },
    clearTimeout: entry => { if (entry) entry.cleared = true },
    botsCall: async () => {
      botsCallCount++
      return { bots: initialBots }
    },
    loadAvatars: async () => { avatarLoads++ },
    avatarContext: {
      sessions: {
        list: {
          subscribe: fn => { listListeners.add(fn); return () => listListeners.delete(fn) },
          getSnapshot: () => ({ byId }),
        },
      },
    },
  }
  const slice = source.slice(source.indexOf('  let botsSnapshot = {'), source.indexOf('  botsListeners.add('))
  vm.runInNewContext(`${slice}\nObject.assign(globalThis, { publishBots, refreshBots, followBotsFreshness })`, scope)

  const flush = () => new Promise(resolve => setImmediate(resolve))

  // Seed initial roster and record botsLastFetchedAt & botsFocusAt.
  await scope.refreshBots()
  assert.equal(botsCallCount, 1)
  scope.followBotsFreshness()
  fire(winListeners, 'focus')
  await flush()
  assert.equal(botsCallCount, 1, 'initial focus within refreshBots 30s minIntervalMs reuses fresh snapshot')
  assert.equal(avatarLoads, 1)

  // 1. Background new child session created while document.hidden=true.
  now += 5_000 // well inside 30s focus throttle!
  hidden = true
  byId = { ...byId, c2: { title: 'New Background Child', running: true, parentSessionId: 'm1' } }
  emitCatalog()
  assert.equal(botsCallCount, 1, 'hidden tab does not fetch immediately')

  // Return to foreground 2s later (still inside 30s focus throttle): must bypass throttle and catch up immediately.
  now += 2_000
  hidden = false
  fire(docListeners, 'visibilitychange')
  await flush()
  assert.equal(botsCallCount, 2, 'returning visible bypasses 30s throttle when dirty while hidden')

  // Subsequent focus right after return stays throttled because dirty flag was cleared.
  now += 1_000
  fire(winListeners, 'focus')
  await flush()
  assert.equal(botsCallCount, 2, 'cleared dirty flag restores 30s focus throttle')

  // 2. Timer scheduled while visible, then tab becomes hidden before timer fires -> marks dirty and catches up on focus.
  now += 4_000
  byId = { ...byId, c3: { title: 'Child 3', running: true } }
  emitCatalog()
  assert.equal(timers.length, 1)
  hidden = true
  runTimers()
  assert.equal(botsCallCount, 2, 'timer firing while hidden skips network and sets dirty flag')
  now += 1_000
  hidden = false
  fire(winListeners, 'focus')
  await flush()
  assert.equal(botsCallCount, 3, 'focus catches up missed refresh after timer fired while hidden')

  // 3. High-frequency updatedAt streaming ticks & unrelated session changes must NOT trigger refreshBots.
  now += 5_000
  byId = {
    ...byId,
    c1: { ...byId.c1, updatedAt: 999 },
    u1: { title: 'Unrelated Renamed', running: true, updatedAt: 999 },
  }
  emitCatalog()
  assert.equal(timers.filter(t => !t.cleared).length, 0, 'unrelated session and updatedAt ticks schedule no refresh')
  assert.equal(botsCallCount, 3)

  // 4. Tracked bot session running transition (true -> false) triggers debounced refresh when visible.
  now += 5_000
  byId = { ...byId, c1: { ...byId.c1, running: false } }
  emitCatalog()
  assert.equal(timers.filter(t => !t.cleared).length, 1)
  runTimers()
  await flush()
  assert.equal(botsCallCount, 4, 'tracked bot session running transition refreshes bots snapshot')

  // 5. Tracked bot session title change while hidden marks dirty and catches up on return.
  now += 1_000
  hidden = true
  byId = { ...byId, c1: { ...byId.c1, title: 'Renamed Child 1' } }
  emitCatalog()
  now += 1_000
  hidden = false
  fire(docListeners, 'visibilitychange')
  await flush()
  assert.equal(botsCallCount, 5, 'tracked bot session title change while hidden refreshes immediately on return')
})

test('Plan A Plugin-Bot Hub contract: kode-hub main panel & sidebar entry, 1140px width, BotDirectoryCard & BotNameplate plugin display', () => {
  assert.match(source, /name: 'main', key: 'kode-hub'/, 'registers kode-hub main panel slot')
  assert.match(source, /name: 'sidebar\.panellist', id: 'kode-hub', order: 5\.7, label: \(\) => kodeT\('插件与技能'\)/, 'registers 插件与技能 sidebar entry beside 共享记忆')
  assert.match(source, /openHubPage = target =>/, 'exposes openHubPage navigation helper')
  assert.match(source, /\.kode-settings-main \.kode-settings-page\.kode-hub-page\{max-width:1140px\}/, 'kode-hub aligns with 1140px memory-page width')
  assert.match(source, /function BotPluginChips/, 'BotNameplate renders plugin chips')
  assert.match(source, /pluginCount > 0 \? `\$\{pluginCount\} 插件` : ''/, 'BotDirectoryCard displays partner plugin count')
})
