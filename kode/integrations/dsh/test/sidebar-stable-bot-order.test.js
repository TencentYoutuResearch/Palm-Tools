/** Partner sidebar positions stay stable: activity stamps never reorder cards,
 *  while an explicitly ordered/pinned roster (pin or drag persistence) does. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { botsView } from '../src/bots-api.js'

const source = await readAgentClientSource()
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start)) }
const nodes = tree => { const out = []; const visit = value => { if (!value || typeof value !== 'object') return; out.push(value); for (const child of value.children ?? []) visit(child) }; visit(tree); return out }

function sidebarScope(initialBots = []) {
  let currentBots = initialBots
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' },
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useRef: () => ({ current: null }), useEffect() {},
    useSyncExternalStore: (_, read) => read(),
    useBots: () => ({ data: { bots: currentBots }, error: '' }),
    useWatches: () => ({ data: { runs: [] } }),
    useAvatarLibrary: () => ({}), botBannerStyle: () => null,
    botsCall: async () => ({ bots: [] }), publishBots() {}, createPortal: child => child,
    emptyAvatarStatuses: new Map(), emptyAvatarSubscribe: () => () => {},
    avatarContext: { get: () => undefined, sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } } },
    BotAvatar: 'avatar', PendingBadge: 'pending', pendingBadges: {},
    IconSettingsOutlineRegular: 'settings', IconChevronDownOutlineRegular: 'chevron', IconPlusOutlineRegular: 'plus',
    companionIcon: () => 'heart', openBotStart() {}, openBotsPage() {}, openBotSettings() {},
    localStorage: { getItem: () => null, setItem() {} },
    setTimeout, clearTimeout,
  }
  vm.runInNewContext([
    statusSource,
    between('  const BOTS_COLLAPSED_KEY', '  function BotsSidebarSection('),
    between('  function BotsSidebarSection(', '  function botBannerStyle('),
    between('  function useCurrentSessionId()', '  function BotModelPicker('),
    'Object.assign(globalThis, { BotsNest, BotsSidebarSection, toggleBotsSidebarStyle })',
  ].join('\n'), scope)
  scope.setBots = next => { currentBots = next }
  return scope
}

/** The DOM order of partner cards, rail avatars and narrow-rail avatars. */
const renderedOrder = (scope, bots) => {
  scope.setBots(bots)
  const nest = scope.BotsNest({ data: { bots }, watches: { runs: [] }, statuses: new Map(), openSession() {} })
  const cards = nodes(nest).filter(node => node.props?.className === 'kode-bot-line')
  const rail = (() => {
    scope.toggleBotsSidebarStyle()
    try { return scope.BotsNest({ data: { bots }, watches: { runs: [] }, statuses: new Map(), openSession() {} }) }
    finally { scope.toggleBotsSidebarStyle() }
  })()
  const railItems = nodes(rail).filter(node => node.props?.className?.includes?.('kode-bot-rail-item'))
  const compact = scope.BotsSidebarSection({ wide: false, openSession() {} })
  const compactAvatars = nodes(compact).filter(node => node.props?.className?.includes?.('kode-bots-rail-avatar-btn'))
  return {
    cards: cards.map(node => findBotName(node)),
    rail: railItems.map(node => nodes(node).find(child => child.props?.['aria-label'])?.props?.['aria-label']),
    compact: compactAvatars.map(node => node.props?.['aria-label']),
  }
}
const findBotName = node => nodes(node).find(child => child.props?.className === 'kode-bot-name')?.children?.join('')

const roster = (stamps) => [
  { id: 'b1', name: 'Alpha', main_session_id: 'm1', last_active_at: stamps[0], updated_at: stamps[0], created_at: 100 },
  { id: 'b2', name: 'Beta', main_session_id: 'm2', last_active_at: stamps[1], updated_at: stamps[1], created_at: 200 },
  { id: 'b3', name: 'Gamma', main_session_id: 'm3', last_active_at: stamps[2], updated_at: stamps[2], created_at: 300 },
]

test('client sidebar renders partners in roster order and never moves them when activity stamps change', () => {
  const scope = sidebarScope([])
  const before = renderedOrder(scope, roster([10, 90, 50]))
  assert.deepEqual(before.cards, ['Alpha', 'Beta', 'Gamma'])
  assert.deepEqual(before.rail, ['Alpha', 'Beta', 'Gamma'])
  assert.deepEqual(before.compact, ['Alpha', 'Beta', 'Gamma'])
  // Inverted activity: the freshest partner is now last in the roster.
  const after = renderedOrder(scope, roster([9000, 100, 20]))
  assert.deepEqual(after, before, 'no card, rail or compact avatar follows the activity stamps')
})

test('client sidebar keeps an explicit drag/pin order from the host across refreshes', () => {
  const scope = sidebarScope([])
  const ordered = roster([10, 90, 50]).map((bot, index) => ({ ...bot, order: [2, 0, 1][index] }))
  const first = renderedOrder(scope, ordered)
  assert.deepEqual(first.cards, ['Alpha', 'Beta', 'Gamma'], 'the client never re-sorts the host order')
  // A drag persist rearranges the roster array; the client renders that exact
  // order and keeps it when time fields change again.
  const dragged = [ordered[1], ordered[2], ordered[0]].map(bot => ({ ...bot, last_active_at: 9999, updated_at: 9999 }))
  const afterDrag = renderedOrder(scope, dragged)
  assert.deepEqual(afterDrag.cards, ['Beta', 'Gamma', 'Alpha'], 'drag order survives a refresh')
  assert.deepEqual(afterDrag.rail, ['Beta', 'Gamma', 'Alpha'])
  assert.deepEqual(renderedOrder(scope, dragged.map((bot, index) => ({ ...bot, last_active_at: index, updated_at: index }))), afterDrag)
})

test('host view keeps the same partner order when only activity changes', () => {
  const runtime = { profiles: { list: () => [] } }
  const details = sessions => ({ runtime, sessions, archived: new Set(), workspaces: [] })
  const bots = [
    { id: 'a', main_session: { runtime: 'dsh', session_id: 's-a' }, created_at: 1 },
    { id: 'b', main_session: { runtime: 'dsh', session_id: 's-b' }, created_at: 2 },
    { id: 'c', main_session: { runtime: 'dsh', session_id: 's-c' }, created_at: 3 },
  ]
  const first = botsView({ bots }, details([{ sessionId: 's-a', updatedAt: 10 }, { sessionId: 's-b', updatedAt: 30 }, { sessionId: 's-c', updatedAt: 20 }]))
  const later = botsView({ bots }, details([{ sessionId: 's-a', updatedAt: 9000 }, { sessionId: 's-b', updatedAt: 20 }, { sessionId: 's-c', updatedAt: 10 }]))
  assert.deepEqual(later.bots.map(bot => bot.id), first.bots.map(bot => bot.id))
  assert.deepEqual(later.bots.map(bot => bot.id), ['a', 'b', 'c'])
  assert.notDeepEqual(later.bots.map(bot => bot.last_active_at), first.bots.map(bot => bot.last_active_at), 'time labels still follow activity')
})

test('the source has no activity-based sort in either sidebar layout', () => {
  const sidebar = between('  function BotsSidebarSection(', '  const BOT_VIEW_FIELDS')
  assert.doesNotMatch(sidebar, /byActivity|sort\(\(a, b\) => botLastActiveAt|last_active_at \?\? 0\) - /)
  assert.match(sidebar, /const ordered = bots/)
  assert.match(sidebar, /const body = style === 'rail'/)
})
