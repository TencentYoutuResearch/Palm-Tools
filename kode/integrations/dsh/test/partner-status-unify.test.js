/** The sidebar, directory cards and global board all read partnerStatus() from bot-status.js. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const sourceDir = new URL('../src/agent-client/', import.meta.url)
const [statusSource, profileRaw, pageRaw, boardRaw, source] = await Promise.all([
  readFile(new URL('bot-status.js', sourceDir), 'utf8'),
  readFile(new URL('bot-profile.js', sourceDir), 'utf8'),
  readFile(new URL('bots-page.js', sourceDir), 'utf8'),
  readFile(new URL('bot-board.js', sourceDir), 'utf8'),
  readAgentClientSource(),
])
const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start)) }
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const nodes = tree => { const out = []; const visit = value => { if (!value || typeof value !== 'object') return; out.push(value); for (const child of value.children ?? []) visit(child) }; visit(tree); return out }
const text = tree => !tree || typeof tree !== 'object' ? (typeof tree === 'string' || typeof tree === 'number' ? String(tree) : '') : tree.children.map(text).join('')
const statusScope = () => { const scope = {}; vm.runInNewContext(statusSource, scope); return scope }

/** One bot whose attention sources overlap: the same session is a needs_user
 *  task, a needs_user run and a live pending session; another inbox item has
 *  no session id. Also exercises covered/uncovered runs and every task status. */
function fixture() {
  const bot = {
    id: 'b1', name: 'Kit', main_session_id: 's-attention',
    sessions: [{ id: 's-attention' }, { id: 's-extra' }],
    home: '/partners/kit', notification_unread: 2, last_active_at: 42,
  }
  const watchData = {
    unseen: { b1: 3 },
    watches: [],
    tasks: [
      { id: 't-approval', bot: 'b1', kind: 'task', status: 'needs_user', updated: 10, session_uuid: 's-attention' },
      { id: 't-draft', bot: 'b1', kind: 'outbound', status: 'needs_user', updated: 9 },
      { id: 't-work', bot: 'b1', kind: 'task', status: 'in_progress', updated: 8, session_uuid: 's-work' },
      { id: 't-wait', bot: 'b1', kind: 'task', status: 'waiting', updated: 7 },
      { id: 't-plan', bot: 'b1', kind: 'plan', status: 'planned', updated: 6 },
      { id: 't-done', bot: 'b1', kind: 'task', status: 'done', updated: 5 },
      { id: 't-cancel', bot: 'b1', kind: 'task', status: 'cancelled', updated: 4 },
      { id: 't-other', bot: 'b2', kind: 'task', status: 'needs_user', updated: 11 },
    ],
    runs: [
      { id: 'r-needs', bot: 'b1', status: 'needs_user', started: 12, session_uuid: 's-attention' },
      { id: 'r-covered', bot: 'b1', status: 'running', started: 11, session_uuid: 's-work' },
      { id: 'r-live', bot: 'b1', status: 'starting', started: 10, session_uuid: 's-live' },
      { id: 'r-done', bot: 'b1', status: 'done', finished_at: 9, session_uuid: 's-finished' },
      { id: 'r-other', bot: 'b2', status: 'needs_user', started: 13 },
    ],
  }
  const statuses = new Map([
    ['s-attention', { pendingInteraction: { kind: 'question' } }],
    ['s-extra', { pendingInteraction: { kind: 'approval' } }],
    ['s-home', { pendingInteraction: { kind: 'plan-review' } }],
  ])
  const catalogById = { 's-home': { cwd: '/partners/kit/sub' } }
  return { bot, watchData, statuses, catalogById }
}

const EXPECTED = {
  attentionCount: 4,
  pendingCount: 3,
  pendingKind: 'question',
  notificationUnread: 2,
  unseenCount: 3,
  unreadCount: 3,
  inProgressCount: 2,
  waitingCount: 2,
  doneCount: 2,
  lastActiveAt: 42,
  busy: true,
}

