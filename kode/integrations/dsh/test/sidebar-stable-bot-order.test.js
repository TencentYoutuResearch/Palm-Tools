/** Dynamic partner sidebar sorting, hover/focus order freeze, and Pin button contract. */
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
const findBotName = node => nodes(node).find(child => child.props?.className === 'kode-bot-name')?.children?.join('')

function createHookRuntime() {
  const buckets = new Map()
  let active = 'default'
  const ensure = key => {
    let slot = buckets.get(key)
    if (!slot) { slot = { states: [], refs: [], s: 0, r: 0 }; buckets.set(key, slot) }
    return slot
  }
  return {
    begin(key = 'default') {
      active = key
      const slot = ensure(key)
      slot.s = 0
      slot.r = 0
    },
    useState(initial) {
      const slot = ensure(active)
      const i = slot.s++
      if (!(i in slot.states)) slot.states[i] = typeof initial === 'function' ? initial() : initial
      return [slot.states[i], next => { slot.states[i] = typeof next === 'function' ? next(slot.states[i]) : next }]
    },
    useRef(initial) {
      const slot = ensure(active)
      const i = slot.r++
      if (!(i in slot.refs)) slot.refs[i] = { current: initial }
      return slot.refs[i]
    },
  }
}

function sidebarScope({ initialBots = [], catalogById = {}, statuses = new Map(), watches = { runs: [], tasks: [] }, dirSessions = [], onBotsCall } = {}) {
  let currentBots = initialBots
  let currentCatalog = catalogById
  let currentStatuses = statuses
  let currentWatches = watches
  let currentDirSessions = dirSessions
  const hooks = createHookRuntime()
  const calls = []
  const opened = []
  const scope = {
    kodeT, h, React: { Fragment: 'fragment' },
    useState: initial => hooks.useState(initial),
    useRef: initial => hooks.useRef(initial),
    useEffect() {},
    useCallback: fn => fn,
    useSyncExternalStore: (_, read) => read(),
    useBots: () => ({ data: { bots: currentBots }, error: '' }),
    watchesStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: currentWatches, error: '' }) },
    workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: currentDirSessions }] }) },
    useAvatarLibrary: () => ({}), botBannerStyle: () => null,
    botsCall: async (body, host) => {
      calls.push({ body, host })
      if (onBotsCall) return onBotsCall(body, host)
      if (body?.action === 'set_pinned') {
        const nextBots = currentBots.map(bot => bot.id === body.id
          ? { ...bot, pinned: body.pinned, pinned_at: body.pinned ? 999_999 : null }
          : bot)
        return { bots: nextBots }
      }
      return { bots: currentBots }
    },
    publishBots(next) {
      if (next?.data?.bots) currentBots = next.data.bots
    },
    refreshBots: async () => ({ bots: currentBots }),
    createPortal: child => child,
    emptyAvatarStatuses: new Map(), emptyAvatarSubscribe: () => () => {},
    avatarContext: {
      get: name => name === 'uiSession'
        ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => currentStatuses } }
        : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: currentCatalog }) } },
    },
    BotAvatar: 'avatar', PendingBadge: 'pending', pendingBadges: { approval: { title: '待审批' } },
    SettingsTitle: 'settings-title', IconFolderCloseRegular: 'folder',
    IconSettingsOutlineRegular: 'settings', IconChevronDownOutlineRegular: 'chevron', IconPlusOutlineRegular: 'plus',
    IconWarningOutlineRegular: 'warning',
    companionIcon: () => 'heart', openBotStart() {}, openBotsPage() {}, openBotSettings() {},
    localStorage: (() => {
      const map = new Map()
      return { getItem: key => map.get(key) ?? null, setItem: (key, val) => map.set(key, String(val)), _map: map }
    })(),
    setTimeout, clearTimeout,
  }
  vm.runInNewContext([
    statusSource,
    between('  const BOTS_COLLAPSED_KEY', '  function BotsSidebarSection('),
    between('  function BotsSidebarSection(', '  function botBannerStyle('),
    between('  function useCurrentSessionId()', '  function BotModelPicker('),
    between('  function SidebarLayoutSettingsBody()', '  const settingsSections ='),
    'Object.assign(globalThis, { liveBotLastActiveAt, sortSidebarBots, partnerStatus, botVisualState, BotsNest, BotsSidebarSection, toggleBotsSidebarStyle, setBotsAutoSort, useBotsAutoSort, botsAutoSortStore, SidebarLayoutSettingsBody })',
  ].join('\n'), scope)
  const openKnownBotSession = id => {
    assert.ok(currentBots.some(bot => bot.main_session_id === id), `expected known bot main session, got ${id}`)
    opened.push(id)
  }
  return {
    scope,
    hooks,
    calls,
    opened,
    getBots: () => currentBots,
    setBots: next => { currentBots = next },
    setCatalog: next => { currentCatalog = next },
    setStatuses: next => { currentStatuses = next },
    setWatches: next => { currentWatches = next },
    setDirSessions: next => { currentDirSessions = next },
    renderCards(host = 'local') {
      hooks.begin(`cards:${host}`)
      return scope.BotsNest({
        collapsed: false,
        data: { bots: currentBots },
        watches: currentWatches,
        statuses: currentStatuses,
        catalogById: currentCatalog,
        dirSessions: currentDirSessions,
        openSession: openKnownBotSession,
        host,
        isLocalHost: host === 'local',
      })
    },
    renderRail(host = 'local') {
      scope.toggleBotsSidebarStyle()
      try {
        hooks.begin(`rail:${host}`)
        return scope.BotsNest({
          collapsed: false,
          data: { bots: currentBots },
          watches: currentWatches,
          statuses: currentStatuses,
          catalogById: currentCatalog,
          dirSessions: currentDirSessions,
          openSession: openKnownBotSession,
          host,
          isLocalHost: host === 'local',
        })
      } finally {
        scope.toggleBotsSidebarStyle()
      }
    },
    renderCompact(host = 'local') {
      hooks.begin(`compact:${host}`)
      return scope.BotsSidebarSection({ wide: false, host, openSession: openKnownBotSession })
    },
  }
}

