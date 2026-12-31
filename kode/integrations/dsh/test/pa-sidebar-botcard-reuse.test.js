import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const botProfileSource = readFileSync(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
const botStatusSource = readFileSync(new URL('../src/agent-client/bot-status.js', import.meta.url), 'utf8')
const paCockpitSource = readFileSync(new URL('../src/agent-client/pa-cockpit.js', import.meta.url), 'utf8')
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const messagingSource = readFileSync(new URL('../src/agent-client/session-messaging.js', import.meta.url), 'utf8')
const { relayPattern } = await import('../src/relay-pattern.js')

const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key

function findAll(node, pred, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  findAll(node.children, pred, out)
  return out
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0, 'styles.js defines style.textContent template literal')
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function extractPaCss(rawPaJs) {
  const start = rawPaJs.indexOf('const PA_STYLES = `')
  assert.ok(start >= 0, 'pa-cockpit.js defines PA_STYLES')
  const bodyStart = start + 'const PA_STYLES = `'.length
  const bodyEnd = rawPaJs.indexOf('`\n\n  function installPaCockpitStyles', bodyStart)
  assert.ok(bodyEnd > bodyStart)
  return rawPaJs.slice(bodyStart, bodyEnd)
}

function parseRgba(str) {
  const raw = String(str || '').trim()
  const rgb = raw.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
  const srgb = raw.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/)
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] === undefined ? 1 : Number(srgb[4]) }
  return null
}

function compositeOver(fg, bg) {
  const a = Math.max(0, Math.min(1, fg.a))
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  }
}

function relativeLuminance({ r, g, b }) {
  const lin = c => {
    const s = c / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function buildPaBotHarness(overrides = {}) {
  const storage = new Map()
  const dispatched = []
  let openPaCalls = 0
  let sidebarStyle = overrides.sidebarStyle ?? 'sections'
  let paSelected = overrides.paSelected ?? false
  let paSummaryState = overrides.paSummary ?? {
    state: {
      name: 'PA',
      avatar: 'gallery/Kode娘',
      sop_rules_count: 12,
      pending_proposals_count: 0,
      pending_inbox_count: 0,
      pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' },
      devices: [],
    },
    config: null,
    profile: null,
    lastReceipt: null,
    streaming: false,
    unavailable: false,
    loaded: true,
    transientError: false,
  }
  let localTasks = overrides.localTasks ?? []
  let statuses = overrides.statuses ?? new Map()
  let catalogById = overrides.catalogById ?? {}
  let dirSessions = overrides.dirSessions ?? []
  let avatars = overrides.avatars ?? [
    { id: 'gallery/Kode娘', url: '/api/kode/avatars/media?avatar=gallery%2FKode%E5%A8%98&state=idle&v=1', banner: '/api/kode/avatars/media?avatar=gallery%2FKode%E5%A8%98&state=banner&v=1' },
  ]
  const subscribeCounts = { status: 0, catalog: 0, dir: 0, panel: 0 }

  const hookValues = []
  let hookIdx = 0
  const useCallback = (fn, deps) => {
    const idx = hookIdx++
    const prev = hookValues[idx]
    if (prev && prev.deps.length === deps.length && prev.deps.every((d, i) => Object.is(d, deps[i]))) {
      return prev.fn
    }
    hookValues[idx] = { fn, deps }
    return fn
  }
  const useSyncExternalStore = (subscribe, getSnapshot) => {
    const idx = hookIdx++
    const prev = hookValues[idx]
    if (!prev || prev.subscribe !== subscribe) {
      prev?.unsub?.()
      const unsub = subscribe(() => {})
      hookValues[idx] = { subscribe, unsub }
    }
    return getSnapshot()
  }

  const uiSessionService = {
    sessionStatus: {
      subscribe: () => { subscribeCounts.status++; return () => {} },
      getSnapshot: () => statuses,
    },
  }
  const layoutService = {
    panelInfo: {
      subscribe: () => { subscribeCounts.panel++; return () => {} },
      getSnapshot: () => ({ activePanelId: paSelected ? 'kode-pa' : 'conversation' }),
    },
    selectPanel: () => { openPaCalls++ },
  }
  const scope = {
    h,
    kodeT,
    React: { Fragment: 'fragment' },
    sidebarIconSize: 18,
    navigationStrokeWidth: 1.5,
    BotAvatar: 'BotAvatar',
    AgentAvatar: 'AgentAvatar',
    PendingBadge: 'PendingBadge',
    pendingBadges: {
      approval: { label: '待确认', title: '等待你确认操作' },
      'plan-review': { label: '计划待审', title: '计划等待你审阅' },
      question: { label: '待回答', title: '等待你回答问题' },
    },
    companionIcon: () => 'heart',
    IconChevronDownOutlineRegular: 'chevron',
    IconPlusOutlineRegular: 'plus',
    useCallback,
    useSyncExternalStore,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useRef: initial => ({ current: initial }),
    useEffect: () => {},
    useMemo: fn => fn(),
    useAvatarLibrary: () => ({ avatars, loaded: true, error: '' }),
    useWatches: () => ({ data: { tasks: localTasks }, error: '' }),
    waitingInboxTasks: tasks => (Array.isArray(tasks) ? tasks : []),
    useBotsSidebarStyle: () => sidebarStyle,
    useBots: () => ({ data: { bots: [] }, error: '' }),
    useCurrentSessionId: () => undefined,
    emptyAvatarStatuses: new Map(),
    emptyAvatarSubscribe: () => () => {},
    avatarContext: {
      sessions: {
        list: {
          subscribe: () => { subscribeCounts.catalog++; return () => {} },
          getSnapshot: () => ({ byId: catalogById }),
        },
      },
      get: key => {
        if (key === 'uiSession') return uiSessionService
        if (key === 'layout') return layoutService
        return undefined
      },
    },
    workspaceDirectoryStore: {
      subscribe: () => { subscribeCounts.dir++; return () => {} },
      getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: dirSessions }] }),
    },
    watchesStore: { subscribe: () => () => {}, getSnapshot: () => ({ data: { tasks: localTasks }, error: '' }) },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    window: {
      dispatchEvent: event => dispatched.push(event),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
    CustomEvent: class CustomEvent {
      constructor(type, init) {
        this.type = type
        this.detail = init?.detail
      }
    },
    paMainRuntime: () => null,
    openPaPage: () => { openPaCalls++ },
    transport: null,
    fetchHost: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    parseHostJson: res => res.json(),
    document: { body: {} },
    createPortal: () => null,
    kodeRelayPattern: relayPattern,
  }

  const botSlice = botProfileSource.slice(
    botProfileSource.indexOf('  function BotsSidebarSection('),
    botProfileSource.indexOf('  function BotModelPicker('),
  )
  const relaySlice = messagingSource.slice(messagingSource.indexOf('  function relayTitlePrefix'), messagingSource.indexOf('  let namesSnapshot'))
    + messagingSource.slice(messagingSource.indexOf('  function matchesRelayEcho'), messagingSource.indexOf('  function RelayEchoVisibility'))

  const scopeKeys = Object.keys(scope)
  Object.assign(scope, new Function('globalThis', ...scopeKeys, [
    botStatusSource,
    'const BOT_BANNER_PRESETS = []',
    'const botLinkedSessionIds = (bot, catalog) => botSessionIds(bot, catalog)',
    'const botActivityState = () => undefined',
    'const botVisualState = () => "idle"',
    'const botsActivitySummary = () => ({ state: undefined, ongoing: 0, delegating: 0, label: "" })',
    'const botLastSnippet = () => "测试摘要"',
    'const botShortTime = () => "15:38"',
    'const markBotNotificationsRead = () => {}',
    'const useBotsCollapsed = () => false',
    'const useBotsAutoSort = () => true',
    'const useFrozenBotOrder = (items, _getId, sort) => ({ ordered: sort(items, null), handlers: {}, unlockForPin: () => {} })',
    'const BotPinIcon = () => "pin-icon"',
    botSlice,
    relaySlice,
    paCockpitSource,
    'return { PaSidebarCard, BotAvatar, resolvePaSidebarStatus, renderBotSidebarCard, renderBotSidebarRailItem, renderBotSidebarCompactItem, publishPaSummary }',
  ].join('\n'))(Object.assign(Object.create(globalThis), scope), ...scopeKeys.map(k => scope[k])))

  scope.publishPaSummary(paSummaryState)

  return {
    scope,
    render: (props = {}) => {
      hookIdx = 0
      return scope.PaSidebarCard(props)
    },
    setSidebarStyle: v => { sidebarStyle = v },
    setPaSelected: v => { paSelected = v },
    setSummary: patch => {
      paSummaryState = { ...paSummaryState, ...patch }
      scope.publishPaSummary(patch)
    },
    setLocalTasks: v => { localTasks = v },
    setStatuses: v => { statuses = v },
    setCatalogById: v => { catalogById = v },
    setDirSessions: v => { dirSessions = v },
    setAvatars: v => { avatars = v },
    getOpenPaCalls: () => openPaCalls,
    getDispatched: () => dispatched,
    getSubscribeCounts: () => ({ ...subscribeCounts }),
  }
}