test('partnerStatus is self-contained and dedupes task, run and pending-session attention by session id', () => {
  const scope = statusScope()
  const { bot, watchData, statuses, catalogById } = fixture()
  const status = scope.partnerStatus(bot, watchData, statuses, catalogById)
  for (const [key, value] of Object.entries(EXPECTED)) assert.equal(status[key], value, key)
  assert.deepEqual(Array.from(status.pendingSessions, row => row.id), ['s-attention', 's-extra', 's-home'])
  assert.equal(scope.inboxItems(watchData).filter(item => item.bot === 'b1').length, 3)

  // Adding the same session again as a task, a run and a live pending prompt
  // cannot raise the count; only a genuinely new id does.
  const extra = fixture()
  extra.watchData.tasks.push({ id: 't-duplicate', bot: 'b1', kind: 'task', status: 'needs_user', updated: 14, session_uuid: 's-attention' })
  extra.watchData.runs.push({ id: 'r-duplicate', bot: 'b1', status: 'needs_user', started: 15, session_uuid: 's-attention' })
  extra.statuses.set('s-attention', { pendingInteraction: { kind: 'approval' } })
  assert.equal(scope.partnerStatus(extra.bot, extra.watchData, extra.statuses, extra.catalogById).attentionCount, EXPECTED.attentionCount)
  extra.watchData.tasks.push({ id: 't-new', bot: 'b1', kind: 'task', status: 'needs_user', updated: 16, session_uuid: 's-new' })
  assert.equal(scope.partnerStatus(extra.bot, extra.watchData, extra.statuses, extra.catalogById).attentionCount, EXPECTED.attentionCount + 1)

  // A run represented by a task's session never double-counts as in-progress.
  assert.equal(scope.partnerStatus(extra.bot, extra.watchData, extra.statuses, extra.catalogById).inProgressCount, EXPECTED.inProgressCount)
  assert.deepEqual(scope.partnerStatus(bot, null, null, null).attentionCount, 0, 'missing status sources stay quiet')
})

/** Thin board adapter: the only computation left is the shared entry point. */
function boardScope() {
  const scope = { ...statusScope() }
  vm.runInNewContext(`${statusSource}\n${between('  function partnerBoardSummaries(', '  function columnPartnerAvatars(')}`, scope)
  return scope
}

/** Directory card: status pills come from the same numbers as the board. */
function cardScope() {
  const scope = {
    h, kodeT,
    BotAvatar: 'avatar', Button: 'button', SettingsTag: 'tag', IconSettingsOutlineRegular: 'gear',
    ceilingLabel: () => '默认', botEffectivePlugins: () => ({ exclusive: [], global: [], all: [] }),
  }
  vm.runInNewContext(`${statusSource}\n${between('  /** Directory card for one partner', '  function BotTemplates(')}`, scope)
  return scope
}

/** Narrow sidebar rail plus the collapsed header badge. */
function sidebarScope({ bots, watches, statuses, catalogById, collapsed = true }) {
  const scope = {
    h, kodeT,
    BotsNest: 'roster', BotAvatar: 'avatar', companionIcon: () => 'heart',
    PendingBadge: 'pending', pendingBadges: { question: { title: '等待你回答问题' }, approval: {}, 'plan-review': {} },
    IconChevronDownOutlineRegular: 'chevron', IconPlusOutlineRegular: 'plus',
    navigationStrokeWidth: 1.5, sidebarIconSize: 18,
    localStorage: { getItem: () => collapsed ? '1' : null, setItem() {} },
    useSyncExternalStore: (_, read) => read(),
    useBots: () => ({ data: { bots }, error: '' }),
    useCurrentSessionId: () => undefined,
    emptyAvatarStatuses: new Map(),
    avatarContext: {
      get: name => name === 'uiSession' ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } } : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: catalogById }) } },
    },
    watchesStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: watches, error: '' }) },
    botsCall: async () => ({ bots: [] }), publishBots() {},
    openBotStart() {}, openBotsPage() {},
  }
  vm.runInNewContext(`${statusSource}\n${between('  const BOTS_COLLAPSED_KEY', '  function BotsSidebarSection(')}\n${between('  function BotsSidebarSection(', '  const BOT_VIEW_FIELDS')}`, scope)
  return scope
}

/** Hover profile popover: the notice line reads attention and watch-feed counts. */
function popoverScope() {
  const scope = {
    h, kodeT,
    React: { useRef: () => ({ current: null }) }, useEffect() {},
    document: { addEventListener() {}, removeEventListener() {} },
    useWatches: () => ({ data: fixture().watchData }),
    BotNameplate: 'nameplate', Button: 'button', IconSettingsOutlineRegular: 'gear',
    useAvatarLibrary: () => ({ avatars: [] }),
    botEffectivePlugins: () => ({ all: [] }),
    BotPluginChips: 'plugins', BotSkillChips: 'skills', BotConnectorChips: 'connectors',
  }
  vm.runInNewContext(`${statusSource}\n${between('  function BotProfilePopover(', '  // Orca-style quick scratch creator')}`, scope)
  return scope
}

