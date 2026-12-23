/** The partner badge's read path (partnerStatus().unreadCount) and its write
 *  path (markBotNotificationsRead) follow the same facts: explicit notification
 *  unread plus, on the local host, unseen watch runs from the board snapshot. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const [statusSource, profileRaw, source] = await Promise.all([
  readFile(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8'),
  readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8'),
  readAgentClientSource(),
])
const between = (from, to) => { const start = source.indexOf(from); assert.ok(start >= 0, from); return source.slice(start, source.indexOf(to, start)) }
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

/** Mini React: useEffect only runs when its dependency array changes. */
function useEffects() {
  const active = []
  let index = 0
  return {
    beginRender() { index = 0 },
    useEffect(callback, deps) {
      const slot = index++
      const previous = active[slot]
      const changed = !previous || !deps || !previous.deps || deps.length !== previous.deps.length || deps.some((value, i) => value !== previous.deps[i])
      active[slot] = { deps }
      if (changed) callback()
    },
  }
}

/** BotsNest with the roster, board snapshot and service calls under test. */
function nestScope({ board, bot }) {
  const calls = []
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' }, ...useEffects(),
    useState: value => [value, () => {}], useRef: () => ({ current: null }),
    useSyncExternalStore: (_, read) => read(), emptyAvatarSubscribe: () => () => {},
    avatarContext: {
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { main: { retainedBy: { mainView: 1 } } } }) } },
    },
    useAvatarLibrary: () => ({}), IconSettingsOutlineRegular: 'settings', openBotSettings: () => {},
    BotAvatar: 'avatar', botBannerStyle: () => null, pendingBadges: {}, PendingBadge: 'pending',
    localStorage: { getItem: () => null, setItem() {} },
    botsCall: async (body, host) => { calls.push({ ...body, host }); return { bots: [] } }, publishBots: () => {},
    watchesSnapshot: { data: board, error: '' },
  }
  vm.runInNewContext([
    statusSource,
    between('  const BOTS_COLLAPSED_KEY', '  function BotsSidebarSection('),
    between('  function useCurrentSessionId()', '  function BotModelPicker('),
    'Object.assign(globalThis, { markBotNotificationsRead, partnerStatus, BotsNest })',
  ].join('\n'), scope)
  return {
    scope, calls,
    render(watches, current = bot) { scope.beginRender(); return scope.BotsNest({ data: { bots: [current] }, watches, statuses: new Map(), openSession() {} }) },
    push(next) { scope.watchesSnapshot.data = next },
  }
}

const bot = { id: 'b1', name: 'Kit', main_session_id: 'main', sessions: [{ id: 'main' }], notification_unread: 0 }

test('an unseen watch-run count arrives alone and the active partner clears it', () => {
  const view = nestScope({ board: { unseen: {} }, bot })
  view.render({ unseen: {} })
  assert.deepEqual(view.calls, [], 'nothing unread means nothing to clear')

  // The board push raises the badge without touching notification_unread.
  view.push({ unseen: { b1: 51 } })
  view.render({ unseen: { b1: 51 } })
  assert.equal(view.scope.partnerStatus(bot, view.scope.watchesSnapshot.data).unreadCount, 51)
  assert.deepEqual(view.calls, [{ action: 'mark_notifications_read', id: 'b1', host: 'local' }], 'the unseen change triggers the mark-read effect')

  // The write side confirms through both pushes; neither a partial nor a final
  // push sends the same clear again.
  view.render({ unseen: { b1: 51 } })
  assert.equal(view.calls.length, 1)
  view.push({ unseen: {} })
  view.render({ unseen: {} })
  assert.equal(view.calls.length, 1)
  assert.equal(view.scope.partnerStatus(bot, view.scope.watchesSnapshot.data).unreadCount, 0)
})

test('a partial push from either side never sends the same clear twice', () => {
  const full = { ...bot, notification_unread: 2 }
  const board = { unseen: { b1: 3 } }

  // The roster push arrives first: notification_unread drops, unseen stays.
  const rosterFirst = nestScope({ board, bot: full })
  rosterFirst.render(board)
  assert.equal(rosterFirst.calls.length, 1)
  rosterFirst.render(board, bot)
  assert.equal(rosterFirst.calls.length, 1, 'the unreadCount epoch is unchanged')
  rosterFirst.push({ unseen: {} })
  rosterFirst.render({ unseen: {} }, bot)
  assert.equal(rosterFirst.calls.length, 1)

  // The board push arrives first: unseen drops, notification_unread stays.
  const boardFirst = nestScope({ board, bot: full })
  boardFirst.render(board)
  assert.equal(boardFirst.calls.length, 1)
  boardFirst.push({ unseen: {} })
  boardFirst.render({ unseen: {} }, full)
  assert.equal(boardFirst.calls.length, 1, 'a smaller count on the way down is the same epoch')
  boardFirst.render({ unseen: {} }, bot)
  assert.equal(boardFirst.calls.length, 1)
})

test('the effect depends on the unified unreadCount, not only notification_unread', () => {
  assert.match(profileRaw, /const currentUnread = currentBot \? partnerStatus\(currentBot, watches, statuses, catalogById\)\.unreadCount : 0/)
  assert.match(profileRaw, /\[currentBot\?\.id, currentUnread, host\]/)
  assert.match(statusSource, /unreadCount: Math\.max\(notificationUnread, unseenCount\)/)
  assert.match(between('  /** 3A: opening a partner', '  /** The bot\'s sessions waiting on you'), /const unread = partnerStatus\(bot, watches\)\.unreadCount/)
  assert.match(between('  /** 3A: opening a partner', '  /** The bot\'s sessions waiting on you'), /targetHost === 'local'/)
})

test('a new unread value after the clear is cleared once, and a remote host stays isolated', () => {
  const view = nestScope({ board: { unseen: { b1: 4 } }, bot })
  view.render({ unseen: { b1: 4 } })
  assert.equal(view.calls.length, 1)
  view.push({ unseen: {} })
  view.render({ unseen: {} })
  assert.equal(view.calls.length, 1)
  // A later notification is a different unread value and gets its own request.
  const notified = { ...bot, notification_unread: 2 }
  view.scope.markBotNotificationsRead(notified, 'local')
  assert.equal(view.calls.length, 2)
  // Remote rosters never read the local board snapshot.
  view.push({ unseen: { b1: 99 } })
  view.scope.markBotNotificationsRead(bot, 'ssh/peer')
  assert.equal(view.calls.length, 2)
})