test('Static & single-source reuse contract: PA sidebar reuses Scheme B BotCard renderers and cleans up duplicate PA card CSS/DOM', () => {
  // Duplicate PA card CSS and DOM are completely removed from pa-cockpit.js
  for (const obsolete of [
    '.kode-pa-sidebar-card',
    '.kode-pa-sidebar-card-top',
    '.kode-pa-sidebar-card-body',
    '.kode-pa-sidebar-card-name',
    '.kode-pa-sidebar-card-right',
    '.kode-pa-sidebar-badge',
    '.kode-pa-sidebar-chevron',
    '.kode-pa-sidebar-card-sub',
    '.kode-pa-sidebar-rail-btn',
    '.kode-pa-sidebar-rail-badge',
    '.kode-pa-nebula-dot',
    '--pa-card-glass-bg',
    '--pa-card-glass-border',
    '--pa-card-glass-shadow',
    'kode-bot-busy',
  ]) {
    assert.equal(paCockpitSource.includes(obsolete), false, `pa-cockpit.js must remove obsolete ${obsolete}`)
  }

  // Both bot-profile.js and pa-cockpit.js invoke the exact same shared Scheme B renderers
  for (const sharedFn of ['renderBotSidebarCard', 'renderBotSidebarRailItem', 'renderBotSidebarCompactItem']) {
    assert.match(botProfileSource, new RegExp(`function ${sharedFn}\\(`), `bot-profile.js defines ${sharedFn}`)
    assert.ok(
      botProfileSource.split(`${sharedFn}(`).length >= 3,
      `bot-profile.js calls ${sharedFn} in partner sidebar`,
    )
    assert.match(paCockpitSource, new RegExp(`${sharedFn}\\(`), `pa-cockpit.js reuses ${sharedFn}`)
  }

  // PA sidebar container keeps order: -1 to stay pinned above Partners, and styles.js frees right padding when no pin button exists
  assert.match(paCockpitSource, /\.kode-pa-sidebar-entry\s*\{[^}]*order:\s*-1/)
  assert.match(stylesSource, /\.kode-bot-line:not\(:has\(>\.kode-bot-pin\)\) \.kode-bot-meta-top:not\(:has\(\.kode-bot-time\)\)\{padding-right:0\}/)
  // Hard incognito isolation: KodePaPage publishes streaming ONLY for non-incognito main PA session
  assert.match(paCockpitSource, /const mainStreaming = !incognito && Boolean\(isRunning\)/)
  assert.match(paCockpitSource, /publishPaSummary\(\{ streaming: mainStreaming \}\)/)
})