test('all three views consume the same entry point with identical counts and dedupe rules', () => {
  const { bot, watchData, statuses, catalogById } = fixture()
  const status = statusScope().partnerStatus(bot, watchData, statuses, catalogById)

  // 1. Global board / avatar strip.
  const board = boardScope()
  const [summary] = board.partnerBoardSummaries([bot], watchData, statuses, catalogById)
  for (const [key, value] of Object.entries(EXPECTED)) assert.equal(summary[key], value, `board ${key}`)
  assert.equal(summary.bot, bot)
  assert.match(boardRaw, /partnerBoardSummaries[\s\S]*partnerStatus\(/)

  // 2. Directory card.
  const card = cardScope()
  const cardNodes = nodes(card.BotDirectoryCard({ bot, agents: [], watchData, statuses, catalogById }))
  const pill = name => text(cardNodes.find(node => node.props?.className?.includes?.(name)))
  assert.match(pill('kode-bot-count-pill is-warning'), /4 待处理/)
  assert.match(pill('kode-bot-count-pill is-unread'), /3 未读/)
  assert.match(pageRaw, /function BotDirectoryCard[\s\S]*partnerStatus\(bot, watchData, statuses, catalogById\)/)

  // 3. Sidebar rail: the pending dot wins, and the collapsed header aggregate is the unified unread count.
  const sidebar = sidebarScope({ bots: [bot], watches: watchData, statuses, catalogById })
  const rail = nodes(sidebar.BotsSidebarSection({ wide: false, openSession() {} }))
  const dot = rail.find(node => node.props?.className === 'kode-bots-rail-pending-dot')
  assert.equal(dot?.props['data-kind'], status.pendingKind)
  const wide = nodes(sidebar.BotsSidebarSection({ wide: true, openSession() {} }))
  assert.equal(text(wide.find(node => node.props?.className === 'kode-bot-badge')), String(status.unreadCount))
  assert.match(profileRaw.slice(profileRaw.indexOf('  function BotsSidebarSection(')), /partnerStatus\(/)

  // The hover popover follows the same attention count as the directory pill.
  const popover = popoverScope()
  const notice = nodes(popover.BotProfilePopover({
    bot, data: { bots: [bot] }, statuses, catalogById, onClose() {}, onWatches() {},
  })).find(node => node.props?.className === 'kode-bot-popover-notice')
  assert.equal(text(notice), `${status.attentionCount} 件事等你处理 · ${status.unseenCount} 条新的关注动态`)
})

test('dedupe changes propagate identically to the board, card and sidebar', () => {
  const { bot, watchData, statuses, catalogById } = fixture()
  statuses.delete('s-extra')
  const status = statusScope().partnerStatus(bot, watchData, statuses, catalogById)
  assert.equal(status.attentionCount, EXPECTED.attentionCount - 1)
  assert.deepEqual(Array.from(status.pendingSessions, row => row.id), ['s-attention', 's-home'])

  const [summary] = boardScope().partnerBoardSummaries([bot], watchData, statuses, catalogById)
  assert.equal(summary.attentionCount, status.attentionCount)
  const cardNodes = nodes(cardScope().BotDirectoryCard({ bot, agents: [], watchData, statuses, catalogById }))
  assert.match(text(cardNodes.find(node => node.props?.className?.includes?.('kode-bot-count-pill is-warning'))), /3 待处理/)

  // With no pending sessions, the rail falls back to the unified unread badge.
  const noPending = sidebarScope({ bots: [bot], watches: watchData, statuses: new Map(), catalogById })
  const rail = nodes(noPending.BotsSidebarSection({ wide: false, openSession() {} }))
  assert.equal(rail.some(node => node.props?.className === 'kode-bots-rail-pending-dot'), false)
  assert.equal(text(rail.find(node => node.props?.className === 'kode-bot-badge')), String(status.unreadCount))
})

test('the three callers keep no private badge/dedupe computation', () => {
  assert.match(statusSource, /function partnerStatus\(bot, watchData, statuses, catalogById\)/)
  for (const [name, raw] of [['bot-board.js', boardRaw], ['bots-page.js', pageRaw]]) {
    assert.doesNotMatch(raw, /botNotificationUnread\(|botPendingSessions\(|inboxItems\(|session_uuid \|\|/, `${name} must not combine status facts itself`)
    assert.match(raw, /partnerStatus\(/, `${name} consumes the single entry point`)
  }
  assert.doesNotMatch(profileRaw, /item\.task\?\.session_uuid \|\|/, 'dedupe keys live only in bot-status.js')
  assert.match(between('  function BotsSidebarSection(', '  const BOT_VIEW_FIELDS'), /partnerStatus\(bot, watches, statuses, catalogById\)/)
})
