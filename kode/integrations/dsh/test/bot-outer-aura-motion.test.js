import { headlessArgs, resolveChrome } from './headless-chrome.js'
/** Scheme 1 sidebar partner card outer hollow aura + orthogonal selected bar + unified fluid starlight avatar motion. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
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

test('BotsNest mounts Scheme 1 outer aura DOM, data-bot-state, data-selected, and syncs BotAvatar status', () => {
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
  assert.deepEqual(lines.map(n => n.props['data-bot-state']), ['awaiting', 'delegating', 'running', 'done', 'idle'])
  assert.equal(lines[2].props['data-selected'], 'true', 'running selected card carries both data-bot-state=running and data-selected=true')
  assert.equal(lines[0].props['data-selected'], undefined)

  for (const [idx, expectedState] of ['awaiting', 'delegating', 'running', 'done', 'idle'].entries()) {
    const line = lines[idx]
    assert.equal(line.children[0].props.className, 'kode-bot-aura-glow')
    assert.equal(line.children[0].props['aria-hidden'], true)
    assert.equal(line.children[0].children[0].props.className, 'kode-bot-outer-aura')
    const botAvatar = findAll(line, n => n.type === env.scope.BotAvatar)[0]
    assert.equal(botAvatar.props.status, expectedState, 'BotAvatar status stays locked to card data-bot-state')
  }
})

test('unified CSS declares v6 C1 180° point-symmetric card counter-flow, GPU point-symmetric avatar spin, hollow mask-composite rings, orthogonal selected Chrome bar, and untouched Plan A awaiting/done stationary beacon/twinkle', () => {
  assert.doesNotMatch(stylesSource, /@property --kode-aura-angle|kode-aura-orbit-|kode-aura-breathe-/, 'removes main-thread @property angle repaints and legacy cubic-bezier/ease-in-out orbits')
  assert.match(stylesSource, /\.kode-bot-line\{overflow:visible;border-radius:var\(--dsw-radius-md,8px\);corner-shape:round;transition:transform 150ms cubic-bezier\(\.2,\.8,\.2,1\)\}/)
  assert.match(stylesSource, /\.kode-bot-outer-aura\{position:absolute;inset:-2\.5px;border-radius:calc\(var\(--dsw-radius-md,8px\) \+ 2\.5px\);corner-shape:round;padding:1\.75px;overflow:hidden;contain:paint;isolation:isolate;pointer-events:none;-webkit-mask:linear-gradient\(#000 0 0\) content-box,linear-gradient\(#000 0 0\);-webkit-mask-composite:xor;mask:linear-gradient\(#000 0 0\) content-box,linear-gradient\(#000 0 0\);mask-composite:exclude;/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-aura-glow\{[^}]*filter:\s*drop-shadow/, 'removes per-frame filter:drop-shadow rasterization on continuous aura animations')
  // v6 C1 working states: 17-stop gamma=0.65 flattened-sine dual-half GPU translate3d counter-flow + rotate(180deg) + GPU soft wash, and 33-stop 180° point-symmetric GPU avatar spin
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=running\]\{[^}]*--kode-aura-stream:linear-gradient\(90deg,rgba\(59,113,232,0\.369\) 0\.0%,[^}]*rgba\(137,180,251,0\.980\) 50\.0%,[^}]*rgba\(59,113,232,0\.369\) 100\.0%\);--kode-aura-wash:/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-bot-state=running\]\{[^}]*--kode-aura-stream:linear-gradient\(90deg,rgba\(85,150,255,0\.369\) 0\.0%,[^}]*rgba\(172,211,255,0\.980\) 50\.0%,[^}]*rgba\(85,150,255,0\.369\) 100\.0%\);--kode-aura-wash:/)
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=delegating\]\{[^}]*--kode-aura-stream:linear-gradient\(90deg,rgba\(124,58,237,0\.369\) 0\.0%,[^}]*rgba\(178,144,250,0\.980\) 50\.0%,[^}]*rgba\(124,58,237,0\.369\) 100\.0%\);--kode-aura-wash:/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-bot-state=delegating\]\{[^}]*--kode-aura-stream:linear-gradient\(90deg,rgba\(167,139,250,0\.369\) 0\.0%,[^}]*rgba\(213,200,254,0\.980\) 50\.0%,[^}]*rgba\(167,139,250,0\.369\) 100\.0%\);--kode-aura-wash:/)
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\)>\.kode-bot-aura-glow::before\{[^}]*background-image:var\(--kode-aura-wash\);will-change:transform,opacity;animation:kode-aura-wash-260 2600ms linear infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-outer-aura::before,\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-outer-aura::after\{[^}]*inset:0 -260px;[^}]*background-image:var\(--kode-aura-stream\);background-size:260px 100%;background-position:64px 0;background-repeat:repeat-x;--kode-half-feather:linear-gradient\(to bottom,#000 0%,#000 34%,rgba\(0,0,0,\.72\) 50%,rgba\(0,0,0,\.24\) 62%,transparent 74%\);[^}]*will-change:transform;animation:kode-aura-stream-260 2600ms linear infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-outer-aura::after\{transform:rotate\(180deg\);animation-name:kode-aura-stream-260-rev\}/)
  assert.match(stylesSource, /\.kode-agent-avatar:is\(\[data-avatar-state=running\],\[data-avatar-state=delegating\]\)>\.kode-agent-avatar-face::before\{background:var\(--kode-avatar-conic\);will-change:transform;animation:kode-aura-gpu-spin 2990ms linear infinite\}/)
  assert.match(stylesSource, /@keyframes kode-aura-stream-260\{from\{transform:translate3d\(0,0,0\)\}to\{transform:translate3d\(260px,0,0\)\}\}/)
  assert.match(stylesSource, /@keyframes kode-aura-stream-260-rev\{from\{transform:rotate\(180deg\) translate3d\(0,0,0\)\}to\{transform:rotate\(180deg\) translate3d\(260px,0,0\)\}\}/)
  assert.match(stylesSource, /@keyframes kode-aura-wash-260\{0%\{transform:translate3d\(0%,0,0\);opacity:0\}15%\{opacity:1\}85%\{opacity:1\}100%\{transform:translate3d\(100%,0,0\);opacity:0\}\}/)
  assert.doesNotMatch(stylesSource, /@keyframes kode-aura-[^{]*\{[^}]*background-position/, 'no aura keyframe animates background-position on the main thread')
  assert.match(stylesSource, /@keyframes kode-aura-gpu-spin\{from\{transform:rotate\(35deg\) translateZ\(0\)\}to\{transform:rotate\(395deg\) translateZ\(0\)\}\}/)
  // Plan A awaiting: stationary pill-dashed frame + warm echo + 2.0s asymmetric double-beat beacon, ZERO orbit
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=awaiting\] \.kode-bot-outer-aura\{[^}]*stroke-linecap='round'[^}]*stroke-dasharray='7 5\.5'[^}]*animation:kode-beacon-double 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=awaiting\]>\.kode-bot-aura-glow::before\{[^}]*animation:kode-beacon-glow-echo 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face\{border-color:var\(--kode-avatar-ring\);animation:kode-beacon-double 2000ms ease-in-out infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-dot\{[^}]*animation:kode-beacon-double-dot 2000ms ease-in-out infinite\}/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-line\[data-bot-state=awaiting\] \.kode-bot-outer-aura\{[^}]*(?:orbit|--kode-aura-angle)/)
  assert.doesNotMatch(stylesSource, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face::before/)
  // Plan A done: stationary full emerald specular rim + 3.6s serene firefly twinkle, ZERO orbit
  assert.match(stylesSource, /\.kode-bot-line\[data-bot-state=done\] \.kode-bot-outer-aura\{[^}]*linear-gradient\(145deg,[^}]*animation:kode-serene-twinkle 3600ms cubic-bezier\(\.45,\.05,\.55,\.95\) infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-face::before\{[^}]*linear-gradient\(145deg,[^}]*animation:kode-serene-twinkle 3600ms cubic-bezier\(\.45,\.05,\.55,\.95\) infinite\}/)
  assert.match(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-dot\{animation:kode-serene-twinkle-dot 3600ms ease-in-out infinite\}/)
  assert.doesNotMatch(stylesSource, /kode-aura-orbit-serene/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-line\[data-bot-state=done\] \.kode-bot-outer-aura\{[^}]*(?:orbit|--kode-aura-angle)/)
  assert.doesNotMatch(stylesSource, /\.kode-agent-avatar\[data-avatar-state=done\]>\.kode-agent-avatar-face::before\{[^}]*(?:orbit|--kode-aura-angle)/)
  // Proposal C + A2 floating micro-protruding card + 3px stepped right edge + 20×4.5px rounded-tip SVG caret with dual-layer GPU combo motion + full 360° closed outer aura + light depth-of-field recession (Proposal A completely removed)
  assert.doesNotMatch(stylesSource, /--kode-tab-bg|--kode-bot-tab-bridge|radial-gradient\(circle at 0 (?:0|100%),transparent 7\.75px|80%,rgba\(0,0,0,\.12\) 96%,transparent 100%|\.kode-bot-line\[data-selected=true\] \.kode-bot-outer-aura\{right:0/, 'Proposal A tab bridge, concave ears, black-fog fade, and open-right C-ring are completely removed')
  assert.match(stylesSource, /\.kode-bots-section\.is-solo \.kode-bots-section-body\{[^}]*margin-right:calc\(2px - var\(--dsh-sidebar-inline-padding,8px\)\);[^}]*overflow-x:hidden;overflow-y:auto;scrollbar-gutter:stable\}/)
  assert.match(stylesSource, /\.kode-bots-list\.is-sections\{padding:6px 16px 10px 4px\}/)
  assert.match(stylesSource, /\.kode-bot-line\{overflow:visible;border-radius:var\(--dsw-radius-md,8px\);corner-shape:round;transition:transform 150ms cubic-bezier\(\.2,\.8,\.2,1\)\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]\{--kode-bot-chrome-bar:#182235;[^}]*--kode-bot-pointer-main:url\("data:image\/svg\+xml,[^"]*viewBox='-1 -1 7 22'[^"]*fill='%23182235'[^"]*stroke='%23fff'[^"]*paint-order='stroke fill'[^"]*"\);--kode-bot-pointer-ghost:url\("data:image\/svg\+xml,[^"]*viewBox='0 0 5 20'[^"]*fill='%23283854'[^"]*"\);z-index:4;transform:translate3d\(4px,0,0\)\}/)
  assert.match(stylesSource, /body\[data-ds-dark-theme\] \.kode-bot-line\[data-selected=true\]\{--kode-bot-chrome-bar:#eef2fa;[^}]*--kode-bot-pointer-main:url\("data:image\/svg\+xml,[^"]*viewBox='-1 -1 7 22'[^"]*fill='%23eef2fa'[^"]*stroke='%230e1118'[^"]*paint-order='stroke fill'[^"]*"\);--kode-bot-pointer-ghost:url\("data:image\/svg\+xml,[^"]*viewBox='0 0 5 20'[^"]*fill='%23dbe6ff'[^"]*"\)\}/)
  assert.match(stylesSource, /\.kode-bot-row\.is-selected::after\{content:"";position:absolute;right:0;top:0;bottom:0;width:3px;z-index:4;background:var\(--kode-bot-chrome-bar,#182235\);box-shadow:-1px 0 0 var\(--kode-bot-chrome-outline,rgba\(255,255,255,\.94\)\);pointer-events:none\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]::before\{content:"";position:absolute;left:calc\(100% \+ 3\.75px\);top:50%;width:5px;height:20px;background:var\(--kode-bot-pointer-ghost\) 0 0\/100% 100% no-repeat;opacity:0;transform:translate3d\(0,-50%,0\);will-change:transform,opacity;animation:kode-bot-pointer-ghost 2200ms cubic-bezier\(\.28,\.08,\.28,1\) infinite;pointer-events:none;z-index:5\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]::after\{content:"";position:absolute;left:calc\(100% \+ 2\.75px\);top:50%;width:7px;height:22px;background:var\(--kode-bot-pointer-main\) 0 0\/100% 100% no-repeat;transform:translate3d\(0,-50%,0\);will-change:transform;animation:kode-bot-pointer-main 2200ms cubic-bezier\(\.42,\.04,\.32,1\) infinite;pointer-events:none;z-index:6\}/)
  assert.doesNotMatch(stylesSource, /\.kode-bot-line\[data-selected=true\]::(?:before|after)\{[^}]*filter:\s*drop-shadow/, 'A2 SVG caret never uses per-frame filter:drop-shadow')
  assert.match(stylesSource, /@keyframes kode-bot-pointer-main\{0%,18%,100%\{transform:translate3d\(0,-50%,0\)\}46%,56%\{transform:translate3d\(1\.75px,-50%,0\)\}\}/)
  assert.match(stylesSource, /@keyframes kode-bot-pointer-ghost\{0%,14%\{transform:translate3d\(0,-50%,0\) scaleY\(\.96\);opacity:0\}38%\{transform:translate3d\(1\.3px,-50%,0\) scaleY\(1\);opacity:\.38\}78%,100%\{transform:translate3d\(3px,-50%,0\) scaleY\(1\.03\);opacity:0\}\}/)
  assert.match(stylesSource, /\.kode-motion-paused \.kode-bot-line\[data-selected=true\]::before,\.kode-motion-paused \.kode-bot-line\[data-selected=true\]::after\{animation-play-state:paused !important\}/)
  assert.match(stylesSource, /@media\(prefers-reduced-motion:reduce\)\{\.kode-bot-line\[data-selected=true\]::before,\.kode-bot-line\[data-selected=true\]::after\{animation:none !important;will-change:auto\}\.kode-bot-line\[data-selected=true\]::before\{opacity:0 !important\}\}/)
  assert.match(stylesSource, /\.kode-bot-line\[data-selected=true\]>\.kode-bot-gear\{right:9px\}/)
  assert.match(stylesSource, /\.kode-bot-item\.has-banner\.is-image\.is-selected::before\{opacity:\.9;filter:brightness\(1\.04\) saturate\(1\.06\)\}/)
  assert.match(stylesSource, /\.kode-bots-list\.is-sections \.kode-bot-item\.has-banner\.is-image:not\(\.is-selected\)::before\{opacity:\.42\}/)
  assert.match(stylesSource, /@media\(prefers-reduced-motion:reduce\)\{\.kode-bot-line,\.kode-bot-row,\.kode-bot-item\.has-banner\.is-image::before,\.kode-bots-list\.is-sections \.kode-bot-line \.kode-agent-avatar-art\{transition:none\}\}/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-face\{display:none;animation:none\}/)
  assert.match(stylesSource, /\.kode-bot-row \.kode-bot-avatar-frame \.kode-agent-avatar>\.kode-agent-avatar-face::before\{content:none;animation:none\}/)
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
  assert.match(stylesSource, /\.kode-bot-line:has\(>\.kode-bot-row>\.kode-bot-open:focus-visible\)\{[^}]*outline-offset:4px\}/)
  // Motion-paused and reduced-motion pause/halt C1 dual-half layers and GPU avatar spin while preserving awaiting/done stationary rules.
  assert.match(stylesSource, /\.kode-motion-paused \.kode-bot-outer-aura,\.kode-motion-paused \.kode-bot-outer-aura::before,\.kode-motion-paused \.kode-bot-outer-aura::after,\.kode-motion-paused \.kode-bot-aura-glow::before\{animation-play-state:paused !important\}/)
  assert.match(stylesSource, /@media\(prefers-reduced-motion:reduce\)\{\.kode-bot-outer-aura,\.kode-bot-outer-aura::before,\.kode-bot-outer-aura::after,\.kode-bot-aura-glow::before\{animation:none !important;transition:none\}\.kode-bot-line:is\(\[data-bot-state=running\],\[data-bot-state=delegating\]\) \.kode-bot-outer-aura\{opacity:\.95\}\.kode-bot-line\[data-bot-state=awaiting\] \.kode-bot-outer-aura\{opacity:\.92\}\.kode-bot-line\[data-bot-state=awaiting\]>\.kode-bot-aura-glow::before\{opacity:\.16\}\.kode-bot-line\[data-bot-state=done\] \.kode-bot-outer-aura\{opacity:\.78\}\}/)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: Plan A outer aura has 0px background occlusion, orbits only running/delegating while awaiting/done stay strictly stationary (opacity-only pulse/twinkle), coexists with selected Chrome bar, handles reduced-motion, and keeps 16px-72px avatar dots unclipped', { skip: !CHROME_PATH }, async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-dsh-aura-audit-'))
  const chrome = spawn(CHROME_PATH, [
    ...headlessArgs,
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let ws
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) { clearTimeout(timeout); resolve(match[1]) }
      })
      chrome.on('exit', code => { clearTimeout(timeout); reject(new Error(`Chrome exited early (${code}): ${stderr}`)) })
    })

    const port = new URL(wsUrl).port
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 760, deviceScaleFactor: 2, mobile: false })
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
        <div class="kode-bot-aura-glow" aria-hidden="true"><div class="kode-bot-outer-aura" id="aura-${id}"></div></div>
        <div class="kode-bot-row kode-bot-item has-banner is-gradient${selected ? ' is-selected' : ''}" id="row-${id}" style="--kode-bot-banner-bg:linear-gradient(105deg,rgba(88,101,242,.22),rgba(168,85,247,.52))">
          <button type="button" class="kode-bot-open" id="open-${id}" aria-label="${id}"></button>
          <span class="kode-bot-avatar-frame">${avatarHtml(`card-av-${id}`, 32, state)}</span>
          <span class="kode-bot-meta">
            <span class="kode-bot-meta-top"><span class="kode-bot-name">${id}</span><span class="kode-bot-time">刚刚</span></span>
            <span class="kode-bot-meta-bottom"><span class="kode-bot-sub">${state}</span></span>
          </span>
        </div>
        <button type="button" class="kode-bot-gear" aria-label="settings">G</button>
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
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-focus-ring-color: #9bc0ff;
    --dsw-radius-md: 8px;
  }
  body { margin: 0; padding: 16px; background: #141518; color: #eef0f2; font-family: -apple-system, sans-serif; }
  .sidebar { width: 224px; padding: 8px; background: var(--dsw-specific-sidebar-fill); border-radius: 10px; }
  .avatar-rack { display: flex; align-items: center; gap: 22px; margin-top: 24px; padding: 16px; }
  ${css}
</style>
</head>
<body data-ds-dark-theme="true">
  <div class="sidebar">
    <div class="kode-bots-list is-sections">
      ${cardHtml('running-sel', 'running', true)}
      ${cardHtml('delegating', 'delegating', false)}
      ${cardHtml('awaiting-sel', 'awaiting', true)}
      ${cardHtml('done', 'done', false)}
      ${cardHtml('idle-sel', 'idle', true)}
    </div>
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

    // 1. Box-model check: 0px occlusion of inner card background + overflow split + Proposal C floating micro-protrusion, 3px right stepped bar, external pointer triangle, and full 360° closed outer aura
    const boxAudit = await evalJs(`(() => {
      const ids = ['running-sel', 'delegating', 'awaiting-sel', 'done', 'idle-sel'];
      return Object.fromEntries(ids.map(id => {
        const line = document.getElementById('line-' + id);
        const row = document.getElementById('row-' + id);
        const aura = document.getElementById('aura-' + id);
        const lineCs = getComputedStyle(line);
        const rowCs = getComputedStyle(row);
        const auraCs = getComputedStyle(aura);
        const lineBeforeCs = getComputedStyle(line, '::before');
        const lineAfterCs = getComputedStyle(line, '::after');
        const rowAfterCs = getComputedStyle(row, '::after');
        const rr = row.getBoundingClientRect();
        const ar = aura.getBoundingClientRect();
        const pad = parseFloat(auraCs.paddingTop);
        // Inner edge of the hollow aura ring relative to card outer edge (positive means strictly OUTSIDE the card -> 0px occlusion!)
        const innerGapTop = rr.top - (ar.top + pad);
        const innerGapLeft = rr.left - (ar.left + pad);
        const innerGapRight = (ar.right - parseFloat(auraCs.paddingRight)) - rr.right;
        const innerGapBottom = (ar.bottom - pad) - rr.bottom;
        const hit = document.elementFromPoint(rr.left + 20, rr.top + rr.height / 2);
        return [id, {
          selected: line.dataset.selected === 'true',
          lineOverflow: lineCs.overflow,
          lineTransform: lineCs.transform,
          rowOverflow: rowCs.overflow,
          rowHeight: Math.round(rr.height * 10) / 10,
          rowBorderRightWidth: parseFloat(rowCs.borderRightWidth) || 0,
          rowBorderTopRightRadius: parseFloat(rowCs.borderTopRightRadius) || 0,
          rowBorderBottomRightRadius: parseFloat(rowCs.borderBottomRightRadius) || 0,
          rowBoxShadow: rowCs.boxShadow,
          rowAfterWidth: parseFloat(rowAfterCs.width) || 0,
          rowAfterRight: parseFloat(rowAfterCs.right),
          rowAfterPointer: rowAfterCs.pointerEvents,
          auraOpacity: parseFloat(auraCs.opacity),
          auraPointerEvents: auraCs.pointerEvents,
          auraPadRight: parseFloat(auraCs.paddingRight) || 0,
          innerGapTop, innerGapLeft, innerGapRight, innerGapBottom,
          rowWidth: Math.round(rr.width * 100) / 100,
          lineBeforeContent: lineBeforeCs.content,
          ghostLeft: parseFloat(lineBeforeCs.left),
          ghostWidth: parseFloat(lineBeforeCs.width) || 0,
          ghostHeight: parseFloat(lineBeforeCs.height) || 0,
          ghostBgImage: lineBeforeCs.backgroundImage,
          ghostFilter: lineBeforeCs.filter,
          ghostAnimName: lineBeforeCs.animationName,
          ghostAnimDur: lineBeforeCs.animationDuration,
          ghostPointer: lineBeforeCs.pointerEvents,
          notchContent: lineAfterCs.content,
          notchLeft: parseFloat(lineAfterCs.left),
          notchWidth: parseFloat(lineAfterCs.width) || 0,
          notchHeight: parseFloat(lineAfterCs.height) || 0,
          notchBgImage: lineAfterCs.backgroundImage,
          notchFilter: lineAfterCs.filter,
          notchAnimName: lineAfterCs.animationName,
          notchAnimDur: lineAfterCs.animationDuration,
          notchPointer: lineAfterCs.pointerEvents,
          hitOpen: hit?.id === 'open-' + id,
        }];
      }));
    })()`)

    for (const id of ['running-sel', 'delegating', 'awaiting-sel', 'done']) {
      const item = boxAudit[id]
      assert.equal(item.lineOverflow, 'visible', `${id} outer .kode-bot-line must keep overflow:visible`)
      assert.equal(item.rowOverflow, 'hidden', `${id} inner .kode-bot-row must clip wallpaper cleanly`)
      assert.ok(item.auraOpacity >= 0.3, `${id} outer aura is visible (opacity=${item.auraOpacity})`)
      assert.equal(item.auraPointerEvents, 'none')
      assert.ok(item.innerGapTop > 0.5 && item.innerGapLeft > 0.5 && item.innerGapRight > 0.5 && item.innerGapBottom > 0.5,
        `${id} full 360deg hollow ring sits strictly outside .kode-bot-row on all 4 sides (0px wallpaper occlusion): ${JSON.stringify(item)}`)
      assert.ok(Math.abs(item.auraPadRight - 1.75) < 0.05, `${id} keeps closed 360deg outer aura padding on right edge`)
      assert.equal(item.hitOpen, true, `${id} outer aura and right pointer notch do not intercept clicks on .kode-bot-open`)
    }
    assert.equal(boxAudit['idle-sel'].auraOpacity, 0, 'idle selected card has no status aura')
    assert.equal(boxAudit['running-sel'].rowHeight, boxAudit['delegating'].rowHeight, 'selected and unselected cards share identical layout height (0 vertical jitter)')
    for (const id of ['running-sel', 'awaiting-sel', 'idle-sel']) {
      const item = boxAudit[id]
      assert.equal(item.lineTransform, 'matrix(1, 0, 0, 1, 4, 0)', `${id} selected card protrudes +4px via integer-pixel GPU translate3d`)
      assert.ok(item.rowBorderRightWidth > 0, `${id} selected card keeps full 4-sided border`)
      assert.equal(item.rowBorderTopRightRadius, 8, `${id} selected card keeps full 8px top-right radius`)
      assert.equal(item.rowBorderBottomRightRadius, 8, `${id} selected card keeps full 8px bottom-right radius`)
      assert.notEqual(item.rowBoxShadow, 'none', `${id} selected card elevates with lift shadow`)
      assert.equal(item.rowAfterWidth, 3, `${id} renders 3px stepped right chrome bar`)
      assert.equal(item.rowAfterRight, 0, `${id} stepped bar sits flush on card right inner edge`)
      assert.equal(item.rowAfterPointer, 'none', `${id} stepped bar never steals pointer events`)
      assert.equal(item.lineBeforeContent, '""', `${id} renders A2 GPU ghost echo layer on ::before`)
      assert.ok(Math.abs(item.ghostLeft - (item.rowWidth + 3.75)) < 0.2, `${id} ghost layer sits 3.75px outside card right edge (${item.ghostLeft} vs ${item.rowWidth + 3.75})`)
      assert.equal(item.ghostWidth, 5, `${id} ghost layer width is 5px`)
      assert.equal(item.ghostHeight, 20, `${id} ghost layer height is 20px`)
      assert.match(item.ghostBgImage, /data:image\/svg\+xml/, `${id} ghost layer uses inline SVG data URI`)
      assert.equal(item.ghostFilter, 'none', `${id} ghost layer never uses filter:drop-shadow`)
      assert.equal(item.ghostAnimName, 'kode-bot-pointer-ghost', `${id} ghost layer runs combo echo animation`)
      assert.equal(item.ghostAnimDur, '2.2s', `${id} ghost layer uses 2.2s cadence`)
      assert.equal(item.ghostPointer, 'none', `${id} ghost layer never steals pointer events`)
      assert.equal(item.notchContent, '""', `${id} renders Proposal C A2 external SVG caret on ::after`)
      assert.ok(Math.abs(item.notchLeft - (item.rowWidth + 2.75)) < 0.2, `${id} main SVG caret (with 1px stroke pad) starts at +2.75px, clearing -2.5px outer aura (${item.notchLeft} vs ${item.rowWidth + 2.75})`)
      assert.equal(item.notchWidth, 7, `${id} main SVG caret box width is 7px (4.5px tip + 1px dual-tone stroke margin)`)
      assert.equal(item.notchHeight, 22, `${id} main SVG caret box height is 22px (20px body + 1px top/bottom stroke)`)
      assert.match(item.notchBgImage, /data:image\/svg\+xml/, `${id} main caret uses inline SVG data URI`)
      assert.equal(item.notchFilter, 'none', `${id} main caret never uses filter:drop-shadow`)
      assert.equal(item.notchAnimName, 'kode-bot-pointer-main', `${id} main caret runs combo breathing animation`)
      assert.equal(item.notchAnimDur, '2.2s', `${id} main caret uses 2.2s cadence`)
      assert.equal(item.notchPointer, 'none', `${id} main caret never steals pointer events`)
    }
    assert.equal(boxAudit['delegating'].lineTransform, 'none', 'unselected card stays at x=0')
    assert.equal(boxAudit['delegating'].lineBeforeContent, 'none', 'unselected card renders no ghost echo layer')
    assert.equal(boxAudit['delegating'].notchContent, 'none', 'unselected card renders no external SVG caret')

    // 2. v6 C1 + Plan A lifecycle motion audit:
    //    - working partner cards (running, delegating) stream ::before (top L->R) & ::after (rotate(180deg) bottom R->L) via kode-aura-stream-260 + soft wash
    //    - working circular avatars spin ::before on GPU compositor via kode-aura-gpu-spin while parent face notch mask stays stationary
    //    - awaiting & done remain strictly stationary (opacity-only 2.0s beacon / 3.6s firefly twinkle, 0px layout shift)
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
        cardRunningBefore: read(document.getElementById('aura-running-sel'), '::before'),
        cardRunningAfter: read(document.getElementById('aura-running-sel'), '::after'),
        cardRunningWash: read(document.querySelector('#line-running-sel > .kode-bot-aura-glow'), '::before'),
        cardDelegatingBefore: read(document.getElementById('aura-delegating'), '::before'),
        cardDelegatingAfter: read(document.getElementById('aura-delegating'), '::after'),
        cardDelegatingWash: read(document.querySelector('#line-delegating > .kode-bot-aura-glow'), '::before'),
        cardAwaiting: read(document.getElementById('aura-awaiting-sel')),
        cardAwaitingEcho: read(document.querySelector('#line-awaiting-sel > .kode-bot-aura-glow'), '::before'),
        cardDone: read(document.getElementById('aura-done')),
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

    // C1 partner cards: ::before (top half) and ::after (rotate(180deg) bottom half) stream counter-directionally on GPU transform at 2.6s linear
    for (const prefix of ['cardRunning', 'cardDelegating']) {
      const top = m0[`${prefix}Before`]
      const bot = m0[`${prefix}After`]
      const wash = m0[`${prefix}Wash`]
      assert.equal(top.animationName, 'kode-aura-stream-260')
      assert.equal(bot.animationName, 'kode-aura-stream-260-rev')
      assert.equal(top.animationDuration, '2.6s')
      assert.equal(bot.animationDuration, '2.6s')
      assert.equal(top.animationTiming, 'linear')
      assert.match(top.transform, /^matrix\(1, 0, 0, 1,/, `${prefix}Before top half translates horizontally without rotation (${top.transform})`)
      assert.match(bot.transform, /^matrix\(-1,/, `${prefix}After bottom half rotates 180deg for point-symmetric counter-flow (${bot.transform})`)
      assert.notEqual(m0[`${prefix}Before`].transform, m3[`${prefix}Before`].transform, `${prefix}Before GPU transform streams across frames`)
      assert.notEqual(m0[`${prefix}After`].transform, m3[`${prefix}After`].transform, `${prefix}After GPU transform streams across frames`)
      assert.equal(m0[`${prefix}Before`].bgPos, m3[`${prefix}Before`].bgPos, `${prefix}Before background-position stays static (no paint thrash)`)
      assert.equal(m0[`${prefix}After`].bgPos, m3[`${prefix}After`].bgPos, `${prefix}After background-position stays static (no paint thrash)`)
      assert.equal(wash.animationName, 'kode-aura-wash-260')
      assert.equal(wash.animationDuration, '2.6s')
      assert.notEqual(m0[`${prefix}Wash`].transform, m3[`${prefix}Wash`].transform, `${prefix}Wash GPU transform slides across frames`)
      assert.equal(m0[`${prefix}Wash`].bgPos, m3[`${prefix}Wash`].bgPos, `${prefix}Wash background-position stays static`)
    }

    // Verify GPU compositor properties (contain: paint, filter: none, transform-only keyframes) across BOTH dark and light themes
    for (const theme of ['dark', 'light']) {
      await evalJs(theme === 'dark'
        ? `document.body.setAttribute('data-ds-dark-theme', 'true')`
        : `document.body.removeAttribute('data-ds-dark-theme')`)
      const gpuAudit = await evalJs(`(() => {
        const inspect = id => {
          const line = document.getElementById('line-' + id);
          const glow = line.querySelector(':scope > .kode-bot-aura-glow');
          const aura = document.getElementById('aura-' + id);
          const glowCs = getComputedStyle(glow);
          const auraCs = getComputedStyle(aura);
          const beforeCs = getComputedStyle(aura, '::before');
          const afterCs = getComputedStyle(aura, '::after');
          const washCs = getComputedStyle(glow, '::before');
          const animProps = aura.getAnimations({ subtree: true }).map(a => ({
            pseudo: a.effect?.pseudoElement ?? null,
            props: [...new Set((a.effect?.getKeyframes?.() ?? []).flatMap(k => Object.keys(k).filter(p => !['offset', 'computedOffset', 'easing', 'composite'].includes(p))))],
          }));
          const washProps = glow.getAnimations({ subtree: true })
            .filter(a => a.effect?.pseudoElement === '::before')
            .flatMap(a => (a.effect?.getKeyframes?.() ?? []).flatMap(k => Object.keys(k).filter(p => !['offset', 'computedOffset', 'easing', 'composite'].includes(p))));
          const glowRect = glow.getBoundingClientRect();
          return {
            glowFilter: glowCs.filter,
            auraContain: auraCs.contain,
            auraOverflow: auraCs.overflow,
            beforeWillChange: beforeCs.willChange,
            afterWillChange: afterCs.willChange,
            beforeTransform: beforeCs.transform,
            afterTransform: afterCs.transform,
            beforeBgImage: beforeCs.backgroundImage,
            afterBgImage: afterCs.backgroundImage,
            washWidthRatio: (parseFloat(washCs.width) || 0) / Math.max(1, glowRect.width),
            animProps,
            washProps: [...new Set(washProps)],
          };
        };
        return {
          running: inspect('running-sel'),
          delegating: inspect('delegating'),
          pointer: (() => {
            const line = document.getElementById('line-running-sel');
            const beforeCs = getComputedStyle(line, '::before');
            const afterCs = getComputedStyle(line, '::after');
            const ptrAnims = line.getAnimations({ subtree: true })
              .filter(a => a.effect?.target === line && (a.effect?.pseudoElement === '::before' || a.effect?.pseudoElement === '::after'))
              .map(a => ({
                pseudo: a.effect?.pseudoElement ?? null,
                name: a.animationName ?? null,
                props: [...new Set((a.effect?.getKeyframes?.() ?? []).flatMap(k => Object.keys(k).filter(p => !['offset', 'computedOffset', 'easing', 'composite'].includes(p))))],
              }));
            return {
              beforeFilter: beforeCs.filter,
              afterFilter: afterCs.filter,
              beforeBg: beforeCs.backgroundImage,
              afterBg: afterCs.backgroundImage,
              beforeWillChange: beforeCs.willChange,
              afterWillChange: afterCs.willChange,
              ptrAnims,
            };
          })(),
        };
      })()`)
      for (const state of ['running', 'delegating']) {
        const info = gpuAudit[state]
        assert.equal(info.glowFilter, 'none', `${theme}/${state}: removes filter:drop-shadow from animating glow container`)
        assert.equal(info.auraContain, 'paint', `${theme}/${state}: .kode-bot-outer-aura uses contain:paint`)
        assert.equal(info.auraOverflow, 'hidden', `${theme}/${state}: .kode-bot-outer-aura clips widened stream pseudo-elements`)
        assert.equal(info.beforeWillChange, 'transform', `${theme}/${state}: ::before promotes transform layer`)
        assert.equal(info.afterWillChange, 'transform', `${theme}/${state}: ::after promotes transform layer`)
        assert.equal(info.beforeBgImage, info.afterBgImage, `${theme}/${state}: top and bottom halves share identical 17-stop gradient for center symmetry`)
        assert.match(info.beforeTransform, /^matrix\(1, 0, 0, 1,/, `${theme}/${state}: ::before translates without rotation`)
        assert.match(info.afterTransform, /^matrix\(-1,/, `${theme}/${state}: ::after keeps 180deg point-symmetric rotation`)
        assert.ok(info.washWidthRatio > 0.45 && info.washWidthRatio < 0.55, `${theme}/${state}: wash sheen stays bounded inside card (width ratio=${info.washWidthRatio})`)
        const beforeAnim = info.animProps.find(a => a.pseudo === '::before')
        const afterAnim = info.animProps.find(a => a.pseudo === '::after')
        assert.deepEqual(beforeAnim?.props, ['transform'], `${theme}/${state}: ::before keyframes animate transform only`)
        assert.deepEqual(afterAnim?.props, ['transform'], `${theme}/${state}: ::after keyframes animate transform only`)
        assert.ok(info.washProps.includes('transform') && !info.washProps.includes('backgroundPosition'), `${theme}/${state}: wash keyframes animate transform (no backgroundPosition)`)
      }
      const ptr = gpuAudit.pointer
      assert.equal(ptr.beforeFilter, 'none', `${theme}: A2 pointer ghost never paints filter`)
      assert.equal(ptr.afterFilter, 'none', `${theme}: A2 pointer main never paints filter`)
      assert.equal(ptr.afterWillChange, 'transform', `${theme}: A2 pointer main promotes transform layer`)
      assert.match(ptr.beforeWillChange, /transform.*opacity|opacity.*transform/, `${theme}: A2 pointer ghost promotes transform+opacity layer`)
      if (theme === 'dark') {
        assert.match(ptr.afterBg, /%23eef2fa.*%230e1118/, 'dark theme A2 caret uses light fill + dark outline')
        assert.match(ptr.beforeBg, /%23dbe6ff/, 'dark theme A2 ghost uses cool pale fill')
      } else {
        assert.match(ptr.afterBg, /%23182235.*%23fff/, 'light theme A2 caret uses dark ink fill + white outline')
        assert.match(ptr.beforeBg, /%23283854/, 'light theme A2 ghost uses deep slate fill')
      }
      const mainPtrAnim = ptr.ptrAnims.find(a => a.pseudo === '::after')
      const ghostPtrAnim = ptr.ptrAnims.find(a => a.pseudo === '::before')
      assert.deepEqual(mainPtrAnim?.props, ['transform'], `${theme}: A2 main pointer animates transform only`)
      assert.deepEqual([...(ghostPtrAnim?.props ?? [])].sort(), ['opacity', 'transform'], `${theme}: A2 ghost pointer animates transform + opacity only`)
    }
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
      ['cardAwaiting', 'kode-beacon-double', '2s'],
      ['cardAwaitingEcho', 'kode-beacon-glow-echo', '2s'],
      ['cardDone', 'kode-serene-twinkle', '3.6s'],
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

    // 2b. Expanded .kode-bot-row internal avatar suppresses redundant inner orbit ring while preserving unclipped corner status dot AND its Plan A motion
    const cardAvatarAudit = await evalJs(`(() => {
      const ids = ['running-sel', 'delegating', 'awaiting-sel', 'done'];
      return Object.fromEntries(ids.map(id => {
        const row = document.getElementById('row-' + id);
        const av = document.getElementById('card-av-' + id);
        const art = av.querySelector('.kode-agent-avatar-art');
        const face = av.querySelector('.kode-agent-avatar-face');
        const dot = av.querySelector('.kode-agent-avatar-dot');
        const rr = row.getBoundingClientRect();
        const ar = art.getBoundingClientRect();
        const fr = face.getBoundingClientRect();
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
          faceWidth: fr.width,
          faceHeight: fr.height,
          faceRunningAnims: face.getAnimations().length,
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
    })()`)

    const expectedCardDotMotion = {
      'running-sel': { anim: 'kode-avatar-dot-breathe', dur: '3.2s' },
      delegating: { anim: 'kode-avatar-dot-breathe', dur: '2.6s' },
      'awaiting-sel': { anim: 'kode-beacon-double-dot', dur: '2s' },
      done: { anim: 'kode-serene-twinkle-dot', dur: '3.6s' },
    }
    for (const id of ['running-sel', 'delegating', 'awaiting-sel', 'done']) {
      const item = cardAvatarAudit[id]
      assert.equal(item.faceDisplay, 'none', `${id} expanded card hides inner .kode-agent-avatar-face ring`)
      assert.equal(item.faceAnim, 'none', `${id} expanded card has no face ring animation`)
      assert.equal(item.faceBeforeContent, 'none', `${id} expanded card suppresses face ::before orbital ring`)
      assert.equal(item.faceBeforeAnim, 'none', `${id} expanded card has no face ::before animation`)
      assert.equal(item.faceWidth, 0, `${id} hidden face takes 0px`)
      assert.equal(item.faceHeight, 0, `${id} hidden face takes 0px`)
      assert.equal(item.faceRunningAnims, 0, `${id} hidden face has zero active Web Animations`)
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
        pausedCardBefore: read('#aura-paused-del', '::before'),
        pausedCardAfter: read('#aura-paused-del', '::after'),
        pausedCardWash: read('#line-paused-del > .kode-bot-aura-glow', '::before'),
        pausedPointerMain: read('#line-paused-del', '::after'),
        pausedPointerGhost: read('#line-paused-del', '::before'),
        pausedCardDot: read('#card-av-paused-del > .kode-agent-avatar-dot'),
        pausedCardDotBefore: read('#card-av-paused-del > .kode-agent-avatar-dot', '::before'),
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
    for (const k of ['pausedCardBefore', 'pausedCardAfter', 'pausedCardWash', 'pausedPointerMain', 'pausedPointerGhost', 'pausedCardDot', 'pausedCardDotBefore', 'pausedWsDone', 'pausedBotsDel']) {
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
      cardRunningAnim: getComputedStyle(document.getElementById('aura-running-sel')).animationName,
      pointerMainAnim: getComputedStyle(document.getElementById('line-running-sel'), '::after').animationName,
      pointerMainWillChange: getComputedStyle(document.getElementById('line-running-sel'), '::after').willChange,
      pointerMainTransform: getComputedStyle(document.getElementById('line-running-sel'), '::after').transform,
      pointerGhostAnim: getComputedStyle(document.getElementById('line-running-sel'), '::before').animationName,
      pointerGhostWillChange: getComputedStyle(document.getElementById('line-running-sel'), '::before').willChange,
      pointerGhostOpacity: parseFloat(getComputedStyle(document.getElementById('line-running-sel'), '::before').opacity),
      cardRunningBeforeAnim: getComputedStyle(document.getElementById('aura-running-sel'), '::before').animationName,
      cardRunningAfterAnim: getComputedStyle(document.getElementById('aura-running-sel'), '::after').animationName,
      cardRunningWashAnim: getComputedStyle(document.querySelector('#line-running-sel > .kode-bot-aura-glow'), '::before').animationName,
      cardRunningOpacity: parseFloat(getComputedStyle(document.getElementById('aura-running-sel')).opacity),
      cardRunningBeforeBgPos: getComputedStyle(document.getElementById('aura-running-sel'), '::before').backgroundPosition,
      cardDelegatingAnim: getComputedStyle(document.getElementById('aura-delegating')).animationName,
      cardDelegatingBeforeAnim: getComputedStyle(document.getElementById('aura-delegating'), '::before').animationName,
      cardDelegatingAfterAnim: getComputedStyle(document.getElementById('aura-delegating'), '::after').animationName,
      cardDelegatingWashAnim: getComputedStyle(document.querySelector('#line-delegating > .kode-bot-aura-glow'), '::before').animationName,
      cardAwaitingAnim: getComputedStyle(document.getElementById('aura-awaiting-sel')).animationName,
      cardAwaitingOpacity: parseFloat(getComputedStyle(document.getElementById('aura-awaiting-sel')).opacity),
      cardAwaitingEchoAnim: getComputedStyle(document.querySelector('#line-awaiting-sel > .kode-bot-aura-glow'), '::before').animationName,
      cardDoneAnim: getComputedStyle(document.getElementById('aura-done')).animationName,
      cardDoneOpacity: parseFloat(getComputedStyle(document.getElementById('aura-done')).opacity),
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
    }))()`)
    for (const k of [
      'cardRunningAnim', 'cardRunningBeforeAnim', 'cardRunningAfterAnim', 'cardRunningWashAnim',
      'pointerMainAnim', 'pointerGhostAnim',
      'cardDelegatingAnim', 'cardDelegatingBeforeAnim', 'cardDelegatingAfterAnim', 'cardDelegatingWashAnim',
      'cardAwaitingAnim', 'cardAwaitingEchoAnim', 'cardDoneAnim',
      'cardRunningDotAnim', 'cardDelegatingDotAnim', 'cardDelegatingDotBeforeAnim', 'cardAwaitingDotAnim', 'cardDoneDotAnim',
      'wsAwaitingAnim', 'wsDoneAnim', 'botsDoneAnim',
      'avRunningBeforeAnim', 'avDelegatingBeforeAnim', 'avAwaitingFaceAnim', 'avAwaitingDotAnim', 'avDoneBeforeAnim', 'avDoneDotAnim',
    ]) {
      assert.equal(reducedAudit[k], 'none', `prefers-reduced-motion stops ${k}`)
    }
    assert.equal(reducedAudit.pointerMainWillChange, 'auto', 'reduced-motion drops will-change on main A2 caret')
    assert.equal(reducedAudit.pointerGhostWillChange, 'auto', 'reduced-motion drops will-change on ghost A2 caret')
    assert.equal(reducedAudit.pointerGhostOpacity, 0, 'reduced-motion keeps A2 ghost echo hidden (opacity: 0)')
    assert.equal(reducedAudit.pointerMainTransform, 'matrix(1, 0, 0, 1, 0, -11)', 'reduced-motion keeps static A2 main caret centered at rest (0, -50%)')
    assert.ok(Math.abs(reducedAudit.cardRunningOpacity - 0.95) < 0.02, 'reduced-motion keeps static C1 working rim at 0.95 opacity')
    assert.equal(reducedAudit.cardRunningBeforeBgPos, '64px 0px', 'reduced-motion rests C1 dual halves at +64px point-symmetric crest offset')
    assert.ok(Math.abs(reducedAudit.cardAwaitingOpacity - 0.92) < 0.02, 'reduced-motion keeps static awaiting dashed frame at 0.92 opacity')
    assert.ok(Math.abs(reducedAudit.cardDoneOpacity - 0.78) < 0.02, 'reduced-motion keeps static done emerald rim at 0.78 opacity')
    assert.ok(Math.abs(reducedAudit.wsDoneOpacity - 0.85) < 0.02, 'reduced-motion keeps static workspace done dot at 0.85 opacity')
    assert.ok(Math.abs(reducedAudit.botsDoneOpacity - 0.85) < 0.02, 'reduced-motion keeps static collapsed-partner done dot at 0.85 opacity')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    // 5. Keyboard focus ring check (WCAG 2.4.7 / F78): Tab triggers :focus-visible on outer .kode-bot-line at outline-offset: 4px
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
    assert.equal(focusAudit.outlineOffset, 4, 'outermost focus ring sits outside the -2.5px status aura')

    // 6. Proposal C + A2 scrollable solo container audit: dark/light themes × Overlay & classic 6px scrollbar × narrow 212px × 6 states × image/solid cards: 0px horizontal overflow, unclipped A2 caret + ghost at peak excursion (+1.75px / +3px) & intact 360° outer aura, 0px height shift, depth-of-field contrast, hover gear/pending hit-testing, and reduced-motion transitions
    const scrollAudit = await evalJs(`(() => {
      const imgBanner = "url(\\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 120 48'%3E%3Crect width='120' height='48' fill='%234c6ef5'/%3E%3C/svg%3E\\")";
      const sbStyle = document.createElement('style');
      sbStyle.textContent = '.audit-classic-sb::-webkit-scrollbar{width:6px}.audit-classic-sb::-webkit-scrollbar-thumb{background:rgba(128,128,128,.35)}.audit-overlay-sb{scrollbar-gutter:auto !important}.audit-overlay-sb::-webkit-scrollbar{width:0}';
      document.head.appendChild(sbStyle);
      const host = document.createElement('div');
      host.style.cssText = 'position:fixed;left:420px;top:16px;width:212px;height:260px;display:flex;flex-direction:column;padding:0 8px;box-sizing:border-box;background:var(--dsw-specific-sidebar-fill);--dsh-sidebar-inline-padding:8px;--dsh-scrollbar-width:6px;';
      host.innerHTML = \`
        <section class="kode-bots-section is-solo" style="height:100%">
          <div class="kode-bots-section-body audit-classic-sb" id="solo-scroller">
            <div class="kode-bots-list is-sections">
              \${['running','delegating','awaiting','done','failed','idle'].map((st, idx) => \`
                <div class="kode-bot-line" id="solo-line-\${st}" data-bot-state="\${st}" \${idx === 0 ? 'data-selected="true"' : ''}>
                  <div class="kode-bot-aura-glow" aria-hidden="true"><div class="kode-bot-outer-aura"></div></div>
                  <div class="kode-bot-row kode-bot-item\${idx < 3 ? ' has-banner is-image' : ''}\${idx === 0 ? ' is-selected' : ''}" \${idx < 3 ? \`style="--kode-bot-banner-img:\${imgBanner}"\` : ''}>
                    <button type="button" class="kode-bot-open" id="solo-open-\${st}" aria-label="\${st}"></button>
                    <span class="kode-bot-meta">
                      <span class="kode-bot-meta-top"><span class="kode-bot-name">\${st} 伙伴名称超长测试</span><span class="kode-bot-time" id="solo-time-\${st}">刚刚</span></span>
                      <span class="kode-bot-meta-bottom"><span class="kode-bot-sub">sub</span>\${st === 'awaiting' ? '<button type="button" class="kode-pending-badge" id="solo-pending-awaiting">待确认</button>' : ''}</span>
                    </span>
                  </div>
                  <button type="button" class="kode-bot-gear" id="solo-gear-\${st}" aria-label="gear">G</button>
                </div>
              \`).join('')}
            </div>
          </div>
        </section>\`;
      document.body.appendChild(host);
      const scroller = document.getElementById('solo-scroller');
      const states = ['running','delegating','awaiting','done','failed','idle'];
      const results = {};
      for (const sbMode of ['classic', 'overlay']) {
        scroller.classList.toggle('audit-classic-sb', sbMode === 'classic');
        scroller.classList.toggle('audit-overlay-sb', sbMode === 'overlay');
        results[sbMode] = {};
        for (const theme of ['dark', 'light']) {
          if (theme === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
          else document.body.removeAttribute('data-ds-dark-theme');
          for (const s of states) {
            const ln = document.getElementById('solo-line-' + s);
            ln.removeAttribute('data-selected');
            ln.querySelector('.kode-bot-row').classList.remove('is-selected');
          }
          void scroller.offsetWidth;
          const baselineHeights = Object.fromEntries(states.map(s => [s, document.getElementById('solo-line-' + s).querySelector('.kode-bot-row').getBoundingClientRect().height]));
          results[sbMode][theme] = {};
          for (const st of states) {
            for (const s of states) {
              const ln = document.getElementById('solo-line-' + s);
              const rw = ln.querySelector('.kode-bot-row');
              if (s === st) { ln.setAttribute('data-selected', 'true'); rw.classList.add('is-selected'); }
              else { ln.removeAttribute('data-selected'); rw.classList.remove('is-selected'); }
            }
            // Finish transform & banner opacity transitions immediately so geometry and steady-state contrast reflect settled state
            for (const s of states) {
              document.getElementById('solo-line-' + s).getAnimations({ subtree: true }).forEach(a => { if (a instanceof CSSTransition) a.finish(); });
            }
            void scroller.offsetWidth;
            const activeLine = document.getElementById('solo-line-' + st);
            const activeRow = activeLine.querySelector('.kode-bot-row');
            const inactiveRow = document.getElementById('solo-line-' + (st === 'running' ? 'delegating' : 'running')).querySelector('.kode-bot-row');
            // Seek A2 pointer Web Animations to exact peak rightward excursion (main 50% => +1.75px, ghost 78% => +3px)
            for (const a of activeLine.getAnimations({ subtree: true })) {
              if (a.effect?.target !== activeLine) continue;
              if (a.effect?.pseudoElement === '::after') { a.pause(); a.currentTime = 1100; }
              if (a.effect?.pseudoElement === '::before') { a.pause(); a.currentTime = 1716; }
            }
            if (st === 'running') scroller.scrollTop = 0;
            else activeLine.scrollIntoView({ block: 'nearest' });
            void scroller.offsetWidth;
            const sr = scroller.getBoundingClientRect();
            const lr = activeLine.getBoundingClientRect();
            const rr = activeRow.getBoundingClientRect();
            const clientRight = sr.left + scroller.clientWidth;
            const mainPeakTx = new DOMMatrixReadOnly(getComputedStyle(activeLine, '::after').transform).m41;
            const ghostPeakTx = new DOMMatrixReadOnly(getComputedStyle(activeLine, '::before').transform).m41;
            const mainBoxRight = rr.right + 2.75 + 7 + mainPeakTx;
            const ghostBoxRight = rr.right + 3.75 + 5 + ghostPeakTx;
            const openBtn = document.getElementById('solo-open-' + st);
            const gear = document.getElementById('solo-gear-' + st);
            openBtn.focus();
            const gr = gear.getBoundingClientRect();
            const gearHit = document.elementFromPoint(gr.left + gr.width / 2, gr.top + gr.height / 2);
            let pendingHit = true;
            if (st === 'awaiting') {
              const pb = document.getElementById('solo-pending-awaiting');
              const pr = pb.getBoundingClientRect();
              pendingHit = document.elementFromPoint(pr.left + pr.width / 2, pr.top + pr.height / 2)?.id === 'solo-pending-awaiting';
            }
            const timeEl = document.getElementById('solo-time-' + st);
            timeEl.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish());
            const selImgOpacity = st === 'running' ? parseFloat(getComputedStyle(activeRow, '::before').opacity) : null;
            const unselImgOpacity = st === 'running' ? parseFloat(getComputedStyle(inactiveRow, '::before').opacity) : null;
            const selImgMask = st === 'running' ? (getComputedStyle(activeRow, '::before').maskImage || getComputedStyle(activeRow, '::before').webkitMaskImage) : '';
            results[sbMode][theme][st] = {
              scrollbarWidth: scroller.offsetWidth - scroller.clientWidth,
              horizOverflow: scroller.scrollWidth > scroller.clientWidth,
              topAuraUnclipped: st !== 'running' || (lr.top - 2.5 >= sr.top),
              mainPeakTx: Math.round(mainPeakTx * 100) / 100,
              ghostPeakTx: Math.round(ghostPeakTx * 100) / 100,
              mainPeakClearance: Math.round((clientRight - mainBoxRight) * 100) / 100,
              ghostPeakClearance: Math.round((clientRight - ghostBoxRight) * 100) / 100,
              notchUnclipped: mainBoxRight <= clientRight && ghostBoxRight <= clientRight,
              heightDelta: Math.abs(rr.height - baselineHeights[st]),
              selImgOpacity,
              unselImgOpacity,
              selImgMask,
              gearHit: gearHit?.id === 'solo-gear-' + st,
              pendingHit,
              timeOpacityOnFocus: parseFloat(getComputedStyle(timeEl).opacity),
            };
          }
        }
      }
      document.body.setAttribute('data-ds-dark-theme', 'true');
      host.remove();
      sbStyle.remove();
      return results;
    })()`)

    for (const sbMode of ['classic', 'overlay']) {
      for (const theme of ['dark', 'light']) {
        for (const st of ['running', 'delegating', 'awaiting', 'done', 'failed', 'idle']) {
          const entry = scrollAudit[sbMode][theme][st]
          assert.equal(entry.horizOverflow, false, `${sbMode}/${theme}/${st} 212px solo scrollable list has 0px horizontal overflow at peak pointer excursion`)
          assert.equal(entry.topAuraUnclipped, true, `${sbMode}/${theme}/${st} first card top -2.5px outer aura clears scrollport top edge`)
          assert.ok(Math.abs(entry.mainPeakTx - 1.75) < 0.05, `${sbMode}/${theme}/${st} main A2 caret reaches +1.75px peak excursion (got ${entry.mainPeakTx})`)
          assert.ok(Math.abs(entry.ghostPeakTx - 3) < 0.05, `${sbMode}/${theme}/${st} ghost A2 echo reaches +3px peak excursion (got ${entry.ghostPeakTx})`)
          assert.equal(entry.notchUnclipped, true, `${sbMode}/${theme}/${st} A2 main (+1.75px, clearance=${entry.mainPeakClearance}px) & ghost (+3px, clearance=${entry.ghostPeakClearance}px) stay unclipped inside 16px right gutter`)
          assert.ok(entry.heightDelta < 0.05, `${sbMode}/${theme}/${st} switching active partner causes 0px vertical height jitter (delta=${entry.heightDelta})`)
          assert.equal(entry.gearHit, true, `${sbMode}/${theme}/${st} selected card hover/focus gear button stays clickable`)
          assert.equal(entry.pendingHit, true, `${sbMode}/${theme}/${st} selected card PendingBadge stays clickable`)
          assert.equal(entry.timeOpacityOnFocus, 0, `${sbMode}/${theme}/${st} timestamp hides when gear gains focus`)
        }
        assert.ok(scrollAudit[sbMode][theme].running.selImgOpacity > scrollAudit[sbMode][theme].running.unselImgOpacity + 0.35,
          `${sbMode}/${theme} selected image banner is distinctly brighter than receded unselected card (${scrollAudit[sbMode][theme].running.selImgOpacity} vs ${scrollAudit[sbMode][theme].running.unselImgOpacity})`)
        assert.doesNotMatch(scrollAudit[sbMode][theme].running.selImgMask, /transparent 100%/,
          `${sbMode}/${theme} selected image banner keeps full right-edge artwork without Proposal A black-fog fade`)
      }
    }

    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedTransition = await evalJs(`(() => ({
      line: getComputedStyle(document.getElementById('line-running-sel')).transitionProperty,
      row: getComputedStyle(document.getElementById('row-running-sel')).transitionProperty,
      transform: getComputedStyle(document.getElementById('line-running-sel')).transform,
    }))()`)
    assert.equal(reducedTransition.line, 'none', 'prefers-reduced-motion disables .kode-bot-line transitions')
    assert.equal(reducedTransition.row, 'none', 'prefers-reduced-motion disables .kode-bot-row transitions')
    assert.equal(reducedTransition.transform, 'matrix(1, 0, 0, 1, 4, 0)', 'prefers-reduced-motion preserves static +4px protruding position')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  } finally {
    try { ws?.close() } catch {}
    try { chrome.kill('SIGKILL') } catch {}
    await rm(userDataDir, { recursive: true, force: true })
  }
})