test('resolvePaSidebarStatus maps PA live session, streaming, delegating, proposals, and inbox counts to exact Scheme B states', () => {
  const { scope } = buildPaBotHarness()
  const { resolvePaSidebarStatus } = scope

  // 1. Idle (no blue dot, no pending, no unread)
  const idle = resolvePaSidebarStatus({
    state: { sop_rules_count: 12, pending_proposals_count: 0, pending_inbox_count: 0 },
  })
  assert.equal(idle.state, 'idle')
  assert.equal(idle.pending, null)
  assert.equal(idle.unread, 0)

  // 2. Running via live session status -> blue strictly for running
  const running = resolvePaSidebarStatus({
    state: { pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' } },
    statuses: new Map([['dsh-pa-42', { running: true }]]),
  })
  assert.equal(running.state, 'running')
  assert.equal(running.running, true)

  // 3. Running via PA cockpit streaming flag
  const streaming = resolvePaSidebarStatus({
    state: { pending_proposals_count: 0, pending_inbox_count: 2 },
    streaming: true,
  })
  assert.equal(streaming.state, 'running')
  assert.equal(streaming.pending, null)
  assert.equal(streaming.unread, 2)

  // 4. Delegating when PA has active cross-device partner contacts
  const delegating = resolvePaSidebarStatus({
    state: {
      devices: [{
        device_id: 'mac',
        active_contacts: [{ dispatch_id: 'd1', bot_name: 'Builder', status: 'running', target_session_id: '90' }],
      }],
    },
  })
  assert.equal(delegating.state, 'delegating')
  assert.equal(delegating.delegating, true)

  // 5. Proposals/local tasks awaiting review -> awaiting + amber plan-review PendingBadge (outranks unread inbox)
  const proposals = resolvePaSidebarStatus({
    state: { pending_proposals_count: 2, pending_inbox_count: 4 },
    localTasks: [{ id: 't1' }],
  })
  assert.equal(proposals.state, 'awaiting')
  assert.deepEqual({ ...proposals.pending }, { kind: 'plan-review', count: 3 })
  assert.equal(proposals.pendingSource, 'inbox')
  assert.equal(proposals.unread, 0, 'Pending outranks unread in single-slot Scheme B')
  assert.equal(proposals.totalPendingCount, 7)

  // 6. Live session pendingInteraction beats running
  const livePrompt = resolvePaSidebarStatus({
    state: { pa_state: { active_runtime_session_id: 'dsh-pa-42' }, pending_proposals_count: 2 },
    statuses: new Map([['dsh-pa-42', { running: true, pendingInteraction: { kind: 'approval' } }]]),
  })
  assert.equal(livePrompt.state, 'awaiting')
  assert.deepEqual({ ...livePrompt.pending }, { kind: 'approval', count: 1 })
  assert.equal(livePrompt.pendingSource, 'session')

  // 7. Unread inbox only -> done + unread count (emerald pill)
  const inboxUnread = resolvePaSidebarStatus({
    state: { pending_proposals_count: 0, pending_inbox_count: 3 },
  })
  assert.equal(inboxUnread.state, 'done')
  assert.equal(inboxUnread.pending, null)
  assert.equal(inboxUnread.unread, 3)

  // 8. Completed main session with no proposals -> done
  const sessionDone = resolvePaSidebarStatus({
    state: { pa_state: { active_runtime_session_id: 'dsh-pa-42' } },
    statuses: new Map([['dsh-pa-42', { running: false, completionUnread: true }]]),
  })
  assert.equal(sessionDone.state, 'done')

  // 9. Incognito privacy isolation: incognito streaming or running status never leaks into main PA card
  const incognitoStreaming = resolvePaSidebarStatus({
    state: { sop_rules_count: 12, pending_proposals_count: 0, pending_inbox_count: 0, pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' } },
    statuses: new Map([['108', { running: true }], ['dsh-incog-108', { running: true, pendingInteraction: { kind: 'approval' } }]]),
    streaming: true,
    incognito: true,
    incognitoSessionId: '108',
    incognitoRuntimeSessionId: 'dsh-incog-108',
  })
  assert.equal(incognitoStreaming.state, 'idle', 'incognito streaming must not turn main PA card running')
  assert.equal(incognitoStreaming.running, false)
  assert.equal(incognitoStreaming.pending, null)

  // Even if main PA session is genuinely running in sessionStatus while incognito is open, only main session drives state
  const mainRunningDuringIncognito = resolvePaSidebarStatus({
    state: { sop_rules_count: 12, pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' } },
    statuses: new Map([['dsh-pa-42', { running: true }], ['dsh-incog-108', { pendingInteraction: { kind: 'approval' } }]]),
    streaming: false,
    incognito: true,
    incognitoSessionId: '108',
    incognitoRuntimeSessionId: 'dsh-incog-108',
  })
  assert.equal(mainRunningDuringIncognito.state, 'running', 'real main PA session running state still reflects without leaking incognito approval')
  assert.equal(mainRunningDuringIncognito.pending, null)
})

test('PaSidebarCard reuses Scheme B DOM across wide sections, wide rail, and narrow !wide layouts without pin/delete/busy chrome', () => {
  const harness = buildPaBotHarness({
    paSelected: true,
    paSummary: {
      state: {
        name: 'PA',
        sop_rules_count: 8,
        pending_proposals_count: 2,
        pending_inbox_count: 1,
        pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' },
        devices: [],
      },
      config: null,
      profile: null,
      lastReceipt: null,
      streaming: false,
      unavailable: false,
      loaded: true,
      transientError: false,
    },
  })

  // 1. Wide sections layout
  const wideTree = harness.render({ wide: true })
  assert.equal(wideTree.props.className, 'kode-pa-sidebar-entry')
  assert.equal(wideTree.props['data-selected'], 'true')
  const wideList = findAll(wideTree, n => n.props?.className === 'kode-bots-list is-sections')
  assert.equal(wideList.length, 1, 'wide PA card mounts inside .kode-bots-list.is-sections')
  const line = findAll(wideTree, n => n.props?.className === 'kode-bot-line')[0]
  assert.ok(line, 'wide PA card renders .kode-bot-line')
  assert.equal(line.props['data-bot-state'], 'awaiting')
  assert.equal(line.props['data-selected'], 'true')
  assert.equal(line.props['data-pinned'], undefined)

  // No pin button, no inline pin, no busy dot, no nebula dot
  assert.equal(findAll(wideTree, n => String(n.props?.className ?? '').includes('kode-bot-pin')).length, 0)
  assert.equal(findAll(wideTree, n => n.props?.className === 'kode-pin-inline').length, 0)
  assert.equal(findAll(wideTree, n => n.props?.className === 'kode-bot-busy').length, 0)
  assert.equal(findAll(wideTree, n => n.props?.className === 'kode-pa-nebula-dot').length, 0)

  // Row carries banner from default gallery/Kode娘 avatar + selected state + circular avatar frame
  const row = findAll(wideTree, n => String(n.props?.className ?? '').includes('kode-bot-row'))[0]
  assert.match(row.props.className, /kode-bot-item/)
  assert.match(row.props.className, /has-banner is-image/)
  assert.match(row.props.className, /is-selected/)
  assert.ok(row.props.style['--kode-bot-banner-img'], 'resolves default avatar banner image')

  const avatar = findAll(wideTree, n => n.type === harness.scope.BotAvatar)[0]
  assert.ok(avatar, 'renders BotAvatar inside circular .kode-bot-avatar-frame')
  assert.equal(avatar.props.bot.avatar, 'gallery/Kode娘')
  assert.equal(avatar.props.size, 32)
  assert.equal(avatar.props.status, 'awaiting')

  // Keep the main PA row single-line while retaining the shared review badge.
  const sub = findAll(wideTree, n => n.props?.className === 'kode-bot-sub')[0]
  assert.equal(sub.children[0], '')
  const pendingNode = findAll(wideTree, n => n.type === 'PendingBadge')[0]
  assert.ok(pendingNode, 'renders amber PendingBadge')
  assert.equal(pendingNode.props.kind, 'plan-review')
  assert.equal(pendingNode.props.count, 2)
  assert.equal(findAll(wideTree, n => n.props?.className === 'kode-bot-badge').length, 0)

  // Click open button -> opens PA cockpit
  const openBtn = findAll(wideTree, n => n.props?.className === 'kode-bot-open')[0]
  assert.equal(openBtn.props['aria-current'], 'page')
  openBtn.props.onClick()
  assert.equal(harness.getOpenPaCalls(), 1)

  // Click PendingBadge -> stops propagation, opens PA cockpit and targets inbox tab
  let stopped = false
  pendingNode.props.onClick({ stopPropagation: () => { stopped = true } })
  assert.equal(stopped, true)
  assert.equal(harness.getOpenPaCalls(), 2)
  assert.equal(harness.getDispatched().at(-1)?.type, 'kode-pa-open-tab')
  assert.equal(harness.getDispatched().at(-1)?.detail?.tab, 'inbox')

  // 2. Wide compact avatar grid (`rail`) layout
  harness.setSidebarStyle('rail')
  const railTree = harness.render({ wide: true })
  assert.equal(railTree.props.className, 'kode-pa-sidebar-entry is-rail')
  assert.equal(findAll(railTree, n => n.props?.className === 'kode-bots-list is-rail').length, 1)
  const railItem = findAll(railTree, n => String(n.props?.className ?? '').includes('kode-bot-rail-item'))[0]
  assert.ok(railItem)
  assert.match(railItem.props.className, /is-selected/)
  assert.equal(railItem.props['data-bot-state'], 'awaiting')
  assert.equal(findAll(railTree, n => n.props?.className === 'kode-bot-rail-pin').length, 0)
  assert.equal(findAll(railTree, n => n.type === harness.scope.BotAvatar)[0]?.props.size, 36)
  assert.equal(findAll(railTree, n => n.type === 'PendingBadge').length, 1)

  // 3. Narrow collapsed rail (`!wide`) layout
  const narrowTree = harness.render({ wide: false })
  assert.equal(narrowTree.props.className, 'kode-pa-sidebar-entry is-rail-compact')
  const compactBtn = findAll(narrowTree, n => String(n.props?.className ?? '').includes('kode-bots-rail-avatar-btn'))[0]
  assert.ok(compactBtn)
  assert.match(compactBtn.props.className, /is-selected/)
  assert.equal(compactBtn.props['data-bot-state'], 'awaiting')
  assert.equal(compactBtn.props['aria-current'], 'page')
  assert.equal(findAll(compactBtn, n => n.type === harness.scope.BotAvatar)[0]?.props.size, 28)
  assert.equal(findAll(compactBtn, n => n.props?.className === 'kode-bots-rail-pending-dot').length, 1)
  assert.equal(findAll(narrowTree, n => n.props?.className === 'kode-bots-rail-pin-divider').length, 1)

  // 4. Fallback icon when PA avatar is explicitly cleared (avatar: null), and unread-only badge
  harness.setSidebarStyle('sections')
  harness.setPaSelected(false)
  harness.setSummary({
    state: { name: 'PA', avatar: null, sop_rules_count: 4, pending_proposals_count: 0, pending_inbox_count: 5 },
  })
  const fallbackTree = harness.render({ wide: true })
  assert.equal(findAll(fallbackTree, n => n.type === harness.scope.BotAvatar).length, 0)
  const fallbackAvatar = findAll(fallbackTree, n => n.props?.className === 'kode-bot-avatar')[0]
  assert.ok(fallbackAvatar, 'falls back to circular .kode-bot-avatar when avatar is null')
  assert.equal(fallbackAvatar.props.style.width, '32px')
  const badge = findAll(fallbackTree, n => n.props?.className === 'kode-bot-badge')[0]
  assert.ok(badge, 'renders .kode-bot-badge for unread-only inbox count')
  assert.equal(badge.children[0], 5)
  assert.equal(findAll(fallbackTree, n => n.props?.className === 'kode-bot-line')[0].props['data-bot-state'], 'done')

  // 5. Incognito streaming isolation in PaSidebarCard vs main PA streaming
  harness.setSummary({
    state: {
      name: 'PA',
      avatar: 'gallery/Kode娘',
      sop_rules_count: 12,
      pending_proposals_count: 0,
      pending_inbox_count: 0,
      pa_state: { active_session_cursor: '42', active_runtime_session_id: 'dsh-pa-42' },
      devices: [],
    },
    streaming: true,
    incognitoSessionId: '108',
    incognitoRuntimeSessionId: 'dsh-incog-108',
  })
  harness.setStatuses(new Map([['108', { running: true }], ['dsh-incog-108', { running: true }]]))
  const incognitoCardTree = harness.render({ wide: true })
  assert.equal(
    findAll(incognitoCardTree, n => n.props?.className === 'kode-bot-line')[0].props['data-bot-state'],
    'idle',
    'PaSidebarCard stays idle when incognito session is streaming/running',
  )

  // Main PA session streaming (no incognito) -> shows running
  harness.setSummary({ streaming: true, incognitoSessionId: null, incognitoRuntimeSessionId: null })
  harness.setStatuses(new Map())
  const mainStreamingCardTree = harness.render({ wide: true })
  assert.equal(
    findAll(mainStreamingCardTree, n => n.props?.className === 'kode-bot-line')[0].props['data-bot-state'],
    'running',
    'PaSidebarCard shows running when main PA session is streaming',
  )
  assert.equal(
    findAll(mainStreamingCardTree, n => n.props?.className === 'kode-bot-work-ring').length,
    1,
    'working PA card reuses the shared working blue ring overlay',
  )

  // 6. React #185 safety: repeated re-renders do not churn subscriptions
  const beforeSubs = harness.getSubscribeCounts()
  harness.render({ wide: true })
  harness.render({ wide: true })
  assert.deepEqual(harness.getSubscribeCounts(), beforeSubs, 'useSyncExternalStore subscriptions stay stable across re-renders')
})

const CHROME_PATH = resolveChrome()

test('Headless Chrome: PA card vs Partner card pixel-level parity across dark/light themes × wide/rail/narrow layouts, zero overflow & console errors', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pa-reuse-botcard-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'found Chrome page target')

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    const consoleErrors = []
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
        consoleErrors.push(msg.params.args?.map(a => a.value ?? a.description).join(' '))
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(msg.params?.exceptionDetails?.text || 'uncaught exception')
      }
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
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 2, mobile: false })

    const stylesCss = extractCss(stylesSource)
    const paCss = extractPaCss(paCockpitSource)
    const avatarHtml = (size, state) => `<span class="kode-agent-avatar" style="width:${size}px;height:${size}px;--kode-avatar-dot:${size >= 32 ? 9 : 8}px" data-avatar-state="${state}"><span class="kode-agent-avatar-art" style="background:#334155"></span><span class="kode-agent-avatar-face"></span><span class="kode-agent-avatar-dot"></span></span>`
    const pinSvg = '<svg width="12.5" height="12.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M12 17v5"/></svg>'

    const wideCardHtml = ({ id, name, sub, state, selected, banner, trailingHtml, withPin }) => `
      <div class="kode-bot-line" id="line-${id}" data-bot-state="${state}"${selected ? ' data-selected="true"' : ''}>
        <div class="kode-bot-row kode-bot-item${banner ? ` has-banner is-${banner}` : ''}${selected ? ' is-selected' : ''}" id="row-${id}"${banner === 'image' ? ' style="--kode-bot-banner-img:linear-gradient(115deg,#0e1118 0%,#1f2940 52%,#111827 100%)"' : banner === 'gradient' ? ' style="--kode-bot-banner-bg:linear-gradient(105deg,rgba(88,101,242,.24),rgba(168,85,247,.52))"' : ''}>
          <button type="button" class="kode-bot-open" aria-label="${name}"></button>
          <span class="kode-bot-avatar-frame" id="frame-${id}">${avatarHtml(32, state)}</span>
          <span class="kode-bot-meta">
            <span class="kode-bot-meta-top">
              <span class="kode-bot-name-wrap">
                <span class="kode-bot-name" id="name-${id}">${name}</span>
              </span>
              ${withPin ? '<span class="kode-bot-time">15:30</span>' : ''}
            </span>
            <span class="kode-bot-meta-bottom">
              <span class="kode-bot-sub" id="sub-${id}">${sub}</span>
              ${trailingHtml || ''}
            </span>
          </span>
        </div>
        ${withPin ? `<button type="button" class="kode-bot-pin" aria-pressed="false" aria-label="置顶">${pinSvg}</button>` : ''}
      </div>
    `

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-specific-sidebar-fill: #f2f4f8;
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f7f8fc;
    --dsw-alias-bg-module-platform: #e8ecf4;
    --dsw-alias-interactive-bg-hover: rgba(15,23,42,0.08);
    --dsw-alias-label-primary: #141926;
    --dsw-alias-label-secondary: #4f5970;
    --dsw-alias-label-tertiary: #78829a;
    --dsw-alias-border-l1: rgba(15,23,42,0.16);
    --dsw-alias-border-l2: rgba(15,23,42,0.10);
    --dsw-alias-border-l3: rgba(15,23,42,0.06);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-static-amber-500: #f59e0b;
    --dsw-static-amber-400: #f7ad31;
    --dsw-alias-state-success-primary: #22c55e;
    --dsw-alias-state-success-secondary: #4ed17e;
    --dsw-radius-md: 8px;
  }
  body[data-ds-dark-theme] {
    --dsw-specific-sidebar-fill: #181a20;
    --dsw-alias-bg-base: #111318;
    --dsw-alias-bg-layer-1: #1d212b;
    --dsw-alias-bg-module-platform: #242834;
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.10);
    --dsw-alias-label-primary: #eef2f9;
    --dsw-alias-label-secondary: #a0a9bc;
    --dsw-alias-label-tertiary: #70798f;
    --dsw-alias-border-l1: rgba(255,255,255,0.16);
    --dsw-alias-border-l2: rgba(255,255,255,0.10);
    --dsw-alias-border-l3: rgba(255,255,255,0.06);
  }
  body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); display: flex; gap: 24px; }
  .sidebar-wide { width: 240px; padding: 8px; background: var(--dsw-specific-sidebar-fill); border-radius: 10px; box-sizing: border-box; }
  .sidebar-narrow { width: 52px; padding: 8px 6px; background: var(--dsw-specific-sidebar-fill); border-radius: 16px; box-sizing: border-box; }
  ${stylesCss}
  ${paCss}
  .kode-bot-line, .kode-bot-row { transition: none !important; }
