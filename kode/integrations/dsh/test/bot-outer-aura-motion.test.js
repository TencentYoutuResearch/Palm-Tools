import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
/** Sidebar selection geometry and avatar status motion. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readSection('styles.js')
const statusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

const findAll = (node, predicate, out = []) => {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const child of node) findAll(child, predicate, out); return out }
  if (predicate(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, predicate, out)
  return out
}

function extractCss(fileSource) {
  const chunks = []
  const re = /style\.textContent\s*\+?=\s*`([\s\S]*?)`/g
  let m
  while ((m = re.exec(fileSource))) {
    chunks.push(m[1]
      .replaceAll('${sidebarIconSize}', '16')
      .replaceAll('${automationMask}', '')
      .replaceAll('${pluginMask}', ''))
  }
  return chunks.join('\n')
}

function createBotStateScope({ statuses = new Map(), catalogById = {}, watches = { runs: [] }, links = [], dirSessions = [] } = {}) {
  const dirListeners = new Set()
  const scope = {
    h,
    kodeT,
    React: { Fragment: 'fragment' },
    AgentAvatar: 'AgentAvatar',
    PendingBadge: 'PendingBadge',
    IconSettingsOutlineRegular: 'IconSettingsOutlineRegular',
    pendingBadges: { approval: { label: '待确认', title: '待确认' }, question: { label: '待回答', title: '待回答' } },
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarSnapshot: () => new Map(),
    emptyAvatarStatuses: new Map(),
    useSyncExternalStore: (_sub, get) => get(),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: value => ({ current: value }),
    useEffect() {},
    useAvatarLibrary: () => ({ loaded: true, avatars: [] }),
    botBannerStyle: () => ({ kind: 'gradient', css: 'linear-gradient(90deg,#253,#346)' }),
    createPortal: child => child,
    setTimeout,
    clearTimeout,
    localStorage: { getItem: () => null, setItem() {} },
    sessionTreeStore: { links, listeners: new Set() },
    watchesSnapshot: { data: watches, error: '' },
    watchesListeners: new Set(),
    workspaceDirectoryStore: {
      subscribe: fn => { dirListeners.add(fn); return () => dirListeners.delete(fn) },
      getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: dirSessions }] }),
    },
    avatarContext: {
      get: name => name === 'uiSession' ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } } : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: catalogById }) } },
    },
  }
  vm.runInNewContext([
    statusSource,
    source.slice(source.indexOf('  const BOTS_COLLAPSED_KEY'), source.indexOf('  function BotsSidebarSection(')),
    source.slice(source.indexOf('  function botProfile('), source.indexOf('  function BotModelPicker(')),
    'Object.assign(globalThis, { botVisualState, useBotAvatarStatus, BotAvatar, BotsNest })',
  ].join('\n'), scope)
  return {
    scope,
    setStatuses(next) { statuses = next },
    setCatalog(next) { catalogById = next },
    setWatches(next) { watches = next; scope.watchesSnapshot.data = next },
    setLinks(next) { links = next; scope.sessionTreeStore.links = next },
    setDirSessions(next) { dirSessions = next },
  }
}

test('botVisualState and BotAvatar enforce awaiting > delegating > running > done > idle across main, child, tree, watches, and unread', () => {
  const bot = {
    id: 'kanade',
    name: '小奏-Kode',
    agent_type: 'claude',
    avatar: 'gallery/kanade',
    main_session_id: 'main-1',
    sessions: [{ id: 'main-1' }, { id: 'child-1' }],
    notification_unread: 0,
  }
  const env = createBotStateScope()
  const check = () => ({
    card: env.scope.botVisualState(bot, env.scope.avatarContext.get('uiSession').sessionStatus.getSnapshot(), env.scope.avatarContext.sessions.list.getSnapshot().byId, env.scope.watchesSnapshot.data, env.scope.sessionTreeStore.links),
    avatar: env.scope.BotAvatar({ bot }).props.status,
  })

  // 1. Idle baseline
  assert.deepEqual(check(), { card: 'idle', avatar: 'idle' })

  // 2. Child completionUnread / completed alone stays idle (Contract 3A/4A)
  env.setStatuses(new Map([['child-1', { running: false, completionUnread: true }]]))
  env.setCatalog({ 'child-1': { id: 'child-1', running: false, completed: true } })
  env.setDirSessions([{ id: 'child-1', running: false, completed: true }])
  assert.deepEqual(check(), { card: 'idle', avatar: 'idle' })
  env.setCatalog({})
  env.setDirSessions([])

  // 2b. Partner's own main_session_id completionUnread / completed triggers done even when notification_unread === 0
  env.setStatuses(new Map([['main-1', { running: false, completionUnread: true }]]))
  assert.deepEqual(check(), { card: 'done', avatar: 'done' })
  // Priority over main completionUnread done: delegating > done, running > delegating > done, awaiting > running > delegating > done
  env.setStatuses(new Map([['main-1', { running: false, completionUnread: true }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'delegating', avatar: 'delegating' })
  env.setStatuses(new Map([['main-1', { running: true, completionUnread: true }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'running', avatar: 'running' })
  env.setStatuses(new Map([['main-1', { running: true, completionUnread: true, pendingInteraction: { kind: 'approval' } }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'awaiting', avatar: 'awaiting' })

  // 2c. Catalog / directory completed fallback on main-1 when not running, cleared once live completionUnread is false
  env.setStatuses(new Map())
  env.setCatalog({ 'main-1': { id: 'main-1', running: false, completed: true } })
  assert.deepEqual(check(), { card: 'done', avatar: 'done' })
  env.setCatalog({})
  env.setDirSessions([{ id: 'main-1', running: false, completed: true }])
  assert.deepEqual(check(), { card: 'done', avatar: 'done' })
  env.setStatuses(new Map([['main-1', { running: false, completionUnread: false }]]))
  assert.deepEqual(check(), { card: 'idle', avatar: 'idle' })
  env.setDirSessions([])

  // 2d. Explicit live completionUnread: false overrides stale catalog completed/completionUnread === true -> stays idle
  env.setCatalog({ 'main-1': { completed: true, completionUnread: true } })
  env.setStatuses(new Map([['main-1', { running: false, completionUnread: false }]]))
  assert.deepEqual(check(), { card: 'idle', avatar: 'idle' })
  env.setCatalog({})

  // 3. Explicit partner notification_unread triggers done (Emerald)
  bot.notification_unread = 2
  env.setStatuses(new Map())
  assert.deepEqual(check(), { card: 'done', avatar: 'done' })

  // 4. Main running outranks done (Cobalt > Emerald)
  env.setStatuses(new Map([['main-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'running', avatar: 'running' })

  // 5. Delegating (child running while main idle) triggers purple delegating
  env.setStatuses(new Map([['main-1', { running: false }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'delegating', avatar: 'delegating' })

  // 6. Own running keeps priority over delegating when main AND child are both active
  env.setStatuses(new Map([['main-1', { running: true }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'running', avatar: 'running' })

  // 7. Tree-linked child waiting on user while main is idle triggers delegating
  env.setStatuses(new Map([['tree-sub', { pendingInteraction: { kind: 'question' } }]]))
  env.setLinks([{ parent: 'main-1', child: 'tree-sub' }])
  assert.deepEqual(check(), { card: 'delegating', avatar: 'delegating' })

  // 8. Watched run starting/running/needs_user while main is idle triggers delegating
  env.setLinks([])
  env.setStatuses(new Map())
  for (const runStatus of ['starting', 'running', 'needs_user']) {
    env.setWatches({ runs: [{ bot: 'kanade', status: runStatus }] })
    assert.deepEqual(check(), { card: 'delegating', avatar: 'delegating' }, `watch run ${runStatus} maps to delegating`)
  }

  // 9. Direct partner pendingInteraction outranks everything -> awaiting (Amber)
  env.setStatuses(new Map([['main-1', { running: true, pendingInteraction: { kind: 'approval' } }], ['child-1', { running: true }]]))
  assert.deepEqual(check(), { card: 'awaiting', avatar: 'awaiting' })
})

test('useBotAvatarStatus subscribes to botsStore and refreshes static bot prop to done when notification_unread is pushed', () => {
  let statuses = new Map()
  let notifications = 0
  let activeCleanup
  const statusListeners = new Set()
  const catalogListeners = new Set()
  const dirListeners = new Set()
  const scope = {
    h,
    kodeT,
    AgentAvatar: 'AgentAvatar',
    pendingBadges: {},
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarSnapshot: () => new Map(),
    stopBotsPartialPoll() {},
    followBotsPartial() {},
    sessionTreeStore: { links: [], listeners: new Set() },
    watchesSnapshot: { data: { runs: [] }, error: '' },
    watchesListeners: new Set(),
    workspaceDirectoryStore: {
      subscribe: fn => { dirListeners.add(fn); return () => dirListeners.delete(fn) },
      getSnapshot: () => ({ current: 'local', hosts: [] }),
    },
    avatarContext: {
      get: name => name === 'uiSession' ? { sessionStatus: { subscribe: fn => { statusListeners.add(fn); return () => statusListeners.delete(fn) }, getSnapshot: () => statuses } } : undefined,
      sessions: { list: { subscribe: fn => { catalogListeners.add(fn); return () => catalogListeners.delete(fn) }, getSnapshot: () => ({ byId: {} }) } },
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      activeCleanup?.()
      activeCleanup = subscribe(() => { notifications += 1 })
      return getSnapshot()
    },
  }
  vm.runInNewContext([
    statusSource,
    source.slice(source.indexOf('  let botsSnapshot = {'), source.indexOf('  async function refreshBots(')),
    source.slice(source.indexOf('  const unreadCount = value =>'), source.indexOf('  // Avatars change outside this view')),
    source.slice(source.indexOf('  const BOTS_COLLAPSED_KEY'), source.indexOf('  function BotsSidebarSection(')),
    source.slice(source.indexOf('  function botProfile('), source.indexOf('  function useCurrentSessionId(')),
    'Object.assign(globalThis, { publishBots, botsStore, applyBotNotificationEvent, useBotAvatarStatus, BotAvatar })',
  ].join('\n'), scope)

  const staticBotProp = Object.freeze({
    id: 'kanade',
    name: '小奏-Kode',
    agent_type: 'claude',
    avatar: 'gallery/kanade',
    main_session_id: 'main-1',
    sessions: [{ id: 'main-1' }],
    notification_unread: 0,
  })
  scope.publishBots({ data: { bots: [{ ...staticBotProp }] }, error: '' })
  assert.equal(scope.BotAvatar({ bot: staticBotProp }).props.status, 'idle')
  assert.equal(notifications, 0)
  assert.equal(statusListeners.size, 1)
  assert.equal(catalogListeners.size, 1)
  assert.equal(scope.sessionTreeStore.listeners.size, 1)
  assert.equal(scope.watchesListeners.size, 1)
  assert.equal(dirListeners.size, 1)

  // Pushing a notification event updates botsStore without mutating staticBotProp; subscription notifies and resolves 'done'.
  assert.equal(scope.applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'kanade', notification_unread: 1 }), true)
  assert.equal(notifications, 1, 'botsStore push notifies useBotAvatarStatus subscriber')
  assert.equal(staticBotProp.notification_unread, 0)
  assert.equal(scope.BotAvatar({ bot: staticBotProp }).props.status, 'done')

  // Clearing pushed notification_unread returns to idle unless main-1 has completionUnread.
  assert.equal(scope.applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'kanade', notification_unread: 0 }), true)
  assert.equal(notifications, 2)
  assert.equal(scope.BotAvatar({ bot: staticBotProp }).props.status, 'idle')

  statuses = new Map([['main-1', { running: false, completionUnread: true }]])
  assert.equal(scope.BotAvatar({ bot: staticBotProp }).props.status, 'done')

  activeCleanup?.()
  activeCleanup = undefined
  const before = notifications
  scope.applyBotNotificationEvent({ kind: 'bot-notifications-updated', bot: 'kanade', notification_unread: 3 })
  assert.equal(notifications, before, 'cleanup unsubscribes from botsStore')
  assert.equal(statusListeners.size, 0, 'cleanup unsubscribes from sessionStatus')
  assert.equal(catalogListeners.size, 0, 'cleanup unsubscribes from session catalog')
  assert.equal(scope.sessionTreeStore.listeners.size, 0, 'cleanup unsubscribes from sessionTreeStore')
  assert.equal(scope.watchesListeners.size, 0, 'cleanup unsubscribes from watchesListeners')
  assert.equal(dirListeners.size, 0, 'cleanup unsubscribes from workspaceDirectoryStore')
})

test('BotsNest mounts aligned card DOM, data-bot-state, data-selected, and syncs BotAvatar status', () => {
  const bots = [
    { id: 'b-await', name: 'AwaitBot', main_session_id: 'm-await', sessions: [{ id: 'm-await' }], last_active_at: 50 },
    { id: 'b-del', name: 'DelegateBot', main_session_id: 'm-del', sessions: [{ id: 'm-del' }, { id: 'c-del' }], last_active_at: 40 },
    { id: 'b-run', name: 'RunBot', main_session_id: 'm-run', sessions: [{ id: 'm-run' }], last_active_at: 30 },
    { id: 'b-done', name: 'DoneBot', main_session_id: 'm-done', sessions: [{ id: 'm-done' }], notification_unread: 1, last_active_at: 20 },
    { id: 'b-idle', name: 'IdleBot', main_session_id: 'm-idle', sessions: [{ id: 'm-idle' }], last_active_at: 10 },
  ]
  const statuses = new Map([
    ['m-await', { pendingInteraction: { kind: 'approval' } }],
    ['c-del', { running: true }],
    ['m-run', { running: true }],
  ])
  const catalogById = { 'm-run': { id: 'm-run', retainedBy: { mainView: 1 } } }
  const env = createBotStateScope({ statuses, catalogById })
  const tree = env.scope.BotsNest({ collapsed: false, data: { bots }, watches: { runs: [] }, statuses, catalogById, openSession() {} })

  const lines = findAll(tree, n => n.props?.className === 'kode-bot-line')
  assert.equal(lines.length, 5)
  assert.deepEqual(lines.map(n => n.props['data-bot-state']), ['done', 'awaiting', 'delegating', 'running', 'idle'])
  assert.equal(lines[3].props['data-selected'], 'true', 'running selected card carries both data-bot-state=running and data-selected=true')
  assert.equal(lines[0].props['data-selected'], undefined)

  for (const [idx, expectedState] of ['done', 'awaiting', 'delegating', 'running', 'idle'].entries()) {
    const line = lines[idx]
    assert.match(line.children[0].props.className, /kode-bot-row/)
    const botAvatar = findAll(line, n => n.type === env.scope.BotAvatar)[0]
    assert.equal(botAvatar.props.status, expectedState, 'BotAvatar status stays locked to card data-bot-state')
    const ring = findAll(line, n => n.props?.className === 'kode-bot-work-ring')
    const wash = findAll(line, n => n.props?.className === 'kode-bot-work-wash')
    const aura = expectedState !== 'idle'
    assert.equal(ring.length, aura ? 1 : 0, `${expectedState} renders the activity ring only when active`)
    assert.equal(wash.length, aura ? 1 : 0, `${expectedState} renders the activity wash only when active`)
    if (aura) {
      assert.equal(ring[0].props['aria-hidden'], true, 'activity ring is decorative')
      assert.equal(wash[0].props['aria-hidden'], true, 'activity wash is decorative')
      assert.equal(line.children.at(-1), ring[0], 'activity ring is the last flex child, after the row and pin button')
      assert.equal(line.children.at(-2), wash[0], 'activity wash precedes the ring')
    }
  }
})

test('restored sidebar delegating purple ring, transparent high-contrast 180° stream, and selected tab prominence', () => {
  assert.doesNotMatch(stylesSource, /@property --kode-aura-angle|kode-aura-orbit-|kode-aura-breathe-/, 'removes main-thread @property angle repaints and legacy cubic-bezier/ease-in-out orbits')
  assert.doesNotMatch(stylesSource, /kode-bot-outer-aura|kode-bot-pointer-(?:main|ghost):url|kode-bot-ring-breathe/, 'no legacy outer-aura class, SVG crescent arrow, or washout ring-breathe')
  assert.match(stylesSource, /\.kode-bots-list\.is-sections\{padding:4px 19px 6px 7px;gap:8px\}/)
  // S3 & S4: idle partner row borders de-noised (.065 light / .06 dark), light sidebar #eef1f6, pure white selected card + #1d4ed8 3px spine, S1 38x38 rail slot + 3px spine, S2 hides duplicate activity row while keeping panelList (Memory) in its original upper position without extra bottom divider
  assert.match(stylesSource, /\.kode-bot-line>\.kode-bot-row\{[^}]*border:1px solid rgba\(15,23,42,\.065\)/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line>\.kode-bot-row\{border-color:rgba\(255,255,255,\.06\)\}/)
  assert.match(stylesSource, /body:not\(\[data-ds-dark-theme\]\)\{--dsw-specific-sidebar-fill:#eef1f6\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]\{--kode-selection-ink:#1d4ed8;/)
  assert.match(stylesSource, /\.kode-bot-row\.is-selected:not\(\.has-banner\)\{background:#ffffff\}/)
  assert.match(stylesSource, /\.kode-bots-rail-avatar-btn,\.kode-bots-rail-hub\{[^}]*width:38px;height:38px;/)
  assert.match(stylesSource, /\.kode-bots-rail-avatar-btn\.is-selected::after\{[^}]*width:3px;[^}]*background:#1d4ed8/)
  assert.match(stylesSource, /\[class\*="panelEntry"\]:has\(\[data-kode-activity-nav\]\)\{display:none\}/)
  assert.doesNotMatch(stylesSource, /\[class\*="root"\]:not\(\[class\*="collapsed"\]\) \[class\*="panelList"\]\{margin-top:10px;padding-top:10px;border-top:1px solid/)
  assert.match(stylesSource, /\.kode-bot-line\{overflow:visible;border-radius:10px;corner-shape:round;transition:transform 150ms cubic-bezier\(\.2,\.8,\.2,1\)\}/)
  assert.match(stylesSource, /\.kode-bot-line:not\(\[data-selected=true\]\)\[data-bot-state=running\]>\.kode-bot-row\{border-color:rgba\(100,142,204,\.32\)\}/)
  assert.match(stylesSource, /\.kode-bot-line:not\(\[data-selected=true\]\)\[data-bot-state=delegating\]>\.kode-bot-row\{border-color:rgba\(147,121,191,\.38\)\}/)
  assert.match(stylesSource, /\.kode-agent-avatar:is\(\[data-avatar-state=running\],\[data-avatar-state=delegating\]\)>\.kode-agent-avatar-face::before\{background:var\(--kode-avatar-conic\);will-change:transform;animation:kode-aura-gpu-spin 2990ms linear infinite\}/)
  assert.doesNotMatch(stylesSource, /@keyframes kode-aura-[^{]*\{[^}]*background-position/, 'no aura keyframe animates background-position on the main thread')
  assert.match(stylesSource, /@keyframes kode-aura-gpu-spin\{from\{transform:rotate\(35deg\) translateZ\(0\)\}to\{transform:rotate\(395deg\) translateZ\(0\)\}\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face\{border-color:var\(--kode-avatar-ring\);animation:kode-beacon-double 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-dot\{[^}]*animation:kode-beacon-double-dot 2000ms ease-in-out infinite\}/)
  assert.doesNotMatch(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face::before/)
  // Plan A done: stationary full emerald specular rim + 3.6s serene firefly twinkle, ZERO orbit
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-face::before\{[^}]*linear-gradient\(145deg,[^}]*animation:kode-serene-twinkle 3600ms cubic-bezier\(\.45,\.05,\.55,\.95\) infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-dot\{animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite\}/)
  assert.doesNotMatch(stylesSource, /kode-aura-orbit-serene/)
  assert.doesNotMatch(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-face::before\{[^}]*(?:orbit|--kode-aura-angle)/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar:not\(\[data-avatar-state=idle\]\)>\.kode-agent-avatar-art\{[^}]*radial-gradient/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-dot\{right:-1px;bottom:-1px;box-shadow:0 0 0 1\.5px [^;]+\}/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-dot(?:::before)?\{[^}]*animation:none/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-dot\{[^}]*box-shadow:inset 0 0 0 1\.75px var\(--kode-avatar-ring\),0 0 0 1\.5px /)
  assert.doesNotMatch(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-dot\{[^}]*animation:/)
  // Sidebar workspace & collapsed-partner summary dots align with Plan A motion
  assert.match(stylesSource, /\.kode-workspace-status\[data-status=ongoing\]\{background:#3b82f6;animation:kode-workspace-status-pulse 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-workspace-status\[data-status=awaiting\]\{background:#f0bd55;animation:kode-beacon-double-dot 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-workspace-status\[data-status=done\]\{background:#65c799;animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bots-activity-dot\[data-status=ongoing\]\{background:#3b82f6;animation:kode-workspace-status-pulse 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bots-activity-dot\[data-status=delegating\]\{--kode-ws-violet:#7c3aed;--kode-ws-violet-core:#ffffff;background:var\(--kode-ws-violet\);animation:kode-workspace-delegating-calm 2800ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bots-activity-dot\[data-status=awaiting\]\{background:#f0bd55;animation:kode-beacon-double-dot 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bots-activity-dot\[data-status=done\]\{background:#65c799;animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line:has\(>\.kode-bot-row>\.kode-bot-open:focus-visible\)\{[^}]*outline-offset:1px\}/)
  // Working rings: running (Cobalt Blue) vs delegating (Iris Violet), transparent base for full 180° trough-to-crest contrast,
  // plus Plan B restrained center-symmetric at 50% 50% breathing glow inside the 1.75px rim (no unidirectional sweep or bottom-heavy wash).
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=running\]\{--kode-bot-ring-base:[^;]*#4176e6[^;]*;--kode-bot-ring-glint:#93c5fd;--kode-bot-ring-glow:radial-gradient\(ellipse 50% 60% at 50% 50%,rgba\(59,113,232,\.085\)[^;]*;--kode-bot-ring-stream:linear-gradient\(90deg,rgba\(59,113,232,0\.369\)/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-bot-state=running\]\{--kode-bot-ring-base:#5596ff;--kode-bot-ring-glint:#cfe3ff;--kode-bot-ring-glow:radial-gradient\(ellipse 50% 60% at 50% 50%,rgba\(92,156,255,\.105\)[^;]*;--kode-bot-ring-stream:linear-gradient\(90deg,rgba\(85,150,255,0\.369\)/)
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=delegating\]\{--kode-bot-ring-base:#7c3aed;--kode-bot-ring-glint:#ddd6fe;--kode-bot-ring-glow:radial-gradient\(ellipse 50% 60% at 50% 50%,rgba\(124,58,237,\.082\)[^;]*;--kode-bot-ring-stream:linear-gradient\(90deg,rgba\(124,58,237,0\.369\)/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-bot-state=delegating\]\{--kode-bot-ring-base:#a78bfa;--kode-bot-ring-glint:#f5f3ff;--kode-bot-ring-glow:radial-gradient\(ellipse 50% 60% at 50% 50%,rgba\(167,139,250,\.105\)[^;]*;--kode-bot-ring-stream:linear-gradient\(90deg,rgba\(167,139,250,0\.369\)/)
  assert.match(stylesSource, /\.kode-bot-work-ring\{[^}]*position:absolute;inset:0;z-index:3;box-sizing:border-box;padding:1\.75px;border-radius:inherit[^}]*background:transparent;/)
  assert.match(stylesSource, /\.kode-bot-work-ring\{[^}]*mask:linear-gradient\(#000 0 0\) content-box,linear-gradient\(#000 0 0\);mask-composite:exclude/)
  assert.doesNotMatch(stylesSource, /^\.kode-bot-work-ring\{[^}]*(?:background:var\(--kode-bot-ring-base\)|box-shadow:inset)/m, 'working ring keeps transparent base without solid washout or inset glint')
  assert.match(stylesSource, /\.kode-bot-work-wash\{position:absolute;inset:0;z-index:0;border-radius:inherit;corner-shape:round;pointer-events:none;background:none\}/)
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\)>\.kode-bot-work-wash::after\{content:"";position:absolute;inset:1\.75px;border-radius:calc\(10px - 1\.75px\);corner-shape:round;pointer-events:none;background-image:var\(--kode-bot-ring-glow\);will-change:opacity;animation:kode-bot-wash-breathe 3200ms ease-in-out infinite\}/)
  assert.match(stylesSource, /@keyframes kode-bot-wash-breathe\{0%,100%\{opacity:\.58\}50%\{opacity:1\}\}/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-work-wash::before/, 'no unidirectional sweep overlay covering the card face')
  assert.doesNotMatch(stylesSource, /--kode-bot-ring-wash-base/, 'no asymmetric bottom-heavy wash gradient')
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-work-ring::before[^}]*animation:kode-aura-stream-260 2600ms linear infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-work-ring::after\{transform:rotate\(180deg\);animation-name:kode-aura-stream-260-rev\}/)
  assert.doesNotMatch(stylesSource, /@keyframes kode-bot-ring[^{]*\{[^}]*background-position/, 'working ring never repaints background-position on the main thread')
  // Non-working activity states keep their original keyframes on the same tight rim.
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=awaiting\] \.kode-bot-work-ring\{[^}]*animation:kode-beacon-double 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=awaiting\]>\.kode-bot-work-wash\{[^}]*animation:kode-beacon-glow-echo 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=done\] \.kode-bot-work-ring\{[^}]*animation:kode-serene-twinkle 3600ms cubic-bezier\(\.45,\.05,\.55,\.95\) infinite\}/)
  // Restored selected tab prominence: GPU 4px protrusion, z-index:4, light/dark lift shadow, flush full-height right spine bar and external ▶ pointer.
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]\{[^}]*--kode-selection-lift:0 4px 14px rgba\(15,23,42,\.12\),0 1px 3px rgba\(15,23,42,\.07\);z-index:4;transform:translate3d\(4px,0,0\)\}/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-selected=true\]\{[^}]*--kode-selection-lift:0 5px 16px rgba\(0,0,0,\.36\),0 1px 3px rgba\(0,0,0,\.24\)\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]>\.kode-bot-work-ring\{clip-path:inset\(0 4px 0 0\)\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]>\.kode-bot-row,body\[data-ds-dark-theme\] \.kode-bot-line\[data-selected=true\]>\.kode-bot-row\{color:var\(--dsw-alias-label-primary\);border-color:var\(--kode-selection-rim\);border-right-color:var\(--kode-selection-ink\);box-shadow:var\(--kode-selection-lift\)\}/)
  assert.match(stylesSource, /@media\s*\(prefers-contrast:\s*more\)[\s\S]*\.kode-bot-line\[data-selected=true\]:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\)>\.kode-bot-row[\s\S]*border:1px solid var\(--kode-a11y-border\)/)
  assert.match(stylesSource, /\.kode-bot-row\.is-selected::after\{content:"";position:absolute;right:0;top:0;bottom:0;width:3px;border-radius:0;/)
  assert.match(stylesSource, /@keyframes kode-bot-pointer-main\{0%,18%,100%\{transform:translate3d\(0,-50%,0\)\}46%,56%\{transform:translate3d\(1\.75px,-50%,0\)\}\}/)
  assert.match(stylesSource, /@keyframes kode-bot-pointer-ghost\{0%,14%\{transform:translate3d\(0,-50%,0\) scaleY\(\.96\);opacity:0\}38%\{transform:translate3d\(1\.3px,-50%,0\) scaleY\(1\);opacity:\.38\}78%,100%\{transform:translate3d\(3px,-50%,0\) scaleY\(1\.03\);opacity:0\}\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]::before\{[^}]*left:calc\(100% \+ 4px\);[^}]*animation:kode-bot-pointer-ghost 2200ms cubic-bezier\(\.28,\.08,\.28,1\) infinite/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]::after\{[^}]*left:calc\(100% \+ 4px\);[^}]*animation:kode-bot-pointer-main 2200ms cubic-bezier\(\.42,\.04,\.32,1\) infinite,kode-bot-arrow-appear 200ms ease-out both/)
  assert.match(stylesSource, /@keyframes kode-bot-arrow-appear\{from\{opacity:0\}to\{opacity:1\}\}/)
  // Restored hover / active / transition motion.
  assert.match(stylesSource, /\.kode-bot-line>\.kode-bot-row\{[^}]*transition:background 150ms ease,border-color 150ms ease,box-shadow 150ms ease,filter 150ms ease\}/)
  assert.match(stylesSource, /\.kode-bot-item\.has-banner\.is-image\.is-selected:hover::before\{opacity:\.94\}/)
  assert.match(stylesSource, /\.kode-bots-list\.is-sections \.kode-bot-item\.has-banner\.is-image:not\(\.is-selected\)::before\{opacity:\.42\}/)
  assert.match(stylesSource, /\.kode-bot-line \.kode-bot-avatar-frame\{transition:box-shadow 150ms ease\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]:hover \.kode-bot-row\.is-selected::after\{filter:brightness\(1\.12\)\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]:hover::after\{filter:brightness\(1\.12\)\}/)
  // Motion guards cover every restored layer including Plan B wash::after.
  assert.match(stylesSource, /\.kode-motion-paused \.kode-bot-work-ring,[\s\S]*?\.kode-motion-paused \.kode-bot-work-wash::after,[\s\S]*?\.kode-motion-paused \.kode-bot-line\[data-selected=true\]::after\{animation-play-state:paused !important\}/)
  assert.match(stylesSource, /@media\(prefers-reduced-motion:reduce\)\{\.kode-bot-work-ring,\.kode-bot-work-ring::before,[\s\S]*?\.kode-bot-work-wash::after,[\s\S]*?\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\)>\.kode-bot-work-wash::after\{opacity:\.78\}/)
  // Expanded cards hide inner .kode-agent-avatar-face so it never fights the card border ring, while preserving the corner status dot.
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-face\{display:none;animation:none\}/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-face::before\{content:none;animation:none\}/)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: aligned sidebar cards, accessible focus and avatar activity across themes', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-dsh-aura-audit-' })

  let ws
  try {
    const port = chrome.port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 1080, deviceScaleFactor: 2, mobile: false })
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    const css = extractCss(stylesSource)
    const avatarHtml = (id, size, state, compact = false) => `
      <span id="${id}" class="kode-agent-avatar" style="width:${size}px;height:${size}px;${compact ? '' : `--kode-avatar-dot:${size <= 24 ? 7 : size <= 32 ? 9 : 11}px`}" data-avatar-state="${state}" ${compact ? 'data-avatar-compact=""' : ''} data-avatar-artwork="gallery">
        <span class="kode-agent-avatar-art"><span style="width:100%;height:100%;background:#334155;display:block"></span></span>
        <span class="kode-agent-avatar-face"></span>
        <span class="kode-agent-avatar-dot"></span>
      </span>`

    const cardHtml = (id, state, selected = false) => `
      <div class="kode-bot-line" id="line-${id}" data-bot-state="${state}" ${selected ? 'data-selected="true"' : ''}>
        <div class="kode-bot-row kode-bot-item has-banner is-gradient${selected ? ' is-selected' : ''}" id="row-${id}" style="--kode-bot-banner-bg:linear-gradient(105deg,rgba(88,101,242,.22),rgba(168,85,247,.52))">
          <button type="button" class="kode-bot-open" id="open-${id}" aria-label="${id}"></button>
          <span class="kode-bot-avatar-frame">${avatarHtml(`card-av-${id}`, 32, state)}</span>
          <span class="kode-bot-meta">
            <span class="kode-bot-meta-top"><span class="kode-bot-name">${id}</span><span class="kode-bot-time">刚刚</span></span>
            <span class="kode-bot-meta-bottom"><span class="kode-bot-sub">${state}</span></span>
          </span>
        </div>
        <button type="button" class="kode-bot-pin" aria-pressed="false" aria-label="置顶">P</button>
        ${state !== 'idle' ? '<div class="kode-bot-work-wash" aria-hidden="true"></div><div class="kode-bot-work-ring" aria-hidden="true"></div>' : ''}
      </div>`

    const railItemHtml = (id, state, selected = false) => `
      <div class="kode-bot-rail-item${selected ? ' is-selected' : ''}" id="rail-${id}" data-bot-state="${state}">
        <button type="button" class="kode-bot-rail-open" aria-label="${id}">
          <span class="kode-bot-avatar-frame">${avatarHtml(`rail-av-${id}`, 36, state)}</span>
          <span class="kode-bot-rail-name">${id}</span>
        </button>
      </div>`

    const html = `<!doctype html>
<html>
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
    --dsw-alias-border-l1: rgba(255,255,255,0.22);
    --dsw-alias-border-l2: rgba(255,255,255,0.12);
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-focus-ring-color: #9bc0ff;
    --dsw-radius-md: 8px;
  }
  body { margin: 0; padding: 16px; background: #141518; color: #eef0f2; font-family: -apple-system, sans-serif; }
  .sidebar { width: 224px; padding: 8px; --dsh-sidebar-inline-padding: 8px; background: var(--dsw-specific-sidebar-fill); border-radius: 10px; box-sizing: border-box; }
  .avatar-rack { display: flex; align-items: center; gap: 22px; margin-top: 24px; padding: 16px; }
  #a11y-border-probe { border: 1px solid var(--kode-a11y-border); width: 1px; height: 1px; }
  ${css}
</style>
</head>
<body data-ds-dark-theme="true">
  <div id="a11y-border-probe"></div>
  <div class="sidebar">
    <section class="kode-bots-section is-solo">
      <div class="kode-bots-section-body" id="bots-section-body">
        <div class="kode-bots-list is-sections">
          ${cardHtml('running-sel', 'running', true)}
          ${cardHtml('delegating', 'delegating', false)}
          ${cardHtml('delegating-sel', 'delegating', true)}
          ${cardHtml('awaiting-sel', 'awaiting', true)}
          ${cardHtml('done', 'done', false)}
          ${cardHtml('done-sel', 'done', true)}
          ${cardHtml('failed-sel', 'failed', true)}
          ${cardHtml('idle-sel', 'idle', true)}
        </div>
      </div>
    </section>
    <div class="kode-bots-list is-rail">
      <div class="kode-bot-pin-rail">
        ${railItemHtml('run', 'running', true)}
        ${railItemHtml('del', 'delegating', false)}
        ${railItemHtml('await', 'awaiting', false)}
        ${railItemHtml('done', 'done', false)}
      </div>
    </div>
    <div class="kode-bots-rail-compact">
      <button type="button" class="kode-bots-rail-avatar-btn" data-bot-state="running" aria-label="compact-run">
        <span class="kode-bot-avatar-frame">${avatarHtml('compact-rail-av-run', 28, 'running')}</span>
      </button>
    </div>
    <div class="kode-unified-workspaces" id="sidebar-summary-dots" style="display:flex;gap:12px;margin-top:8px">
      <span data-kode-workspace-status="" style="display:inline-block;width:16px;height:16px"><span id="ws-dot-ongoing" class="kode-workspace-status" data-status="ongoing"></span></span>
      <span data-kode-workspace-status="" style="display:inline-block;width:16px;height:16px"><span id="ws-dot-awaiting" class="kode-workspace-status" data-status="awaiting"></span></span>
      <span data-kode-workspace-status="" style="display:inline-block;width:16px;height:16px"><span id="ws-dot-done" class="kode-workspace-status" data-status="done"></span></span>
      <span id="bots-dot-ongoing" class="kode-bots-activity-dot" data-status="ongoing"></span>
      <span id="bots-dot-delegating" class="kode-bots-activity-dot" data-status="delegating"></span>
      <span id="bots-dot-awaiting" class="kode-bots-activity-dot" data-status="awaiting"></span>
      <span id="bots-dot-done" class="kode-bots-activity-dot" data-status="done"></span>
    </div>
    <div class="kode-motion-paused" id="paused-sidebar-dots">
      ${cardHtml('paused-del', 'delegating', true)}
      <span id="paused-ws-done" class="kode-workspace-status" data-status="done"></span>
      <span id="paused-bots-del" class="kode-bots-activity-dot" data-status="delegating"></span>
    </div>
  </div>
  <div class="avatar-rack">
    ${avatarHtml('av-16-run', 16, 'running')}
    ${avatarHtml('av-18-del-compact', 18, 'delegating', true)}
    ${avatarHtml('av-20-done', 20, 'done')}
    ${avatarHtml('av-32-await', 32, 'awaiting')}
    ${avatarHtml('av-72-del', 72, 'delegating')}
  </div>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') { ws.removeEventListener('message', onMsg); resolve() }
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

    const cardSpec = [
      { id: 'running-sel', state: 'running', selected: true },
      { id: 'delegating', state: 'delegating', selected: false },
      { id: 'delegating-sel', state: 'delegating', selected: true },
      { id: 'awaiting-sel', state: 'awaiting', selected: true },
      { id: 'done', state: 'done', selected: false },
      { id: 'done-sel', state: 'done', selected: true },
      { id: 'failed-sel', state: 'failed', selected: true },
      { id: 'idle-sel', state: 'idle', selected: true },
    ]
    const runningStreamByTheme = []
    const delegatingStreamByTheme = []
    for (const dark of [true, false]) {
      const layout = await evalJs(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${dark})
        document.body.offsetHeight
        for (const a of document.getAnimations()) if ('transitionProperty' in a) a.finish()
        const sectionBody = document.getElementById('bots-section-body')
        const bodyRect = sectionBody.getBoundingClientRect()
        const bodyClientRight = bodyRect.left + sectionBody.clientLeft + sectionBody.clientWidth
        const bodyOverflowX = getComputedStyle(sectionBody).overflowX
        const cards = [...document.querySelectorAll('.is-sections > .kode-bot-line')].map(line => {
          const row = line.querySelector('.kode-bot-row'), rect = row.getBoundingClientRect()
          const lineCs = getComputedStyle(line)
          const arrow = getComputedStyle(line, '::after'), ghost = getComputedStyle(line, '::before'), bar = getComputedStyle(row, '::after')
          const arrowOffset = parseFloat(arrow.left) - rect.width
          const arrowW = parseFloat(arrow.width) || 0
          return { id: line.id,
            arrow: [arrow.width, arrow.height, arrow.backgroundColor, arrowOffset],
            arrowRightInsideSectionBody: rect.right + arrowOffset + arrowW + 1.75 <= bodyClientRight,
            ghostRightInsideSectionBody: rect.right + arrowOffset + arrowW + 3 <= bodyClientRight,
            arrowAnim: arrow.animationName, ghostAnim: ghost.animationName, barAnim: bar.animationName,
            bar: [bar.width, bar.top, bar.bottom, bar.right, bar.backgroundColor], padding: getComputedStyle(row).paddingRight,
            transform: lineCs.transform, zIndex: lineCs.zIndex, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom,
            height: rect.height, shadow: getComputedStyle(row).boxShadow, radius: getComputedStyle(row).borderRadius,
            ringBaseVar: lineCs.getPropertyValue('--kode-bot-ring-base').trim(),
            ringStreamVar: lineCs.getPropertyValue('--kode-bot-ring-stream').trim(),
            ring: (() => {
              const el = line.querySelector('.kode-bot-work-ring')
              if (!el) return null
              const r = el.getBoundingClientRect(), cs = getComputedStyle(el)
              const wash = line.querySelector('.kode-bot-work-wash'), wcs = getComputedStyle(wash)
              const wbcs = getComputedStyle(wash, '::before'), wacs = getComputedStyle(wash, '::after')
              const bcs = getComputedStyle(el, '::before'), acs = getComputedStyle(el, '::after')
              return { left: r.left, right: r.right, top: r.top, bottom: r.bottom,
                radius: cs.borderRadius, padding: cs.paddingTop, position: cs.position, zIndex: cs.zIndex,
                clipPath: cs.clipPath,
                pointerEvents: cs.pointerEvents, background: cs.backgroundColor, boxShadow: cs.boxShadow, animation: cs.animationName,
                washZIndex: wcs.zIndex, washBgImage: wcs.backgroundImage, washBoxShadow: wcs.boxShadow,
                washAnimation: wcs.animationName, washBeforeContent: wbcs.content, washBeforeAnim: wbcs.animationName,
                washAfterContent: wacs.content, washAfterAnim: wacs.animationName, washAfterBgImage: wacs.backgroundImage,
                washAfterPointer: wacs.pointerEvents, washAfterInset: [wacs.top, wacs.right, wacs.bottom, wacs.left],
                beforeAnim: bcs.animationName, beforeBgImage: bcs.backgroundImage,
                afterAnim: acs.animationName, afterBgImage: acs.backgroundImage }
            })(),
            decoration: [getComputedStyle(line, '::before'), getComputedStyle(line, '::after'), getComputedStyle(row, '::after')].map(s => s.content) }
        })
        return { bodyOverflowX, cards }
      })()`)
      assert.equal(layout.bodyOverflowX, 'hidden', '.kode-bots-section-body exercises real overflow-x: hidden clipping boundary')
      const { cards } = layout
      assert.equal(cards.length, cardSpec.length)
      const unselectedLeft = cards[1].left
      const unselectedRight = cards[1].right
      for (const [index, card] of cards.entries()) {
        const { state, selected } = cardSpec[index]
        assert.equal(card.height, 50, 'row height stays strictly fixed at 50px regardless of selection')
        assert.equal(card.left, selected ? unselectedLeft + 4 : unselectedLeft, `${card.id}: selected cards protrude +4px via GPU transform`)
        assert.equal(card.right, selected ? unselectedRight + 4 : unselectedRight, `${card.id}: selected cards preserve exact width with +4px shift`)
        if (index) assert.equal(card.top - cards[index - 1].bottom, 8)
        const marker = selected ? '""' : 'none'
        assert.deepEqual(card.decoration, [marker, marker, marker], `${card.id}: selected cards carry the ghost arrow, flat arrow and flush spine bar`)
        assert.equal(card.radius, '10px')
        assert.equal(card.padding, '14px')
        if (selected) {
          assert.equal(card.transform, 'matrix(1, 0, 0, 1, 4, 0)', `${card.id}: selected card uses GPU translate3d(4px, 0, 0)`)
          assert.equal(card.zIndex, '4', `${card.id}: selected card elevates to z-index:4`)
          assert.notEqual(card.shadow, 'none', `${card.id}: selected card restores elevation box-shadow`)
          assert.match(card.shadow, dark ? /0px 5px 16px/ : /0px 4px 14px/, `${dark ? 'dark' : 'light'} ${card.id}: uses restored elevation shadow`)
          assert.equal(card.arrowRightInsideSectionBody, true, `${card.id}: external ▶ pointer (with +1.75px nudge) stays unclipped inside .kode-bots-section-body`)
          assert.equal(card.ghostRightInsideSectionBody, true, `${card.id}: external ghost pointer (with +3px travel) stays unclipped inside .kode-bots-section-body`)
        } else {
          assert.equal(card.transform, 'none')
          assert.equal(card.shadow, 'none')
        }
        if (state !== 'idle') {
          assert.ok(card.ring, `card ${index} (${state}) shows its activity ring`)
          for (const k of ['left', 'right', 'top', 'bottom']) assert.equal(card.ring[k], card[k], `${state} ring stays flush with the card`)
          assert.equal(card.ring.radius, '10px', 'ring hugs the card rounding')
          assert.equal(card.ring.padding, '1.75px')
          assert.equal(card.ring.position, 'absolute')
          assert.equal(card.ring.zIndex, '3')
          assert.equal(card.ring.clipPath, selected ? 'inset(0px 4px 0px 0px)' : 'none', `${card.id}: selected ring yields rightmost spine zone to flush spine bar`)
          assert.equal(card.ring.pointerEvents, 'none')
          assert.equal(card.ring.washBgImage, 'none', `${state} wash omits bottom-heavy linear-gradient`)
          assert.equal(card.ring.washBeforeContent, 'none', `${state} wash omits unidirectional card-face sweep`)
          if (state === 'running' || state === 'delegating') {
            assert.equal(card.ring.washZIndex, '2', `${state} wash sits inside card above banner and below 1.75px ring`)
            assert.equal(card.ring.washAfterContent, '""', `${state} mounts Plan B center-symmetric breathing glow layer`)
            assert.equal(card.ring.washAfterAnim, 'kode-bot-wash-breathe', `${state} wash::after runs opacity-only breathing animation`)
            assert.equal(card.ring.washAfterPointer, 'none', `${state} wash::after never intercepts pointer events`)
            assert.deepEqual(card.ring.washAfterInset, ['1.75px', '1.75px', '1.75px', '1.75px'], `${state} wash::after stays strictly inside 1.75px ring rim`)
            assert.match(card.ring.washAfterBgImage, /^radial-gradient\((?:ellipse )?50% 60%(?: at 50% 50%)?,/, `${state} wash::after uses centered at 50% 50% elliptical radial gradient`)
            assert.equal(card.ring.beforeAnim, 'kode-aura-stream-260')
            assert.equal(card.ring.afterAnim, 'kode-aura-stream-260-rev')
            assert.equal(card.ring.animation, 'none', `${state} ring omits washout breathe animation`)
            assert.equal(card.ring.background, 'rgba(0, 0, 0, 0)', `${state} ring keeps transparent base so 180° stream keeps full contrast`)
            assert.equal(card.ring.boxShadow, 'none', `${state} ring omits inset glint washout`)
            assert.equal(card.ring.washBeforeAnim, 'none', `${state} wash omits kode-aura-wash-260`)
            assert.equal(card.ring.beforeBgImage, card.ring.afterBgImage, `${state} top & bottom half streams use identical symmetric wave`)
            const stops = [...card.ring.beforeBgImage.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/g)]
            assert.ok(stops.length >= 17, `${state} stream defines smooth multi-stop sine wave`)
            const alphas = stops.map(m => (m[4] === undefined ? 1 : Number(m[4])))
            assert.ok(Math.max(...alphas) - Math.min(...alphas) >= 0.55, `${state} stream preserves high trough-to-crest contrast (${Math.min(...alphas)}..${Math.max(...alphas)})`)
            const peak = stops[Math.floor(stops.length / 2)]
            const [r, g, b] = [Number(peak[1]), Number(peak[2]), Number(peak[3])]
            if (state === 'running') {
              assert.ok(b > g && g > r, `running stream is Cobalt Blue in ${dark ? 'dark' : 'light'} theme (peak rgb=${r},${g},${b})`)
              runningStreamByTheme.push(card.ring.beforeBgImage)
            } else {
              assert.ok(b > r && r > g, `delegating stream is Iris Violet in ${dark ? 'dark' : 'light'} theme (peak rgb=${r},${g},${b})`)
              if (!selected) delegatingStreamByTheme.push(card.ring.beforeBgImage)
            }
          } else if (state === 'awaiting') {
            assert.equal(card.ring.washZIndex, '0', 'awaiting wash stays at z-index:0 behind .kode-bot-row')
            assert.equal(card.ring.washAfterContent, 'none', 'awaiting omits working center glow')
            assert.equal(card.ring.animation, 'kode-beacon-double')
            assert.equal(card.ring.washAnimation, 'kode-beacon-glow-echo')
          } else if (state === 'done') {
            assert.equal(card.ring.washZIndex, '0', 'done wash stays at z-index:0 behind .kode-bot-row')
            assert.equal(card.ring.washAfterContent, 'none', 'done omits working center glow')
            assert.equal(card.ring.animation, 'kode-serene-twinkle')
          } else {
            assert.equal(card.ring.washZIndex, '0', 'failed wash stays at z-index:0 behind .kode-bot-row')
            assert.equal(card.ring.washAfterContent, 'none', 'failed omits working center glow')
            assert.equal(card.ring.animation, 'none', 'failed ring is static red')
          }
        } else assert.equal(card.ring, null, 'idle card stays clean')
        if (selected) {
          assert.equal(card.ghostAnim, 'kode-bot-pointer-ghost', 'restored ghost arrow animation')
          assert.equal(card.arrowAnim, 'kode-bot-pointer-main, kode-bot-arrow-appear', 'restored ▶ nudge + appear animation')
          assert.equal(card.barAnim, 'none', 'flush right spine bar stays crisp and steady')
          const ink = dark ? 'rgb(238, 242, 250)' : 'rgb(29, 78, 216)'
          assert.deepEqual(card.arrow, ['6.5px', '15px', ink, 4])
          assert.deepEqual(card.bar, ['3px', '0px', '0px', '0px', ink])
          assert.ok(card.arrow[3] > 1.75, 'centered arrow sits outside the 1.75px ring')
        }
      }
      // The first two cards are adjacent working cards: both rims keep the full 8px gap and distinct hues.
      assert.equal(cards[1].ring.top - cards[0].ring.bottom, 8)
      assert.notEqual(cards[0].ring.beforeBgImage, cards[1].ring.beforeBgImage, 'running (blue) and delegating (purple) streams are visually distinct')

      // Pixel-level check: selected running & delegating keep an unobstructed full 3px flush right spine bar
      // (including outer 1.75px edge previously covered by .kode-bot-work-ring) in both dark & light themes.
      const { data: spinePng } = await cdp('Page.captureScreenshot', { format: 'png' })
      const spineAudit = await cdp('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const img = new Image();
          img.src = 'data:image/png;base64,${spinePng}';
          await new Promise(res => { img.onload = res; });
          const c = document.createElement('canvas');
          c.width = img.width; c.height = img.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0);
          const dpr = window.devicePixelRatio || 1;
          const px = (x, y) => {
            const d = ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
            return [d[0], d[1], d[2]];
          };
          const out = {};
          for (const id of ['running-sel', 'delegating-sel', 'done-sel', 'failed-sel', 'idle-sel']) {
            const r = document.getElementById('row-' + id).getBoundingClientRect();
            const midY = r.top + r.height / 2;
            out[id] = { outerPx: px(r.right - 0.75, midY), innerPx: px(r.right - 2.0, midY) };
          }
          return out;
        })()`,
      })
      assert.equal(spineAudit.exceptionDetails, undefined, JSON.stringify(spineAudit.exceptionDetails))
      const expectedRgb = dark ? [238, 242, 250] : [29, 78, 216]
      for (const id of ['running-sel', 'delegating-sel', 'done-sel', 'failed-sel', 'idle-sel']) {
        for (const sampleName of ['outerPx', 'innerPx']) {
          const actual = spineAudit.result.value[id][sampleName]
          for (let ch = 0; ch < 3; ch++) {
            assert.ok(
              Math.abs(actual[ch] - expectedRgb[ch]) <= 8,
              `${dark ? 'dark' : 'light'} ${id} ${sampleName} right 3px spine bar must be unobstructed selection ink ${JSON.stringify(expectedRgb)}, got ${JSON.stringify(actual)}`,
            )
          }
        }
      }
    }
    assert.notEqual(runningStreamByTheme[0], runningStreamByTheme[1], 'running ring stream is tuned for light and dark themes')
    assert.notEqual(delegatingStreamByTheme[0], delegatingStreamByTheme[1], 'delegating ring stream is tuned for light and dark themes')

    // prefers-contrast: more enforces 1px solid var(--kode-a11y-border) on EVERY bot row (selected/unselected x all states, light & dark).
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'more' },
      ],
    })
    for (const dark of [true, false]) {
      const contrastRows = await evalJs(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${dark})
        document.body.offsetHeight
        for (const a of document.getAnimations()) if ('transitionProperty' in a) a.finish()
        const expected = getComputedStyle(document.getElementById('a11y-border-probe')).borderTopColor
        return {
          expected,
          rows: [...document.querySelectorAll('.is-sections > .kode-bot-line')].map(line => {
            const cs = getComputedStyle(line.querySelector('.kode-bot-row'))
            return { id: line.id, width: cs.borderTopWidth, style: cs.borderTopStyle, color: cs.borderTopColor, rightColor: cs.borderRightColor }
          }),
        }
      })()`)
      assert.notEqual(contrastRows.expected, 'rgba(0, 0, 0, 0)', 'a11y border token resolves to a visible color')
      for (const row of contrastRows.rows) {
        assert.equal(row.width, '1px', `${dark ? 'dark' : 'light'} prefers-contrast:more ${row.id} keeps 1px border`)
        assert.equal(row.style, 'solid', `${dark ? 'dark' : 'light'} prefers-contrast:more ${row.id} keeps solid border`)
        assert.equal(row.color, contrastRows.expected, `${dark ? 'dark' : 'light'} prefers-contrast:more ${row.id} border color must equal --kode-a11y-border`)
        assert.equal(row.rightColor, contrastRows.expected, `${dark ? 'dark' : 'light'} prefers-contrast:more ${row.id} border-right color must equal --kode-a11y-border`)
      }
    }
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-motion', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })

    const sampleMotion = () => evalJs(`(() => {
      const read = (el, pseudo) => {
        const cs = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          bgPos: cs.backgroundPosition,
          transform: cs.transform,
          opacity: parseFloat(cs.opacity),
          animationName: cs.animationName,
          animationDuration: cs.animationDuration,
          animationTiming: cs.animationTimingFunction,
          content: pseudo ? cs.content : undefined,
          rect: [Math.round(r.left * 10) / 10, Math.round(r.top * 10) / 10, Math.round(r.width * 10) / 10, Math.round(r.height * 10) / 10],
        };
      };
      return {
        railRunning: read(document.querySelector('#rail-av-run > .kode-agent-avatar-face'), '::before'),
        railDelegating: read(document.querySelector('#rail-av-del > .kode-agent-avatar-face'), '::before'),
        railAwaitingFace: read(document.querySelector('#rail-av-await > .kode-agent-avatar-face')),
        railAwaitingBefore: read(document.querySelector('#rail-av-await > .kode-agent-avatar-face'), '::before'),
        railDone: read(document.querySelector('#rail-av-done > .kode-agent-avatar-face'), '::before'),
        compactRailRunning: read(document.querySelector('#compact-rail-av-run > .kode-agent-avatar-face'), '::before'),
        avRunningFace: read(document.querySelector('#av-16-run > .kode-agent-avatar-face')),
        avRunning: read(document.querySelector('#av-16-run > .kode-agent-avatar-face'), '::before'),
        avDelegatingFace: read(document.querySelector('#av-72-del > .kode-agent-avatar-face')),
        avDelegating: read(document.querySelector('#av-72-del > .kode-agent-avatar-face'), '::before'),
        avAwaitingFace: read(document.querySelector('#av-32-await > .kode-agent-avatar-face')),
        avAwaitingBefore: read(document.querySelector('#av-32-await > .kode-agent-avatar-face'), '::before'),
        avAwaitingDot: read(document.querySelector('#av-32-await > .kode-agent-avatar-dot')),
        avDoneBefore: read(document.querySelector('#av-20-done > .kode-agent-avatar-face'), '::before'),
        avDoneDot: read(document.querySelector('#av-20-done > .kode-agent-avatar-dot')),
      };
    })()`)

    const samples = []
    for (let i = 0; i < 4; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 140))
      samples.push(await sampleMotion())
    }
    const [m0, , , m3] = samples

    await evalJs(`document.body.setAttribute('data-ds-dark-theme', 'true')`)

    // Working circular avatars actively rotate ::before on GPU compositor while parent face notch mask stays stationary
    for (const key of ['railRunning', 'railDelegating', 'compactRailRunning', 'avRunning', 'avDelegating']) {
      assert.equal(m0[key].animationName, 'kode-aura-gpu-spin', `${key} runs GPU point-symmetric spin`)
      assert.equal(m0[key].animationDuration, '2.99s')
      assert.equal(m0[key].animationTiming, 'linear')
      assert.notEqual(m0[key].transform, m3[key].transform, `${key} GPU transform rotates across frames`)
    }
    for (const faceKey of ['avRunningFace', 'avDelegatingFace']) {
      for (const s of samples) {
        assert.equal(s[faceKey].transform, 'none', `${faceKey} parent notch mask stays stationary`)
        assert.deepEqual(s[faceKey].rect, m0[faceKey].rect, `${faceKey} keeps 0px layout shift`)
      }
    }

    // Awaiting & done strictly forbid ANY orbit/rotation/stream animation and keep transform / bgPos / rect stationary
    const stationaryExpectations = [
      ['railAwaitingFace', 'kode-beacon-double', '2s'],
      ['railDone', 'kode-serene-twinkle', '3.6s'],
      ['avAwaitingFace', 'kode-beacon-double', '2s'],
      ['avAwaitingDot', 'kode-beacon-double-dot', '2s'],
      ['avDoneBefore', 'kode-serene-twinkle', '3.6s'],
      ['avDoneDot', 'kode-serene-twinkle-dot', '3.6s'],
    ]
    for (const [key, expectedAnim, expectedDur] of stationaryExpectations) {
      assert.doesNotMatch(m0[key].animationName, /orbit|spin|stream/i, `${key} must never have a rotational or streaming animation`)
      assert.equal(m0[key].animationName, expectedAnim, `${key} uses Plan A stationary keyframe`)
      assert.equal(m0[key].animationDuration, expectedDur, `${key} uses Plan A duration`)
      for (const s of samples) {
        assert.equal(s[key].transform, 'none', `${key} transform stays stationary (none)`)
        assert.equal(s[key].bgPos, m0[key].bgPos, `${key} background-position stays stationary`)
        assert.deepEqual(s[key].rect, m0[key].rect, `${key} keeps 0px layout shift across frames`)
      }
      const opacities = new Set(samples.map(s => s[key].opacity.toFixed(3)))
      assert.ok(opacities.size >= 2, `${key} actively modulates opacity across samples (${[...opacities].join(', ')})`)
    }
    // Awaiting standalone avatars have NO rotating ::before overlay at all
    for (const key of ['railAwaitingBefore', 'avAwaitingBefore']) {
      assert.equal(m0[key].content, 'none', `${key} suppresses ::before orbital ring completely`)
      assert.equal(m0[key].animationName, 'none', `${key} has no animation`)
    }

    // 2b. Expanded cards hide the inner avatar face ring (avoiding eccentric dual rings) while preserving the notched corner dot.
    const cardAvatarAudit = await evalJs(`(() => {
      const ids = ['running-sel', 'delegating', 'awaiting-sel', 'done'];
      const entries = Object.fromEntries(ids.map(id => {
        const row = document.getElementById('row-' + id);
        const av = document.getElementById('card-av-' + id);
        const art = av.querySelector('.kode-agent-avatar-art');
        const face = av.querySelector('.kode-agent-avatar-face');
        const dot = av.querySelector('.kode-agent-avatar-dot');
        const rr = row.getBoundingClientRect();
        const ar = art.getBoundingClientRect();
        const dr = dot.getBoundingClientRect();
        const fcs = getComputedStyle(face);
        const fbcs = getComputedStyle(face, '::before');
        const acs = getComputedStyle(art);
        const dcs = getComputedStyle(dot);
        const dbcs = getComputedStyle(dot, '::before');
        return [id, {
          faceDisplay: fcs.display,
          faceAnim: fcs.animationName,
          faceBeforeContent: fbcs.content,
          faceBeforeAnim: fbcs.animationName,
          artHasNotch: (acs.maskImage || acs.webkitMaskImage || '').includes('radial-gradient'),
          dotDisplay: dcs.display,
          dotAnim: dcs.animationName,
          dotDuration: dcs.animationDuration,
          dotPlayState: dcs.animationPlayState,
          dotBeforeContent: dbcs.content,
          dotBeforeAnim: dbcs.animationName,
          dotBeforeDuration: dbcs.animationDuration,
          dotBeforePlayState: dbcs.animationPlayState,
          dotBeforeWidth: parseFloat(dbcs.width) || 0,
          dotWidth: dr.width,
          dotHeight: dr.height,
          dotBg: dcs.backgroundColor,
          dotBoxShadow: dcs.boxShadow,
          dotInsideRow: dr.left >= rr.left + 1.5 && dr.top >= rr.top + 1.5 && dr.right <= rr.right - 1.5 && dr.bottom <= rr.bottom - 1.5,
          dotOnAvatarCorner: dr.right >= ar.right - 0.5 && dr.bottom >= ar.bottom - 0.5 && dr.left < ar.right && dr.top < ar.bottom,
        }];
      }));
      return entries;
    })()`)

    const expectedCardDotMotion = {
      'running-sel': { anim: 'kode-avatar-dot-breathe', dur: '3.2s' },
      delegating: { anim: 'kode-avatar-dot-breathe', dur: '2.6s' },
      'awaiting-sel': { anim: 'kode-beacon-double-dot', dur: '2s' },
      done: { anim: 'kode-serene-twinkle-dot', dur: '3.6s' },
    }
    for (const id of ['running-sel', 'delegating', 'awaiting-sel', 'done']) {
      const item = cardAvatarAudit[id]
      assert.equal(item.faceDisplay, 'none', `${id} expanded card hides inner avatar orbit ring to avoid dual-ring clutter`)
      assert.equal(item.faceAnim, 'none', `${id} hidden avatar face disables face animation`)
      assert.equal(item.faceBeforeContent, 'none', `${id} hidden avatar face disables ::before conic layer`)
      assert.equal(item.faceBeforeAnim, 'none', `${id} hidden avatar face disables ::before animation`)
      assert.equal(item.artHasNotch, true, `${id} expanded card avatar artwork preserves corner radial notch mask`)
      assert.notEqual(item.dotDisplay, 'none', `${id} expanded card keeps corner status dot visible`)
      assert.equal(item.dotAnim, expectedCardDotMotion[id].anim, `${id} expanded card corner status dot enables Plan A animation`)
      assert.equal(item.dotDuration, expectedCardDotMotion[id].dur, `${id} expanded card corner status dot keeps Plan A cadence`)
      assert.equal(item.dotPlayState, 'running', `${id} expanded card corner status dot is running`)
      assert.equal(item.dotWidth, 9, `${id} expanded card 32px avatar keeps 9px status dot`)
      assert.equal(item.dotHeight, 9, `${id} expanded card 32px avatar keeps 9px status dot`)
      assert.notEqual(item.dotBoxShadow, 'none', `${id} expanded card status dot keeps contrast separation halo`)
      assert.equal(item.dotInsideRow, true, `${id} expanded card status dot (with halo) is strictly unclipped inside .kode-bot-row`)
      assert.equal(item.dotOnAvatarCorner, true, `${id} expanded card status dot seats cleanly on bottom-right avatar rim`)
    }
    assert.equal(cardAvatarAudit['delegating'].dotDisplay, 'grid', 'delegating dot keeps double-core grid layout')
    assert.ok(cardAvatarAudit['delegating'].dotBeforeWidth >= 2, 'delegating dot keeps inner core badge')
    assert.equal(cardAvatarAudit['delegating'].dotBeforeAnim, 'kode-avatar-core-pulse', 'delegating dot inner core enables Plan A pulse inside expanded card')
    assert.equal(cardAvatarAudit['delegating'].dotBeforeDuration, '2.6s', 'delegating dot inner core keeps 2.6s pulse cadence')
    assert.equal(cardAvatarAudit['delegating'].dotBeforePlayState, 'running', 'delegating dot inner core is running')
    assert.match(cardAvatarAudit['awaiting-sel'].dotBoxShadow, /inset/, 'awaiting dot preserves hollow amber ring cue')
    assert.notEqual(cardAvatarAudit['running-sel'].dotBg, cardAvatarAudit['done'].dotBg, 'running (blue) and done (green) dots keep distinct colors')

    // 2c. Workspace status dots, collapsed partner activity dots, and .kode-motion-paused guard
    const sidebarDotAudit = await evalJs(`(() => {
      const read = (sel, pseudo) => {
        const el = document.querySelector(sel);
        const cs = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
        return { anim: cs.animationName, dur: cs.animationDuration, playState: cs.animationPlayState, opacity: parseFloat(cs.opacity) };
      };
      return {
        wsOngoing: read('#ws-dot-ongoing'),
        wsAwaiting: read('#ws-dot-awaiting'),
        wsDone: read('#ws-dot-done'),
        botsOngoing: read('#bots-dot-ongoing'),
        botsDelegating: read('#bots-dot-delegating'),
        botsAwaiting: read('#bots-dot-awaiting'),
        botsDone: read('#bots-dot-done'),
        pausedCardDot: read('#card-av-paused-del > .kode-agent-avatar-dot'),
        pausedCardDotBefore: read('#card-av-paused-del > .kode-agent-avatar-dot', '::before'),
        pausedRing: read('#line-paused-del > .kode-bot-work-ring'),
        pausedRingBefore: read('#line-paused-del > .kode-bot-work-ring', '::before'),
        pausedRingAfter: read('#line-paused-del > .kode-bot-work-ring', '::after'),
        pausedWashAfter: read('#line-paused-del > .kode-bot-work-wash', '::after'),
        pausedGhost: read('#line-paused-del', '::before'),
        pausedArrow: read('#line-paused-del', '::after'),
        pausedWsDone: read('#paused-ws-done'),
        pausedBotsDel: read('#paused-bots-del'),
      };
    })()`)
    assert.equal(sidebarDotAudit.wsOngoing.anim, 'kode-workspace-status-pulse')
    assert.equal(sidebarDotAudit.wsAwaiting.anim, 'kode-beacon-double-dot')
    assert.equal(sidebarDotAudit.wsAwaiting.dur, '2s')
    assert.equal(sidebarDotAudit.wsDone.anim, 'kode-serene-twinkle-dot')
    assert.equal(sidebarDotAudit.wsDone.dur, '3.6s')
    assert.equal(sidebarDotAudit.botsOngoing.anim, 'kode-workspace-status-pulse')
    assert.equal(sidebarDotAudit.botsDelegating.anim, 'kode-workspace-delegating-calm')
    assert.equal(sidebarDotAudit.botsAwaiting.anim, 'kode-beacon-double-dot')
    assert.equal(sidebarDotAudit.botsDone.anim, 'kode-serene-twinkle-dot')
    for (const k of ['pausedCardDot', 'pausedCardDotBefore', 'pausedRing', 'pausedRingBefore', 'pausedRingAfter', 'pausedWashAfter', 'pausedGhost', 'pausedArrow', 'pausedWsDone', 'pausedBotsDel']) {
      assert.equal(sidebarDotAudit[k].playState, 'paused', `.kode-motion-paused pauses ${k}`)
    }

    // 3. Avatar sizing & non-clipping check (rail + 16px, 18px compact, 20px, 32px, 72px)
    const avatarAudit = await evalJs(`(() => {
      const ids = ['rail-av-run', 'rail-av-del', 'rail-av-await', 'rail-av-done', 'compact-rail-av-run', 'av-16-run', 'av-18-del-compact', 'av-20-done', 'av-32-await', 'av-72-del'];
      return Object.fromEntries(ids.map(id => {
        const av = document.getElementById(id);
        const face = av.querySelector('.kode-agent-avatar-face');
        const dot = av.querySelector('.kode-agent-avatar-dot');
        const ar = av.getBoundingClientRect();
        const fr = face.getBoundingClientRect();
        const dr = dot.getBoundingClientRect();
        const fcs = getComputedStyle(face);
        return [id, {
          avOverflow: getComputedStyle(av).overflow,
          faceDisplay: fcs.display,
          dotWidth: dr.width,
          dotHeight: dr.height,
          faceSurroundsArt: fr.left < ar.left && fr.top < ar.top && fr.right > ar.right && fr.bottom > ar.bottom,
          hasNotchMask: (fcs.maskImage || fcs.webkitMaskImage || '').includes('radial-gradient'),
          awaitingDashed: fcs.borderTopStyle,
        }];
      }));
    })()`)

    for (const id of ['rail-av-run', 'rail-av-del', 'rail-av-await', 'rail-av-done', 'compact-rail-av-run', 'av-16-run', 'av-18-del-compact', 'av-20-done', 'av-32-await', 'av-72-del']) {
      const a = avatarAudit[id]
      assert.equal(a.avOverflow, 'visible', `${id} avatar must not clip its outer ring or status dot`)
      assert.notEqual(a.faceDisplay, 'none', `${id} non-card avatar preserves visible face ring`)
      assert.ok(a.dotWidth >= 7 && a.dotHeight >= 7, `${id} corner status dot stays crisp and unclipped`)
      assert.equal(a.faceSurroundsArt, true, `${id} face ring sits strictly outside art`)
      assert.equal(a.hasNotchMask, true, `${id} face ring carries radial notch mask for corner dot`)
    }
    assert.equal(avatarAudit['av-32-await'].awaitingDashed, 'dashed', 'awaiting avatar preserves dashed stroke cue')
    assert.equal(avatarAudit['rail-av-await'].awaitingDashed, 'dashed', 'rail awaiting avatar preserves dashed stroke cue')

    // 4. Reduced-motion static degradation check (toggle reduce -> verify -> restore no-preference)
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedAudit = await evalJs(`(() => ({
      cardRunningDotAnim: getComputedStyle(document.querySelector('#card-av-running-sel > .kode-agent-avatar-dot')).animationName,
      cardDelegatingDotAnim: getComputedStyle(document.querySelector('#card-av-delegating > .kode-agent-avatar-dot')).animationName,
      cardDelegatingDotBeforeAnim: getComputedStyle(document.querySelector('#card-av-delegating > .kode-agent-avatar-dot'), '::before').animationName,
      cardAwaitingDotAnim: getComputedStyle(document.querySelector('#card-av-awaiting-sel > .kode-agent-avatar-dot')).animationName,
      cardDoneDotAnim: getComputedStyle(document.querySelector('#card-av-done > .kode-agent-avatar-dot')).animationName,
      wsAwaitingAnim: getComputedStyle(document.getElementById('ws-dot-awaiting')).animationName,
      wsDoneAnim: getComputedStyle(document.getElementById('ws-dot-done')).animationName,
      wsDoneOpacity: parseFloat(getComputedStyle(document.getElementById('ws-dot-done')).opacity),
      botsDoneAnim: getComputedStyle(document.getElementById('bots-dot-done')).animationName,
      botsDoneOpacity: parseFloat(getComputedStyle(document.getElementById('bots-dot-done')).opacity),
      avRunningBeforeAnim: getComputedStyle(document.querySelector('#av-16-run > .kode-agent-avatar-face'), '::before').animationName,
      avDelegatingBeforeAnim: getComputedStyle(document.querySelector('#av-72-del > .kode-agent-avatar-face'), '::before').animationName,
      avAwaitingFaceAnim: getComputedStyle(document.querySelector('#av-32-await > .kode-agent-avatar-face')).animationName,
      avAwaitingDotAnim: getComputedStyle(document.querySelector('#av-32-await > .kode-agent-avatar-dot')).animationName,
      avDoneBeforeAnim: getComputedStyle(document.querySelector('#av-20-done > .kode-agent-avatar-face'), '::before').animationName,
      avDoneDotAnim: getComputedStyle(document.querySelector('#av-20-done > .kode-agent-avatar-dot')).animationName,
      ringBeforeAnim: getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-work-ring'), '::before').animationName,
      ringAfterAnim: getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-work-ring'), '::after').animationName,
      ringAnim: getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-work-ring')).animationName,
      washAfterAnim: getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-work-wash'), '::after').animationName,
      washAfterOpacity: parseFloat(getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-work-wash'), '::after').opacity),
      arrowAnim: getComputedStyle(document.querySelector('#line-running-sel'), '::after').animationName,
      ghostAnim: getComputedStyle(document.querySelector('#line-running-sel'), '::before').animationName,
      ghostOpacity: parseFloat(getComputedStyle(document.querySelector('#line-running-sel'), '::before').opacity),
      cardFaceAnim: getComputedStyle(document.querySelector('#card-av-running-sel > .kode-agent-avatar-face')).animationName,
      cardFaceBeforeAnim: getComputedStyle(document.querySelector('#card-av-running-sel > .kode-agent-avatar-face'), '::before').animationName,
    }))()`)
    for (const k of [
      'cardRunningDotAnim', 'cardDelegatingDotAnim', 'cardDelegatingDotBeforeAnim', 'cardAwaitingDotAnim', 'cardDoneDotAnim',
      'wsAwaitingAnim', 'wsDoneAnim', 'botsDoneAnim', 'ringBeforeAnim', 'ringAfterAnim', 'ringAnim', 'washAfterAnim',
      'arrowAnim', 'ghostAnim', 'cardFaceAnim', 'cardFaceBeforeAnim',
      'avRunningBeforeAnim', 'avDelegatingBeforeAnim', 'avAwaitingFaceAnim', 'avAwaitingDotAnim', 'avDoneBeforeAnim', 'avDoneDotAnim',
    ]) {
      assert.equal(reducedAudit[k], 'none', `prefers-reduced-motion stops ${k}`)
    }
    assert.ok(Math.abs(reducedAudit.washAfterOpacity - 0.78) < 0.02, 'reduced-motion holds center glow calmly at 0.78 opacity')
    assert.equal(reducedAudit.ghostOpacity, 0, 'prefers-reduced-motion hides the ghost arrow')
    assert.ok(Math.abs(reducedAudit.wsDoneOpacity - 0.85) < 0.02, 'reduced-motion keeps static workspace done dot at 0.85 opacity')
    assert.ok(Math.abs(reducedAudit.botsDoneOpacity - 0.85) < 0.02, 'reduced-motion keeps static collapsed-partner done dot at 0.85 opacity')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    // 4b. Plan B pixel-level symmetry (left==right, top==bottom, center brighter/richer than corners) on plain working cards
    await evalJs(`(() => {
      document.body.setAttribute('data-ds-dark-theme', 'true');
      const rack = document.createElement('div');
      rack.id = 'symmetry-rack';
      rack.style.cssText = 'position:fixed;left:420px;top:24px;width:220px;display:flex;flex-direction:column;gap:12px;';
      rack.innerHTML = ['running', 'delegating'].map(st => \`
        <div class="kode-bot-line" id="sym-\${st}" data-bot-state="\${st}">
          <div class="kode-bot-row kode-bot-item" style="background:#16181d"></div>
          <div class="kode-bot-work-wash" aria-hidden="true"></div>
          <div class="kode-bot-work-ring" aria-hidden="true"></div>
        </div>\`).join('');
      const stEl = document.createElement('style');
      stEl.id = 'symmetry-freeze';
      stEl.textContent = '#symmetry-rack .kode-bot-work-wash::after{animation-delay:-1600ms!important;animation-play-state:paused!important}#symmetry-rack .kode-bot-work-ring::before,#symmetry-rack .kode-bot-work-ring::after{animation-delay:-650ms!important;animation-play-state:paused!important}';
      document.head.append(stEl);
      document.body.append(rack);
    })()`)
    await new Promise(r => setTimeout(r, 80))
    const { data: symPng } = await cdp('Page.captureScreenshot', { format: 'png' })
    const symAudit = await cdp('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      expression: `(async () => {
        const img = new Image();
        img.src = 'data:image/png;base64,${symPng}';
        await new Promise(res => { img.onload = res; });
        const c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const dpr = window.devicePixelRatio || 1;
        const px = (x, y) => {
          const d = ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data;
          return { r: d[0], g: d[1], b: d[2], lum: 0.2126 * d[0] + 0.7152 * d[1] + 0.0722 * d[2] };
        };
        const out = {};
        for (const st of ['running', 'delegating']) {
          const r = document.getElementById('sym-' + st).getBoundingClientRect();
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          out[st] = {
            center: px(cx, cy),
            left: px(cx - 44, cy),
            right: px(cx + 44, cy),
            top: px(cx, cy - 12),
            bottom: px(cx, cy + 12),
            cornerTL: px(r.left + 10, r.top + 8),
            cornerBR: px(r.right - 10, r.bottom - 8),
          };
        }
        document.getElementById('symmetry-rack')?.remove();
        document.getElementById('symmetry-freeze')?.remove();
        return out;
      })()`,
    })
    assert.equal(symAudit.exceptionDetails, undefined, JSON.stringify(symAudit.exceptionDetails))
    for (const st of ['running', 'delegating']) {
      const s = symAudit.result.value[st]
      assert.ok(Math.abs(s.left.lum - s.right.lum) <= 1.5, `${st} Plan B glow is left-right symmetric (${s.left.lum.toFixed(2)} vs ${s.right.lum.toFixed(2)})`)
      assert.ok(Math.abs(s.top.lum - s.bottom.lum) <= 1.5, `${st} Plan B glow is top-bottom symmetric (${s.top.lum.toFixed(2)} vs ${s.bottom.lum.toFixed(2)})`)
      assert.ok(Math.abs(s.cornerTL.lum - s.cornerBR.lum) <= 1.0, `${st} Plan B corners match symmetrically`)
      assert.ok(s.center.lum - s.cornerTL.lum >= 8, `${st} Plan B center glow is visibly richer than corners (${s.center.lum.toFixed(2)} vs ${s.cornerTL.lum.toFixed(2)})`)
      if (st === 'running') {
        assert.ok(s.center.b > s.center.g && s.center.g > s.center.r, `running center glow is Cobalt Blue (${JSON.stringify(s.center)})`)
      } else {
        assert.ok(s.center.b > s.center.r && s.center.r > s.center.g, `delegating center glow is Iris Violet (${JSON.stringify(s.center)})`)
      }
    }

    // Keyboard focus sits just outside the card.
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 })
    const focusAudit = await evalJs(`(() => {
      const active = document.activeElement;
      const line = document.getElementById('line-running-sel');
      const cs = getComputedStyle(line);
      return { activeId: active?.id, outlineOffset: parseFloat(cs.outlineOffset) || 0, outlineStyle: cs.outlineStyle };
    })()`)
    assert.equal(focusAudit.activeId, 'open-running-sel', 'Tab focuses the first partner card trigger')
    assert.equal(focusAudit.outlineStyle, 'solid', 'keyboard focus renders a visible focus ring')
    assert.equal(focusAudit.outlineOffset, 1)

    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedTransition = await evalJs(`(() => ({
      line: getComputedStyle(document.getElementById('line-running-sel')).transitionProperty,
      row: getComputedStyle(document.getElementById('row-running-sel')).transitionProperty,
      transform: getComputedStyle(document.getElementById('line-running-sel')).transform,
    }))()`)
    assert.equal(reducedTransition.line, 'none', 'prefers-reduced-motion disables .kode-bot-line transitions')
    assert.equal(reducedTransition.row, 'none', 'prefers-reduced-motion disables .kode-bot-row transitions')
    assert.equal(reducedTransition.transform, 'matrix(1, 0, 0, 1, 4, 0)', 'selected card keeps static 4px tab offset under reduced motion')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