function renderedOrders(env) {
  const cards = nodes(env.renderCards()).filter(node => node.props?.className === 'kode-bot-line')
  const railItems = nodes(env.renderRail()).filter(node => node.props?.className?.includes?.('kode-bot-rail-item'))
  const compactAvatars = nodes(env.renderCompact()).filter(node => node.props?.className?.includes?.('kode-bots-rail-avatar-btn'))
  return {
    cards: cards.map(node => findBotName(node)),
    rail: railItems.map(node => nodes(node).find(child => child.props?.['aria-label'])?.props?.['aria-label']),
    compact: compactAvatars.map(node => node.props?.['aria-label']),
  }
}

test('sortSidebarBots enforces strict priority buckets: pinned > done/unread > awaiting > running/delegating > idle', () => {
  const env = sidebarScope()
  const { sortSidebarBots } = env.scope
  const bots = [
    { id: 'idle-new', name: 'IdleNew', last_active_at: 9000 },
    { id: 'running-1', name: 'Running', last_active_at: 8000 },
    { id: 'delegating-1', name: 'Delegating', last_active_at: 8500 },
    { id: 'awaiting-1', name: 'Awaiting', last_active_at: 7000 },
    { id: 'attention-1', name: 'Attention', last_active_at: 7500 },
    { id: 'done-1', name: 'Done', last_active_at: 6000 },
    { id: 'unread-1', name: 'Unread', last_active_at: 6500 },
    { id: 'pin-old-idle', name: 'PinOldIdle', pinned: true, pinned_at: 100, last_active_at: 9500 },
    { id: 'pin-same-idle', name: 'PinSameIdle', pinned: true, pinned_at: 500, last_active_at: 9999 },
    { id: 'pin-same-done', name: 'PinSameDone', pinned: true, pinned_at: 500, last_active_at: 10 },
    { id: 'pin-newest', name: 'PinNewest', pinned: true, pinned_at: 800, last_active_at: 5 },
  ]
  const meta = {
    'idle-new': { state: 'idle', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'running-1': { state: 'running', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'delegating-1': { state: 'delegating', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: true } },
    'awaiting-1': { state: 'awaiting', status: { unreadCount: 0, pendingCount: 1, attentionCount: 1, busy: false } },
    'attention-1': { state: 'idle', status: { unreadCount: 0, pendingCount: 0, attentionCount: 1, busy: false } },
    'done-1': { state: 'done', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'unread-1': { state: 'running', status: { unreadCount: 2, pendingCount: 0, attentionCount: 0, busy: true } },
    'pin-old-idle': { state: 'idle', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'pin-same-idle': { state: 'idle', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'pin-same-done': { state: 'done', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
    'pin-newest': { state: 'idle', status: { unreadCount: 0, pendingCount: 0, attentionCount: 0, busy: false } },
  }
  const ordered = sortSidebarBots(bots, bot => meta[bot.id])
  assert.deepEqual(ordered.map(bot => bot.id), [
    // Bucket 0 (pinned): pinned_at desc, then status bucket 1-4, then live updatedAt desc
    'pin-newest',
    'pin-same-done',
    'pin-same-idle',
    'pin-old-idle',
    // Bucket 1 (done/unread): live updatedAt desc
    'unread-1',
    'done-1',
    // Bucket 2 (awaiting/pending/attention): live updatedAt desc
    'attention-1',
    'awaiting-1',
    // Bucket 3 (running/delegating/busy): live updatedAt desc
    'delegating-1',
    'running-1',
    // Bucket 4 (idle)
    'idle-new',
  ])
})

test('liveBotLastActiveAt combines roster stamps, catalogById and dirSessions updatedAt; equal stamps keep stable rosterIndex', () => {
  const env = sidebarScope()
  const { liveBotLastActiveAt, sortSidebarBots } = env.scope
  const bots = [
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', home: '/bots/alpha', last_active_at: 100 },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', home: '/bots/beta', last_active_at: 200 },
    { id: 'b3', name: 'Gamma', main_session_id: 'm3', home: '/bots/gamma', last_active_at: 200 },
  ]
  const catalogById = {
    'm1': { id: 'm1', updatedAt: 150 },
    'new-alpha-chat': { id: 'new-alpha-chat', cwd: '/bots/alpha/task', updatedAt: 900 },
  }
  const dirSessions = [
    { id: 'm3', updatedAt: 500 },
  ]
  assert.equal(liveBotLastActiveAt(bots[0], catalogById, dirSessions), 900, 'new session under bot.home lifts Alpha immediately')
  assert.equal(liveBotLastActiveAt(bots[1], catalogById, dirSessions), 200)
  assert.equal(liveBotLastActiveAt(bots[2], catalogById, dirSessions), 500, 'dirSessions updatedAt lifts Gamma')

  const ordered = sortSidebarBots(bots, () => ({ state: 'idle', status: {} }), { catalogById, dirSessions })
  assert.deepEqual(ordered.map(bot => bot.id), ['b1', 'b3', 'b2'])

  // Equal live timestamps preserve backend rosterIndex without jitter.
  const tied = [
    { id: 'first', last_active_at: 300 },
    { id: 'second', last_active_at: 300 },
    { id: 'third', last_active_at: 300 },
  ]
  assert.deepEqual(
    sortSidebarBots(tied, () => ({ state: 'idle', status: {} })).map(bot => bot.id),
    ['first', 'second', 'third'],
  )
})

test('all three sidebar layouts (wide cards, wide rail grid, narrow compact rail) share identical dynamic order', () => {
  const bots = [
    { id: 'b-idle', name: 'IdleBot', main_session_id: 'm-idle', last_active_at: 9000 },
    { id: 'b-run', name: 'RunBot', main_session_id: 'm-run', last_active_at: 5000 },
    { id: 'b-await', name: 'AwaitBot', main_session_id: 'm-await', last_active_at: 4000 },
    { id: 'b-done', name: 'DoneBot', main_session_id: 'm-done', last_active_at: 3000, notification_unread: 1 },
    { id: 'b-pin', name: 'PinBot', main_session_id: 'm-pin', last_active_at: 100, pinned: true, pinned_at: 1000 },
  ]
  const statuses = new Map([
    ['m-run', { running: true }],
    ['m-await', { pendingInteraction: { kind: 'approval' } }],
  ])
  const env = sidebarScope({ initialBots: bots, statuses })
  const orders = renderedOrders(env)
  const expected = ['PinBot', 'DoneBot', 'AwaitBot', 'RunBot', 'IdleBot']
  assert.deepEqual(orders.cards, expected)
  assert.deepEqual(orders.rail, expected)
  assert.deepEqual(orders.compact, expected)

  // Live catalog updatedAt makes IdleBot float above a quieter idle bot across all three layouts.
  env.setBots([
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', last_active_at: 500 },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', last_active_at: 100 },
  ])
  env.setStatuses(new Map())
  env.setCatalog({ m2: { id: 'm2', updatedAt: 8000 } })
  const liveOrders = renderedOrders(env)
  assert.deepEqual(liveOrders.cards, ['Beta', 'Alpha'])
  assert.deepEqual(liveOrders.rail, ['Beta', 'Alpha'])
  assert.deepEqual(liveOrders.compact, ['Beta', 'Alpha'])
})

test('hover and focus-within freeze order against background updates, flush on exit, and allow immediate reorder on explicit Pin click', async () => {
  const bots = [
    { id: 'b1', name: 'Alpha', main_session_id: 'm1', last_active_at: 300 },
    { id: 'b2', name: 'Beta', main_session_id: 'm2', last_active_at: 200 },
    { id: 'b3', name: 'Gamma', main_session_id: 'm3', last_active_at: 100 },
  ]
  const env = sidebarScope({ initialBots: bots })
  const namesOf = tree => nodes(tree).filter(n => n.props?.className === 'kode-bot-line').map(findBotName)

  // Initial order: Alpha, Beta, Gamma
  let tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Alpha', 'Beta', 'Gamma'])

  // 1. Pointer enters list -> background activity update must NOT jump items under cursor
  tree.props.onMouseEnter()
  env.setCatalog({ m3: { id: 'm3', updatedAt: 9000 } })
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Alpha', 'Beta', 'Gamma'], 'hover freezes order during background updatedAt burst')

  // 2. Pointer leaves list -> flushes immediately to new live order (Gamma rises to top)
  tree.props.onMouseLeave()
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Gamma', 'Alpha', 'Beta'], 'leaving container flushes deferred sort')

  // 3. focus-within freezes order across internal focus moves and flushes when focus leaves container
  tree.props.onFocus()
  env.setCatalog({ m3: { id: 'm3', updatedAt: 9000 }, m2: { id: 'm2', updatedAt: 12000 } })
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Gamma', 'Alpha', 'Beta'], 'focus-within freezes order')
  // Moving focus to another child inside the same list keeps freeze active
  const childTarget = {}
  tree.props.onBlur({ relatedTarget: childTarget, currentTarget: { contains: el => el === childTarget } })
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Gamma', 'Alpha', 'Beta'], 'internal focus move stays frozen')
  // Leaving the container releases focus freeze
  tree.props.onBlur({ relatedTarget: {}, currentTarget: { contains: () => false } })
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Beta', 'Gamma', 'Alpha'], 'blurring out of container flushes latest order')

  // 4. While hovered, clicking Pin on Alpha MUST bypass hover freeze and immediately move Alpha to top!
  tree.props.onMouseEnter()
  const alphaLine = nodes(tree).find(n => n.props?.className === 'kode-bot-line' && findBotName(n) === 'Alpha')
  const alphaPinBtn = nodes(alphaLine).find(n => n.props?.className?.includes?.('kode-bot-pin'))
  assert.ok(alphaPinBtn, 'Alpha card renders top-right pin button')
  let stopped = false, prevented = false
  alphaPinBtn.props.onClick({ stopPropagation: () => { stopped = true }, preventDefault: () => { prevented = true } })
  assert.equal(stopped, true)
  assert.equal(prevented, true)
  assert.equal(env.opened.length, 0, 'clicking pin never opens conversation')
  // Optimistic update reorders immediately even while still hovered
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Alpha', 'Beta', 'Gamma'], 'explicit Pin click bypasses hover freeze immediately')
  // After server confirms, pinned order remains at top
  await new Promise(resolve => setImmediate(resolve))
  tree = env.renderCards()
  assert.deepEqual(namesOf(tree), ['Alpha', 'Beta', 'Gamma'])
  assert.deepEqual(JSON.parse(JSON.stringify(env.calls)), [{ body: { action: 'set_pinned', id: 'b1', pinned: true }, host: 'local' }])
})

test('personalization auto-sort switch defaults to true, switches all three layouts between static pin+roster order and dynamic status order immediately, and keeps Pin button working in both modes', async () => {
  const bots = [
    { id: 'b-idle', name: 'IdleBot', main_session_id: 'm-idle', last_active_at: 100 },
    { id: 'b-pin-old', name: 'PinOld', main_session_id: 'm-po', last_active_at: 10, pinned: true, pinned_at: 100 },
    { id: 'b-run', name: 'RunBot', main_session_id: 'm-run', last_active_at: 5000 },
    { id: 'b-await', name: 'AwaitBot', main_session_id: 'm-await', last_active_at: 4000 },
    { id: 'b-done', name: 'DoneBot', main_session_id: 'm-done', last_active_at: 3000, notification_unread: 1 },
    { id: 'b-pin-new', name: 'PinNew', main_session_id: 'm-pn', last_active_at: 5, pinned: true, pinned_at: 900 },
  ]
  const statuses = new Map([
    ['m-run', { running: true }],
    ['m-await', { pendingInteraction: { kind: 'approval' } }],
  ])
  const env = sidebarScope({ initialBots: bots, statuses })
  let notifications = 0
  const unsub = env.scope.botsAutoSortStore.subscribe(() => { notifications += 1 })

  const getAutoSortSwitch = () => {
    const tree = env.scope.SidebarLayoutSettingsBody()
    const rows = nodes(tree).filter(n => n.type === 'label' && n.props?.className === 'kode-integration-row')
    const targetRow = rows.find(row => JSON.stringify(row).includes('伙伴按状态自动排序'))
    assert.ok(targetRow, 'SidebarLayoutSettingsBody renders 伙伴按状态自动排序 row')
    assert.match(JSON.stringify(targetRow), /开启后，未置顶伙伴按已完成\/未读、审批中、运行中与最新活动自动上浮；关闭后保持固定顺序。/)
    return nodes(targetRow).find(n => n.type === 'input' && n.props?.role === 'switch')
  }

  // 1. Default ON (true): pinned > done/unread > awaiting > running > idle across all three layouts
  const initialSwitch = getAutoSortSwitch()
  assert.equal(initialSwitch.props.checked, true, 'auto-sort defaults to enabled')
  const dynamicExpected = ['PinNew', 'PinOld', 'DoneBot', 'AwaitBot', 'RunBot', 'IdleBot']
  const dynamicOrders = renderedOrders(env)
  assert.deepEqual(dynamicOrders.cards, dynamicExpected)
  assert.deepEqual(dynamicOrders.rail, dynamicExpected)
  assert.deepEqual(dynamicOrders.compact, dynamicExpected)

  // 2. Toggle OFF: immediately switches all three layouts to static pinned > pinned_at > rosterIndex
  initialSwitch.props.onChange({ target: { checked: false } })
  assert.equal(notifications, 1, 'toggling switch notifies reactive store immediately')
  assert.equal(env.scope.localStorage.getItem('kode.dsh.botsAutoSort'), '0')
  assert.equal(getAutoSortSwitch().props.checked, false)
  const staticExpected = ['PinNew', 'PinOld', 'IdleBot', 'RunBot', 'AwaitBot', 'DoneBot']
  const staticOrders = renderedOrders(env)
  assert.deepEqual(staticOrders.cards, staticExpected)
  assert.deepEqual(staticOrders.rail, staticExpected)
  assert.deepEqual(staticOrders.compact, staticExpected)

  // Background updatedAt spike while OFF never reorders unpinned bots
  env.setCatalog({ 'm-done': { id: 'm-done', updatedAt: 99_999 } })
  assert.deepEqual(renderedOrders(env).cards, staticExpected)

  // 3. Hover Pin button STILL works when auto-sort is OFF and immediately promotes clicked bot to top
  const cardsWhileOff = env.renderCards()
  const awaitLine = nodes(cardsWhileOff).find(n => n.props?.className === 'kode-bot-line' && findBotName(n) === 'AwaitBot')
  const awaitPinBtn = nodes(awaitLine).find(n => n.props?.className?.includes?.('kode-bot-pin'))
  assert.ok(awaitPinBtn, 'Pin button stays available when auto-sort is OFF')
  awaitPinBtn.props.onClick({ stopPropagation() {}, preventDefault() {} })
  await new Promise(resolve => setImmediate(resolve))
  const afterPinOff = renderedOrders(env)
  const expectedAfterPinOff = ['AwaitBot', 'PinNew', 'PinOld', 'IdleBot', 'RunBot', 'DoneBot']
  assert.deepEqual(afterPinOff.cards, expectedAfterPinOff)
  assert.deepEqual(afterPinOff.rail, expectedAfterPinOff)
  assert.deepEqual(afterPinOff.compact, expectedAfterPinOff)

  // 4. Toggle back ON: immediately restores dynamic priority sorting across all three layouts
  getAutoSortSwitch().props.onChange({ target: { checked: true } })
  assert.equal(notifications, 2)
  assert.equal(env.scope.localStorage.getItem('kode.dsh.botsAutoSort'), '1')
  assert.equal(getAutoSortSwitch().props.checked, true)
  const expectedAfterReenable = ['AwaitBot', 'PinNew', 'PinOld', 'DoneBot', 'RunBot', 'IdleBot']
  const reenabledOrders = renderedOrders(env)
  assert.deepEqual(reenabledOrders.cards, expectedAfterReenable)
  assert.deepEqual(reenabledOrders.rail, expectedAfterReenable)
  assert.deepEqual(reenabledOrders.compact, expectedAfterReenable)
  unsub()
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

test('sidebar snapshot subscription tracks liveBotLastActiveAt and both BotsSidebarSection and BotsNest call sortSidebarBots', () => {
  const sidebar = between('  function BotsSidebarSection(', '  const BOT_VIEW_FIELDS')
  assert.match(sidebar, /liveBotLastActiveAt\(bot, rows, dirSessions\)/)
  assert.match(sidebar, /sortSidebarBots\(\s*list,\s*bot => compactEntryById\.get\(bot\.id\)/)
  assert.match(sidebar, /sortSidebarBots\(\s*list,\s*row => \(\{ bot: row\.bot, status: row\.status, state: row\.state, lastActiveAt: row\.lastActiveAt \}\)/)
  assert.doesNotMatch(sidebar, /kode-bot-gear/)
})