</style>
</head>
<body class="kode-motion-paused">
  <div class="sidebar-wide">
    <div class="kode-unified-workspaces" id="wide-sections-sidebar">
      <div class="kode-pa-sidebar-entry" data-kode-pa-sidebar-card="bot-card-b" data-selected="true">
        <div class="kode-bots-list is-sections">
          ${wideCardHtml({ id: 'pa-sel-pending', name: 'PA · 个人替身超长标题不溢出校验', sub: '已沉淀 12 条 SOP · 2 项提案待审', state: 'awaiting', selected: true, banner: 'image', trailingHtml: '<button type="button" class="kode-pending-badge" id="pa-pending-badge" data-kind="plan-review">2 计划待审</button>', withPin: false })}
          ${wideCardHtml({ id: 'pa-done-unread', name: 'PA', sub: '已沉淀 12 条 SOP · 运行就绪', state: 'done', selected: false, banner: 'image', trailingHtml: '<span class="kode-bot-badge" id="pa-done-badge">3</span>', withPin: false })}
          ${wideCardHtml({ id: 'pa-running', name: 'PA', sub: '已沉淀 12 条 SOP · 运行就绪', state: 'running', selected: false, banner: 'gradient', trailingHtml: '<span class="kode-bot-badge" id="pa-neutral-badge">2</span>', withPin: false })}
        </div>
      </div>
      <section class="kode-bots-section">
        <div class="kode-bots-section-body">
          <div class="kode-bots-list is-sections">
            ${wideCardHtml({ id: 'bot-sel-pending', name: '阿澈 · 伙伴对照卡片', sub: '最近一条测试摘要内容用于对齐验证', state: 'awaiting', selected: true, banner: 'image', trailingHtml: '<button type="button" class="kode-pending-badge" id="bot-pending-badge" data-kind="plan-review">2 计划待审</button>', withPin: true })}
            ${wideCardHtml({ id: 'bot-done-unread', name: '小满', sub: '最近一条测试摘要内容用于对齐验证', state: 'done', selected: false, banner: 'image', trailingHtml: '<span class="kode-bot-badge" id="bot-done-badge">3</span>', withPin: true })}
            ${wideCardHtml({ id: 'bot-running', name: '星澜', sub: '最近一条测试摘要内容用于对齐验证', state: 'running', selected: false, banner: 'gradient', trailingHtml: '<span class="kode-bot-badge" id="bot-neutral-badge">2</span>', withPin: true })}
          </div>
        </div>
      </section>
    </div>
  </div>

  <div class="sidebar-wide">
    <div class="kode-unified-workspaces" id="wide-rail-sidebar">
      <div class="kode-pa-sidebar-entry is-rail" data-kode-pa-sidebar-card="bot-card-b" data-selected="true">
        <div class="kode-bots-list is-rail">
          <div class="kode-bot-pin-rail" role="list">
            <div class="kode-bot-rail-item is-selected" id="pa-rail-item" data-bot-state="awaiting">
              <button type="button" class="kode-bot-rail-open" aria-label="PA">
                <span class="kode-bot-avatar-frame" id="pa-rail-frame">${avatarHtml(36, 'awaiting')}</span>
                <span class="kode-bot-rail-name">PA</span>
              </button>
              <button type="button" class="kode-pending-badge" id="pa-rail-pending" data-kind="plan-review">计划待审</button>
            </div>
          </div>
        </div>
      </div>
      <section class="kode-bots-section">
        <div class="kode-bots-section-body">
          <div class="kode-bots-list is-rail">
            <div class="kode-bot-pin-rail" role="list">
              <div class="kode-bot-rail-item is-selected" id="bot-rail-item" data-bot-state="awaiting">
                <button type="button" class="kode-bot-rail-open" aria-label="阿澈">
                  <span class="kode-bot-avatar-frame" id="bot-rail-frame">${avatarHtml(36, 'awaiting')}</span>
                  <span class="kode-bot-rail-name">阿澈</span>
                </button>
                <button type="button" class="kode-pending-badge" id="bot-rail-pending" data-kind="plan-review">计划待审</button>
              </div>
            </div>
          </div>
        </div>
      </section>
    </div>
  </div>

  <div class="sidebar-narrow">
    <div class="kode-unified-workspaces" data-sidebar-rail="" id="narrow-sidebar">
      <div class="kode-pa-sidebar-entry is-rail-compact" data-kode-pa-sidebar-card="bot-card-b" data-selected="true">
        <div class="kode-bots-rail-compact" role="list">
          <button type="button" class="kode-bots-rail-avatar-btn is-selected" id="pa-narrow-btn" data-bot-state="running" aria-label="PA">
            <span class="kode-bot-avatar-frame" id="pa-narrow-frame">${avatarHtml(28, 'running')}</span>
          </button>
          <span class="kode-bots-rail-pin-divider" id="pa-narrow-sep" aria-hidden="true"></span>
        </div>
      </div>
      <section class="kode-bots-section is-rail-compact">
        <div class="kode-bots-rail-compact" role="list">
          <button type="button" class="kode-bots-rail-avatar-btn is-selected" id="bot-narrow-btn" data-bot-state="running" aria-label="星澜">
            <span class="kode-bot-avatar-frame" id="bot-narrow-frame">${avatarHtml(28, 'running')}</span>
          </button>
        </div>
      </section>
    </div>
  </div>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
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

    const bannerBackdrops = [
      { name: 'dark-image(#0e1118)', rgb: { r: 14, g: 17, b: 24, a: 1 } },
      { name: 'preset:blurple(#5865f2)', rgb: { r: 88, g: 101, b: 242, a: 1 } },
      { name: 'bright-highlight(#eef2f9)', rgb: { r: 238, g: 242, b: 249, a: 1 } },
    ]

    for (const theme of ['light', 'dark']) {
      await evalJs(theme === 'dark'
        ? `document.body.setAttribute('data-ds-dark-theme', 'true')`
        : `document.body.removeAttribute('data-ds-dark-theme')`)
      await new Promise(r => setTimeout(r, 40))

      const m = await evalJs(`(() => {
        const rect = id => {
          const r = document.getElementById(id).getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
        };
        const style = id => {
          const s = getComputedStyle(document.getElementById(id));
          return { color: s.color, bg: s.backgroundColor, boxShadow: s.boxShadow, radius: s.borderRadius, overflow: s.overflow };
        };
        const overflow = id => {
          const el = document.getElementById(id);
          const shell = el.parentElement || el;
          const rootRect = el.getBoundingClientRect();
          const offenders = [...el.querySelectorAll('*')]
            .map(n => { const r = n.getBoundingClientRect(); return { cls: n.className, w: r.width, h: r.height, rightOver: Math.round((r.right - rootRect.right) * 10) / 10, leftOver: Math.round((rootRect.left - r.left) * 10) / 10 }; })
            .filter(x => (x.w > 0 || x.h > 0) && (x.rightOver > 0.5 || x.leftOver > 0.5));
          return { scrollW: el.scrollWidth, clientW: el.clientWidth, shellScrollW: shell.scrollWidth, shellClientW: shell.clientWidth, offenders };
        };
        return {
          paSelRow: rect('row-pa-sel-pending'),
          botSelRow: rect('row-bot-sel-pending'),
          paDoneRow: rect('row-pa-done-unread'),
          botDoneRow: rect('row-bot-done-unread'),
          paRunRow: rect('row-pa-running'),
          botRunRow: rect('row-bot-running'),
          paFrame: rect('frame-pa-done-unread'),
          botFrame: rect('frame-bot-done-unread'),
          paFrameStyle: style('frame-pa-done-unread'),
          botFrameStyle: style('frame-bot-done-unread'),
          paPending: style('pa-pending-badge'),
          botPending: style('bot-pending-badge'),
          paDoneBadge: style('pa-done-badge'),
          botDoneBadge: style('bot-done-badge'),
          paNeutralBadge: style('pa-neutral-badge'),
          botNeutralBadge: style('bot-neutral-badge'),
          paRailItem: rect('pa-rail-item'),
          botRailItem: rect('bot-rail-item'),
          paRailFrame: rect('pa-rail-frame'),
          botRailFrame: rect('bot-rail-frame'),
          paRailFrameStyle: style('pa-rail-frame'),
          botRailFrameStyle: style('bot-rail-frame'),
          paNarrowBtn: rect('pa-narrow-btn'),
          botNarrowBtn: rect('bot-narrow-btn'),
          paNarrowSep: rect('pa-narrow-sep'),
          paNarrowFrameStyle: style('pa-narrow-frame'),
          botNarrowFrameStyle: style('bot-narrow-frame'),
          wideOverflow: overflow('wide-sections-sidebar'),
          railOverflow: overflow('wide-rail-sidebar'),
          narrowOverflow: overflow('narrow-sidebar'),
          paNarrowEntrySw: document.querySelector('#narrow-sidebar .kode-pa-sidebar-entry').scrollWidth,
          botNarrowSecSw: document.querySelector('#narrow-sidebar .kode-bots-section').scrollWidth,
          paPinCount: document.querySelectorAll('.kode-pa-sidebar-entry .kode-bot-pin').length,
          busyCount: document.querySelectorAll('.kode-bot-busy, .kode-pa-nebula-dot').length,
        };
      })()`)

      assert.equal(m.paPinCount, 0, `${theme}: PA card renders zero pin buttons`)
      assert.equal(m.busyCount, 0, `${theme}: zero .kode-bot-busy or .kode-pa-nebula-dot nodes`)

      // Fixed 50px height & exact horizontal geometry alignment between PA and Partner wide cards
      for (const [paR, botR, label] of [
        [m.paSelRow, m.botSelRow, 'selected'],
        [m.paDoneRow, m.botDoneRow, 'done'],
        [m.paRunRow, m.botRunRow, 'running'],
      ]) {
        assert.ok(Math.abs(paR.height - 50) <= 0.5, `${theme}/${label}: PA card height must be 50px, got ${paR.height}`)
        assert.ok(Math.abs(paR.height - botR.height) <= 0.5, `${theme}/${label}: PA vs Partner height mismatch`)
        assert.ok(Math.abs(paR.left - botR.left) <= 0.5, `${theme}/${label}: PA left (${paR.left}) != Partner left (${botR.left})`)
        assert.ok(Math.abs(paR.width - botR.width) <= 0.5, `${theme}/${label}: PA width (${paR.width}) != Partner width (${botR.width})`)
      }

      // Circular avatar frame matches Partner pixel-for-pixel
      assert.ok(Math.abs(m.paFrame.width - m.paFrame.height) <= 0.5, `${theme}: PA avatar frame must be circular`)
      assert.ok(Math.abs(m.paFrame.width - m.botFrame.width) <= 0.5, `${theme}: PA avatar frame width matches Partner`)
      assert.ok(Math.abs(m.paFrame.left - m.botFrame.left) <= 0.5, `${theme}: PA avatar frame left aligns with Partner`)
      assert.equal(m.paFrameStyle.radius, m.botFrameStyle.radius, `${theme}: PA avatar frame border-radius matches Partner`)

      // Badge color parity + WCAG AA >= 4.5:1 on banner
      assert.equal(m.paPending.color, m.botPending.color, `${theme}: PA plan-review PendingBadge color matches Partner`)
      assert.equal(m.paPending.bg, m.botPending.bg, `${theme}: PA plan-review PendingBadge bg matches Partner`)
      assert.equal(m.paDoneBadge.color, m.botDoneBadge.color, `${theme}: PA done badge color matches Partner`)
      assert.equal(m.paDoneBadge.bg, m.botDoneBadge.bg, `${theme}: PA done badge bg matches Partner`)
      assert.equal(m.paNeutralBadge.color, m.botNeutralBadge.color, `${theme}: PA neutral badge color matches Partner`)
      assert.equal(m.paNeutralBadge.bg, m.botNeutralBadge.bg, `${theme}: PA neutral badge bg matches Partner`)

      for (const [label, pair] of [
        ['PA plan-review on dark image banner', m.paPending],
        ['PA done unread on dark image banner', m.paDoneBadge],
        ['PA neutral unread on gradient banner', m.paNeutralBadge],
      ]) {
        const fg = parseRgba(pair.color)
        const bg = parseRgba(pair.bg)
        assert.ok(fg && bg, `${theme}/${label}: valid RGBA`)
        for (const backdrop of bannerBackdrops) {
          const effBg = compositeOver(bg, backdrop.rgb)
          const effFg = compositeOver(fg, effBg)
          const ratio = contrastRatio(effFg, effBg)
          assert.ok(ratio >= 4.5, `${theme}/${label} over ${backdrop.name}: WCAG contrast ${ratio.toFixed(2)}:1 < 4.5:1`)
        }
      }

      // Wide compact rail layout alignment & selected ring parity
      assert.ok(Math.abs(m.paRailItem.left - m.botRailItem.left) <= 0.5, `${theme}: PA rail item left aligns with Partner`)
      assert.ok(Math.abs(m.paRailItem.width - m.botRailItem.width) <= 0.5, `${theme}: PA rail item width matches Partner (56px)`)
      assert.ok(Math.abs(m.paRailFrame.width - m.botRailFrame.width) <= 0.5, `${theme}: PA rail avatar frame matches Partner`)
      assert.equal(m.paRailFrameStyle.boxShadow, m.botRailFrameStyle.boxShadow, `${theme}: PA rail selected ring matches Partner`)

      // Narrow collapsed rail layout alignment, divider clearance & selected ring parity
      assert.ok(Math.abs(m.paNarrowBtn.left - m.botNarrowBtn.left) <= 0.5, `${theme}: PA narrow button left aligns with Partner`)
      assert.ok(Math.abs(m.paNarrowBtn.width - 38) <= 0.5 && Math.abs(m.paNarrowBtn.height - 38) <= 0.5, `${theme}: PA narrow button is 38x38 (S1)`)
      assert.ok(m.paNarrowBtn.bottom <= m.paNarrowSep.top + 0.5, `${theme}: PA narrow divider sits cleanly below PA button`)
      assert.ok(m.paNarrowSep.bottom <= m.botNarrowBtn.top + 0.5, `${theme}: PA narrow divider sits cleanly above Partner button`)
      assert.equal(m.paNarrowFrameStyle.boxShadow, m.botNarrowFrameStyle.boxShadow, `${theme}: PA narrow selected ring matches Partner`)

      const expectedSelRgb = theme === 'dark' ? 'rgb(238, 242, 250)' : 'rgb(24, 34, 53)'
      assert.ok(m.paRailFrameStyle.boxShadow.includes(expectedSelRgb), `${theme}: PA rail selected ring uses ${expectedSelRgb}`)
      assert.ok(m.paNarrowFrameStyle.boxShadow.includes(expectedSelRgb), `${theme}: PA narrow selected ring uses ${expectedSelRgb}`)

      // Zero horizontal overflow in all 3 sidebar containers (outer .sidebar-wide holds full 6.5x15px ▶ pointer without clipping)
      assert.ok(m.wideOverflow.shellScrollW <= m.wideOverflow.shellClientW + 1, `${theme}: outer wide sidebar must not overflow (${m.wideOverflow.shellScrollW} > ${m.wideOverflow.shellClientW})`)
      assert.deepEqual(m.wideOverflow.offenders, [], `${theme}: zero child card element bounds overflow in wide sidebar`)
      assert.ok(m.railOverflow.scrollW <= m.railOverflow.clientW + 1, `${theme}: rail sidebar must not overflow (${m.railOverflow.scrollW} > ${m.railOverflow.clientW})`)
      assert.deepEqual(m.narrowOverflow.offenders, [], `${theme}: zero element bounds overflow in narrow sidebar`)
      assert.equal(m.paNarrowEntrySw, m.botNarrowSecSw, `${theme}: PA narrow entry scrollWidth matches Partner section identically`)

      // Hover height stability on PA wide card
      await cdp('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: m.paDoneRow.left + 24,
        y: m.paDoneRow.top + m.paDoneRow.height / 2,
      })
      await new Promise(r => setTimeout(r, 30))
      const hoverHeight = await evalJs(`document.getElementById('row-pa-done-unread').getBoundingClientRect().height`)
      assert.ok(Math.abs(hoverHeight - 50) <= 0.5, `${theme}: PA card hover height stays fixed at 50px, got ${hoverHeight}`)
    }

    assert.deepEqual(consoleErrors, [], 'zero console errors or uncaught exceptions in Headless Chrome')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
