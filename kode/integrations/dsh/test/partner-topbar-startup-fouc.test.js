/**
 * Cold-start partner topbar zero-FOUC regression suite (Fixes A + B + C + D).
 * Verifies localStorage optimistic hints (LRU, local-only, authoritative pruning),
 * synchronous useLayoutEffect data-kode-topbar="partner" + CSS :has() fallback,
 * settling phase zero-48px-jump floating header, and hasSceneHint transparent header.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readSection } from '../scripts/client-section.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createPartnerTopbarLayout } from '../src/partner-topbar-layout.js'
import { botsView, mainSessions, registerBotsApi } from '../src/bots-api.js'
import * as headlessChrome from './headless-chrome.js'

const { launchHeadlessChrome, resolveChrome } = headlessChrome
const skipChrome = !resolveChrome()
  ? 'headless Chrome is not installed'
  : launchHeadlessChrome ? false : 'test/headless-chrome.js does not export launchHeadlessChrome() yet'

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const agentClientSource = read('../src/agent-client.js')
const botStatusSource = read('../src/agent-client/bot-status.js')
const botProfileSource = read('../src/agent-client/bot-profile.js')
const partnerTopbarSource = read('../src/agent-client/partner-topbar.js')
const paCockpitSource = read('../src/agent-client/pa-cockpit.js')
const paBridgeSource = read('../src/agent-client/pa-session-bridge.js')
const paPartnerSource = read('../src/agent-client/pa-partner.js')
const sessionAppearanceSource = read('../src/agent-client/session-appearance.js')
const stylesSource = readSection('styles.js')

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = endMarker ? source.indexOf(endMarker, start) : source.length
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

function createMemoryStorage(initial = {}) {
  const store = new Map(Object.entries(initial))
  return {
    get length() { return store.size },
    key(index) { return [...store.keys()][index] ?? null },
    getItem(key) { return store.has(key) ? store.get(key) : null },
    setItem(key, value) { store.set(String(key), String(value)) },
    removeItem(key) { store.delete(String(key)) },
    clear() { store.clear() },
    _rawMap: store,
  }
}

function createHookRuntime() {
  let stateIndex = 0
  let states = []
  let layoutEffects = []
  let passiveEffects = []
  let layoutCleanups = []
  let passiveCleanups = []
  let pendingLayout = []
  let pendingPassive = []
  const subs = new Set()

  const depsChanged = (prev, next) => {
    if (!prev || !next || prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i++) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const hooks = {
    useState(initial) {
      const idx = stateIndex++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      const setState = next => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next
      }
      return [states[idx], setState]
    },
    useRef(initial) {
      const idx = stateIndex++
      if (!(idx in states)) states[idx] = { current: initial }
      return states[idx]
    },
    useMemo(factory, deps) {
      const idx = stateIndex++
      const prev = states[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        states[idx] = { deps, value: factory() }
      }
      return states[idx].value
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const idx = stateIndex++
      const prev = passiveEffects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        passiveEffects[idx] = { deps }
        pendingPassive.push({ idx, fn })
      }
    },
    useLayoutEffect(fn, deps) {
      const idx = stateIndex++
      const prev = layoutEffects[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        layoutEffects[idx] = { deps }
        pendingLayout.push({ idx, fn })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const idx = stateIndex++
      if (!states[idx]) {
        const unsub = subscribe(() => {})
        states[idx] = { unsub }
        if (typeof unsub === 'function') subs.add(unsub)
      }
      return getSnapshot()
    },
  }

  return {
    hooks,
    begin() {
      stateIndex = 0
      pendingLayout = []
      pendingPassive = []
    },
    flushLayout() {
      const batch = pendingLayout.splice(0)
      for (const { idx, fn } of batch) {
        layoutCleanups[idx]?.()
        layoutCleanups[idx] = typeof fn === 'function' ? fn() : undefined
      }
      return batch.length
    },
    flushPassive() {
      const batch = pendingPassive.splice(0)
      for (const { idx, fn } of batch) {
        passiveCleanups[idx]?.()
        passiveCleanups[idx] = typeof fn === 'function' ? fn() : undefined
      }
      return batch.length
    },
    unmount() {
      for (const cleanup of layoutCleanups) cleanup?.()
      for (const cleanup of passiveCleanups) cleanup?.()
      for (const unsub of subs) unsub?.()
      layoutCleanups = []
      passiveCleanups = []
      states = []
      layoutEffects = []
      passiveEffects = []
      pendingLayout = []
      pendingPassive = []
      subs.clear()
    },
  }
}

function createColdStartHarness({
  localStorage = createMemoryStorage(),
  host = 'local',
  avatarSnapshot = { avatars: [], loaded: false, error: '' },
  backgroundMode = 'still',
  catalogById = {},
  treeLinks = [],
  includeDocument = true,
  hookRuntime = createHookRuntime(),
} = {}) {
  const hostListeners = new Set()
  const transport = {
    current: host,
    path: p => p,
    subscribe(fn) { hostListeners.add(fn); return () => hostListeners.delete(fn) },
    getSnapshot() { return { current: this.current, switching: false } },
    setHost(next) { this.current = next; for (const fn of hostListeners) fn() },
  }
  const avatarListeners = new Set()
  let currentAvatarSnap = avatarSnapshot
  let currentBgMode = backgroundMode
  let currentCatalog = catalogById
  let currentLinks = treeLinks

  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() })
  const React = {
    Fragment: Symbol.for('react.fragment'),
    createElement: h,
    startTransition: fn => fn(),
    ...hookRuntime.hooks,
  }

  const fakeWindow = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    kodeHost: { request() {} },
  }
  const fakeDocument = includeDocument ? { hidden: false, addEventListener() {}, removeEventListener() {} } : undefined

  const scope = {
    React,
    h,
    ...hookRuntime.hooks,
    localStorage,
    window: fakeWindow,
    document: fakeDocument,
    transport,
    kodeT: key => key,
    kodeEmbedded: () => false,
    fetchHost: async () => { throw new Error('unexpected network in cold-start unit test') },
    parseHostJson: r => r.json(),
    stopBotsPartialPoll() {},
    followBotsPartial() {},
    followBotsFreshness() {},
    followBotNotifications() {},
    refreshBots: async () => {},
    refreshPaSummary: async () => {},
    avatarContext: {
      sessions: { list: { getSnapshot: () => ({ byId: currentCatalog }), subscribe: () => () => {} } },
      get: () => undefined,
    },
    avatarSnapshot: currentAvatarSnap,
    useAvatarLibrary: () => currentAvatarSnap,
    findAvatarArtwork: (avatars, id) => (avatars ?? []).find(row => row?.id === id || row?.aliases?.includes?.(id)),
    backgroundDisplay: () => currentBgMode,
    useTransportHostState: () => hookRuntime.hooks.useSyncExternalStore(
      fn => transport.subscribe(fn),
      () => transport.getSnapshot(),
    ),
    useSessionTreeLinks: () => currentLinks,
    useSessionCatalog: select => (typeof select === 'function' ? select(currentCatalog) : currentCatalog),
    sessionTreeStore: { get links() { return currentLinks } },
    workspaceDirectoryStore: { getSnapshot: () => ({ current: transport.current, hosts: [{ id: 'local', sessions: [] }] }) },
    partnerTopbarLayout: createPartnerTopbarLayout(),
    useBotAvatarStatus: () => 'idle',
    BotAvatar: ({ bot, size }) => h('span', { 'data-bot-avatar': bot?.id, 'data-bot-kind': bot?.kind, 'data-size': size }),
    Menu: ({ children, anchor }) => h('div', { 'data-menu': '' }, anchor, children),
    MenuItemButton: ({ children, onSelect }) => h('button', { onClick: onSelect }, children),
    Tooltip: ({ children }) => children,
  }

  const botsStoreSlice = between(botProfileSource, '  let botsSnapshot = {', '  async function refreshBots(')
  const useBotsSlice = between(botProfileSource, '  function useBotsData(', '  // Lucide Heart')
  const botOfSessionSlice = between(botProfileSource, '  function botOfSession(', '  const sessionViewOpeners =')
  const hintsAndHeaderSlice = between(botProfileSource, '  // Cold-start optimistic topbar hints', '  function BotSettingsViewBridge(')
  const paHelpersSlice = between(paBridgeSource, '  function normalizePaSessionId(', '  function buildPaMessageRequest(')
  const paStoreSlice = between(paBridgeSource, '  let paSummarySnap =', '  function sendPaSessionMessage(')
  const paPublishSlice = between(paCockpitSource, '  function publishPaSummary(', '  function buildPaIdentityUpdate(')
  const paSubSlice = between(paCockpitSource, '  const subscribePaSummary =', '  // Icon 1:')
  const paPartnerSlice = between(paPartnerSource, '  function paMainRuntime(', '  function openPaBoard(')
  const partnerTopbarSlice = between(partnerTopbarSource, '  const PARTNER_TOPBAR_OVERFLOW_ICON =', '')

  const code = [
    botStatusSource,
    'const DEFAULT_PA_NAME = "Kira"; const DEFAULT_PA_AVATAR = "gallery/Kode娘";',
    'let pendingBotSettings = null;',
    botsStoreSlice,
    useBotsSlice,
    botOfSessionSlice,
    paHelpersSlice,
    paStoreSlice,
    paPublishSlice,
    paSubSlice,
    paPartnerSlice,
    hintsAndHeaderSlice,
    partnerTopbarSlice,
    `return {
      PARTNER_TOPBAR_HINTS_KEY,
      MAX_PARTNER_TOPBAR_HINTS,
      publishBots,
      botsStore,
      botOfSession,
      publishPaSummary,
      getPaSummarySnapshot,
      getPartnerTopbarHint,
      upsertPartnerTopbarHint,
      deletePartnerTopbarHint,
      updatePartnerTopbarHintScene,
      syncPartnerTopbarHintsFromBots,
      syncPartnerTopbarHintFromPa,
      resolvePartnerTopbarHint,
      isPartnerTopbarHintStale,
      usePartnerConversationViews,
      BotSettingsHeader,
      PartnerLiquidGlassHeader,
    }`,
  ].join('\n')

  const keys = Object.keys(scope)
  const api = new Function(...keys, code)(...keys.map(k => scope[k]))

  return {
    api,
    transport,
    localStorage,
    hookRuntime,
    setAvatarSnapshot(next) {
      currentAvatarSnap = next
      Object.assign(avatarSnapshot, next)
    },
    setBackgroundMode(next) { currentBgMode = next },
    setCatalogById(next) { currentCatalog = next },
    setTreeLinks(next) { currentLinks = next },
  }
}

test('Fix A storage contract: publishBots & publishPaSummary persist compact local-only LRU hints, exclude incognito, and prune deleted/rebound entries', () => {
  const storage = createMemoryStorage()
  const avatarSnap = {
    loaded: true,
    error: '',
    avatars: [
      { id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' },
      { id: 'plain-bot' },
    ],
  }
  const { api } = createColdStartHarness({ localStorage: storage, avatarSnapshot: avatarSnap })

  // 1. Local publishBots stores minimal non-sensitive fields and drops secrets/persona/data URI avatars.
  api.publishBots({
    data: {
      bots: [
        {
          id: 'bot-a',
          name: '立华奏',
          avatar: 'kanade',
          agent_type: 'claude',
          main_session_id: 'sess-main-a',
          home: '/Users/dev/.kode/bots/kanade',
          persona: 'TOP SECRET PERSONA',
          env: { API_KEY: 'secret-token' },
          sessions: [{ id: 'sess-child-a' }],
        },
        {
          id: 'bot-b',
          name: 'DataUriBot',
          avatar: 'data:image/png;base64,AAAA',
          agent_type: 'codex',
          main_session_id: 'sess-main-b',
          sessions: [],
        },
      ],
    },
    error: '',
  }, 'local')

  const rawStored = storage.getItem(api.PARTNER_TOPBAR_HINTS_KEY)
  assert.ok(rawStored, 'local publishBots writes cold-start hints to localStorage')
  assert.doesNotMatch(rawStored, /TOP SECRET PERSONA|secret-token|data:image\/png/, 'sensitive fields & data URIs are stripped')

  const hintMainA = api.getPartnerTopbarHint('sess-main-a', 'local')
  assert.deepEqual(hintMainA, {
    kind: 'bot',
    bot: {
      id: 'bot-a',
      name: '立华奏',
      avatar: 'kanade',
      agent_type: 'claude',
      main_session_id: 'sess-main-a',
      home: '/Users/dev/.kode/bots/kanade',
    },
    hasScene: true,
  })
  assert.equal(api.getPartnerTopbarHint('sess-child-a', 'local')?.bot?.id, 'bot-a')
  assert.equal(api.getPartnerTopbarHint('sess-main-b', 'local')?.bot?.avatar, undefined, 'inline data: URI avatar is omitted')
  assert.equal(api.getPartnerTopbarHint('sess-main-a', 'ssh/m4'), null, 'remote host read strictly ignores local hints')

  // 2. Remote host publishBots must NEVER write hints into localStorage.
  api.publishBots({
    data: { bots: [{ id: 'remote-bot', name: 'Remote', main_session_id: 'sess-remote', sessions: [] }] },
    error: '',
  }, 'ssh/m4')
  assert.equal(api.getPartnerTopbarHint('sess-remote', 'local'), null, 'remote publishBots never writes local hints')

  // 3. Partial roster keeps existing child hint when bot still exists, but immediately prunes deleted bot.
  api.publishBots({
    data: {
      partial: true,
      bots: [{ id: 'bot-a', name: '立华奏', avatar: 'kanade', main_session_id: 'sess-main-a', sessions: [] }],
    },
    error: '',
  }, 'local')
  assert.equal(api.getPartnerTopbarHint('sess-child-a', 'local')?.bot?.id, 'bot-a', 'partial roster keeps still-live bot child hint')
  assert.equal(api.getPartnerTopbarHint('sess-main-b', 'local'), null, 'partial roster immediately prunes deleted bot-b')

  // 4. Full roster prunes sessions no longer owned by any bot (rebound / unlinked).
  api.publishBots({
    data: {
      partial: false,
      bots: [{ id: 'bot-a', name: '立华奏', avatar: 'kanade', main_session_id: 'sess-new-main-a', sessions: [] }],
    },
    error: '',
  }, 'local')
  assert.equal(api.getPartnerTopbarHint('sess-main-a', 'local'), null, 'old rebound main session hint is pruned')
  assert.equal(api.getPartnerTopbarHint('sess-child-a', 'local'), null, 'old unlinked child session hint is pruned')
  assert.equal(api.getPartnerTopbarHint('sess-new-main-a', 'local')?.bot?.main_session_id, 'sess-new-main-a')

  // 5. PA summary persists main PA session hint, excludes incognito, and prunes on rotation/unavailable.
  api.publishPaSummary({
    loaded: true,
    unavailable: false,
    incognitoSessionId: '999',
    incognitoRuntimeSessionId: 'pa-incognito-rt',
    state: {
      name: 'Kira',
      avatar: 'kanade',
      pa_state: { active_session_cursor: '42', active_runtime_session_id: 'pa-rt-1' },
    },
  })
  assert.equal(api.getPartnerTopbarHint('pa-rt-1', 'local')?.kind, 'pa')
  assert.equal(api.getPartnerTopbarHint('pa-rt-1', 'local')?.bot?.kind, 'pa')
  assert.equal(api.getPartnerTopbarHint('42', 'local')?.kind, 'pa')
  assert.equal(api.getPartnerTopbarHint('999', 'local'), null, 'incognito session is never persisted')
  assert.equal(api.getPartnerTopbarHint('pa-incognito-rt', 'local'), null, 'incognito runtime session is never persisted')

  api.publishPaSummary({ loaded: true, unavailable: true, state: null })
  assert.equal(api.getPartnerTopbarHint('pa-rt-1', 'local'), null, 'unavailable PA prunes all PA hints')
  assert.equal(api.getPartnerTopbarHint('42', 'local'), null, 'unavailable PA prunes all PA alias hints')

  // 6. LRU cap trims oldest entries once count exceeds MAX_PARTNER_TOPBAR_HINTS (128).
  for (let i = 0; i < api.MAX_PARTNER_TOPBAR_HINTS + 10; i++) {
    api.upsertPartnerTopbarHint(`lru-sess-${i}`, {
      kind: 'bot',
      bot: { id: `bot-${i}`, name: `Bot ${i}`, main_session_id: `lru-sess-${i}` },
    }, 'local')
  }
  const parsed = JSON.parse(storage.getItem(api.PARTNER_TOPBAR_HINTS_KEY))
  assert.equal(parsed.entries.length, api.MAX_PARTNER_TOPBAR_HINTS, 'LRU map is strictly capped at 128 entries')
  assert.equal(api.getPartnerTopbarHint('lru-sess-0', 'local'), null, 'oldest LRU entry is evicted')
  assert.equal(api.getPartnerTopbarHint(`lru-sess-${api.MAX_PARTNER_TOPBAR_HINTS + 9}`, 'local')?.bot?.id, `bot-${api.MAX_PARTNER_TOPBAR_HINTS + 9}`)
})

test('Fix A + B + D cold-start render: first frame renders PartnerLiquidGlassHeader (0 native fallback), syncs data-kode-topbar="partner" in useLayoutEffect, ignores remote host, and falls back + prunes on delete/rebind', () => {
  const storage = createMemoryStorage()
  const seed = createColdStartHarness({
    localStorage: storage,
    avatarSnapshot: { loaded: true, error: '', avatars: [{ id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' }] },
  })
  // Seed cold-start hints as if from a previous app session.
  seed.api.publishBots({
    data: {
      bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', agent_type: 'claude', main_session_id: 'sess-k1', sessions: [{ id: 'sess-k-child' }] }],
    },
    error: '',
  }, 'local')
  seed.api.publishPaSummary({
    loaded: true,
    unavailable: false,
    state: { name: 'Kira', avatar: 'kanade', pa_state: { active_runtime_session_id: 'sess-pa-1' } },
  })

  // --- Fresh cold-start instance (botsSnapshot.data === null, paSummarySnap.loaded === false, avatarSnapshot.loaded === false) ---
  const cold = createColdStartHarness({
    localStorage: storage,
    avatarSnapshot: { loaded: false, error: '', avatars: [] },
    backgroundMode: 'still',
  })
  const NativeHeader = () => null
  const allTabs = [
    { id: 'chat', label: '对话' },
    { id: 'kode-bot-settings', label: '设置' },
  ]
  const rawUseViews = select => select(allTabs)

  const renderHeader = sessionId => {
    cold.hookRuntime.begin()
    const el = cold.api.BotSettingsHeader({
      native: NativeHeader,
      sessionId,
      renderSlot: () => null,
      selectView: () => {},
      useConversationViews: rawUseViews,
    })
    return el
  }

  // 1. Frame 1 for bot main session: straight to PartnerLiquidGlassHeader with hasSceneHint=true & Settings tab preserved!
  const firstFrame = renderHeader('sess-k1')
  assert.equal(firstFrame.type, cold.api.PartnerLiquidGlassHeader, 'cold-start frame 1 renders PartnerLiquidGlassHeader directly with zero native fallback')
  assert.equal(firstFrame.props.bot.id, 'kanade')
  assert.equal(firstFrame.props.bot.name, '立华奏')
  assert.equal(firstFrame.props.hasSceneHint, true, 'hasSceneHint is true before avatar library finishes loading')
  assert.deepEqual(firstFrame.props.useConversationViews(v => v).map(v => v.id), ['chat', 'kode-bot-settings'], 'kode-bot-settings tab stays present on frame 1')

  // 2. Verify PartnerLiquidGlassHeader stamps data-kode-topbar="partner" synchronously inside useLayoutEffect (before passive useEffect).
  const topbarHooks = createHookRuntime()
  const topbarHarness = createColdStartHarness({ localStorage: storage, hookRuntime: topbarHooks, includeDocument: true })
  const phaseAttrs = new Map()
  const fakePhase = {
    setAttribute(k, v) { phaseAttrs.set(k, String(v)) },
    removeAttribute(k) { phaseAttrs.delete(k) },
  }
  topbarHooks.begin()
  const barNode = topbarHarness.api.PartnerLiquidGlassHeader({
    bot: firstFrame.props.bot,
    sessionId: 'sess-k1',
    hasSceneHint: true,
    renderSlot: () => null,
    selectView: () => {},
    useConversationViews: rawUseViews,
  })
  assert.equal(barNode.props['data-kode-partner-topbar'], '', 'root renders [data-kode-partner-topbar]')
  assert.equal(barNode.props['data-kode-scene-hint'], '', 'root renders [data-kode-scene-hint] when hasSceneHint=true')
  // Attach ref to fake DOM row whose closest('[data-phase]') returns fakePhase.
  barNode.props.ref.current = { closest: sel => (sel === '[data-phase]' ? fakePhase : null) }
  assert.equal(phaseAttrs.get('data-kode-topbar'), undefined)
  topbarHooks.flushLayout()
  assert.equal(phaseAttrs.get('data-kode-topbar'), 'partner', 'useLayoutEffect stamps data-kode-topbar="partner" BEFORE passive useEffect / first paint')
  topbarHooks.unmount()
  assert.equal(phaseAttrs.has('data-kode-topbar'), false, 'layout cleanup removes data-kode-topbar on unmount')

  // 3. SSR / no-DOM fallback: when document is undefined, uses useEffect instead of useLayoutEffect.
  const ssrHooks = createHookRuntime()
  const ssrHarness = createColdStartHarness({ localStorage: storage, hookRuntime: ssrHooks, includeDocument: false })
  ssrHooks.begin()
  ssrHarness.api.PartnerLiquidGlassHeader({
    bot: firstFrame.props.bot,
    sessionId: 'sess-k1',
    renderSlot: () => null,
    selectView: () => {},
    useConversationViews: rawUseViews,
  })
  assert.equal(ssrHooks.flushLayout(), 0, 'SSR/no-DOM environment never schedules useLayoutEffect')
  assert.ok(ssrHooks.flushPassive() >= 1, 'SSR/no-DOM environment safely falls back to useEffect')
  ssrHooks.unmount()

  // 4. Remote host strictly ignores local cold-start hints.
  cold.transport.setHost('ssh/dev-box')
  const remoteFrame = renderHeader('sess-k1')
  assert.equal(remoteFrame.type, NativeHeader, 'remote host strictly ignores cold-start hint and renders native header')
  assert.deepEqual(remoteFrame.props.useConversationViews(v => v).map(v => v.id), ['chat'], 'remote host strips kode-bot-settings')

  // Switch back to local: hint works again while authoritative roster is still pending.
  cold.transport.setHost('local')
  assert.equal(renderHeader('sess-k1').type, cold.api.PartnerLiquidGlassHeader)

  // Background preference 'off' disables hasSceneHint immediately.
  cold.setBackgroundMode('off')
  assert.equal(renderHeader('sess-k1').props.hasSceneHint, false, 'backgroundDisplay() === "off" suppresses hasSceneHint')
  cold.setBackgroundMode('still')

  // Avatar library loading alone must NOT drop hasSceneHint before authoritative roster converges (!matched).
  cold.setAvatarSnapshot({ loaded: true, error: '', avatars: [{ id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' }] })
  assert.equal(renderHeader('sess-k1').props.hasSceneHint, true, 'avatar library ready keeps hasSceneHint alive while roster/match is still pending')

  // Once authoritative roster converges (partial: false + matched) alongside loaded avatar library, hasSceneHint hands off cleanly to real [data-kode-scene].
  cold.api.publishBots({
    data: {
      partial: false,
      bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', agent_type: 'claude', main_session_id: 'sess-k1', sessions: [{ id: 'sess-k-child' }] }],
    },
    error: '',
  }, 'local')
  assert.equal(renderHeader('sess-k1').props.hasSceneHint, false, 'authoritative match + loaded avatar library clears hasSceneHint')

  // 5. Partial roster keeps child session hint alive without flicker; full roster deletes/rebinds cleanly.
  const childCold = createColdStartHarness({ localStorage: storage })
  const renderChild = () => {
    childCold.hookRuntime.begin()
    return childCold.api.BotSettingsHeader({
      native: NativeHeader,
      sessionId: 'sess-k-child',
      renderSlot: () => null,
      selectView: () => {},
      useConversationViews: rawUseViews,
    })
  }
  assert.equal(renderChild().type, childCold.api.PartnerLiquidGlassHeader, 'child cold-start frame 1 uses hint')
  childCold.api.publishBots({
    data: { partial: true, bots: [{ id: 'kanade', name: '立华奏', main_session_id: 'sess-k1', sessions: [] }] },
    error: '',
  }, 'local')
  assert.equal(renderChild().type, childCold.api.PartnerLiquidGlassHeader, 'partial roster preserves child hint without mid-load FOUC')

  // Authoritative full roster returns with bot deleted -> immediate fallback to native + hint pruned!
  childCold.api.publishBots({ data: { partial: false, bots: [] }, error: '' }, 'local')
  const afterDelete = renderChild()
  childCold.hookRuntime.flushPassive()
  assert.equal(afterDelete.type, NativeHeader, 'deleted partner immediately falls back to native header')
  assert.deepEqual(afterDelete.props.useConversationViews(v => v).map(v => v.id), ['chat'], 'deleted partner strips kode-bot-settings')
  assert.equal(childCold.api.getPartnerTopbarHint('sess-k-child', 'local'), null, 'deleted partner hint is removed from localStorage')
  assert.equal(childCold.api.getPartnerTopbarHint('sess-k1', 'local'), null, 'deleted partner main hint is removed from localStorage')

  // 6. PA cold start: renders PartnerLiquidGlassHeader while !paSummarySnap.loaded, falls back & prunes when PA is unavailable.
  const paCold = createColdStartHarness({ localStorage: storage })
  const renderPa = () => {
    paCold.hookRuntime.begin()
    return paCold.api.BotSettingsHeader({
      native: NativeHeader,
      sessionId: 'sess-pa-1',
      renderSlot: () => null,
      selectView: () => {},
      useConversationViews: rawUseViews,
    })
  }
  const paFirst = renderPa()
  assert.equal(paFirst.type, paCold.api.PartnerLiquidGlassHeader, 'PA cold-start frame 1 renders PartnerLiquidGlassHeader via hint')
  assert.equal(paFirst.props.bot.kind, 'pa')
  paCold.api.publishPaSummary({ loaded: true, unavailable: true, state: null })
  const paAfterUnavailable = renderPa()
  paCold.hookRuntime.flushPassive()
  assert.equal(paAfterUnavailable.type, NativeHeader, 'PA unavailable authoritative response falls back to native header')
  assert.equal(paCold.api.getPartnerTopbarHint('sess-pa-1', 'local'), null, 'stale PA hint is pruned from localStorage')
})

test('Fix A startup eager fetch & Fix C ConversationBackground data-kode-topbar-hint stamping', async () => {
  // 1. agent-client.js apply(ctx) kicks off refreshBots() immediately on local host without retainedBy.mainView gate.
  const compiled = await readAgentClientSource()
  const loaderBlock = between(agentClientSource, "    ctx.effect(() => {\n      if (botsSnapshot.data || botsPending", "    wrapSlot(ctx, 'conversation.session.header'")
  assert.match(loaderBlock, /void refreshBots\(\)/, 'apply(ctx) eagerly calls refreshBots() on local host')
  assert.doesNotMatch(loaderBlock, /retainedBy\?\.mainView/, 'startup refreshBots() no longer waits for retainedBy.mainView > 0')
  assert.match(compiled, /if \(current === 'local' && !botsSnapshot\.data && !botsPending\) void refreshBots\(\)/, 'switching back to local host triggers refreshBots()')

  // 2. ConversationBackground stamps data-kode-topbar-hint="partner" synchronously in useLayoutEffect on cold-start hint
  //    and updates hasScene once library + avatarState settle.
  const hooks = createHookRuntime()
  const attrs = new Map()
  const fakeRoot = {
    style: { setProperty() {}, removeProperty() {} },
    ownerDocument: { readyState: 'complete', body: { hasAttribute: () => false, setAttribute() {}, removeAttribute() {} } },
    getAttribute(k) { return attrs.get(k) ?? null },
    hasAttribute(k) { return attrs.has(k) },
    setAttribute(k, v) { attrs.set(k, String(v)) },
    removeAttribute(k) { attrs.delete(k) },
  }
  const sceneUpdates = []
  let currentHost = 'local'
  let currentLibrary = { loaded: false, avatars: [], error: '' }
  let currentRoster = null

  const bgSlice = between(sessionAppearanceSource, '  function ConversationBackground(', '  function ConversationSessionHost(')
  const bgScope = {
    React: { Fragment: Symbol.for('react.fragment'), ...hooks.hooks },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    ...hooks.hooks,
    createPortal: node => node,
    document: { querySelectorAll: () => [fakeRoot] },
    useDirectory: () => ({ data: { currentProfile: { avatar: { id: 'kanade' } } } }),
    useAvatarLibrary: () => currentLibrary,
    useBackgroundPreference: () => ['still'],
    useWorkspaceDirectory: () => ({ current: currentHost, hosts: [{ id: currentHost, sessions: [] }] }),
    transport: { get current() { return currentHost }, path: p => p },
    useBotsData: () => currentRoster,
    botsStore: { getSnapshot: () => ({ data: currentRoster, error: '' }) },
    refreshBots: async () => {},
    sessionAvatarHintListeners: new Set(),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useSessionTreeLinks: () => [],
    usePaSummary: () => ({ loaded: false, unavailable: false, state: null }),
    resolvePaSessionSubject: () => null,
    botOfSession: () => undefined,
    peekSessionAvatarHint: () => null,
    resolvePartnerTopbarHint: (sid, { local }) => (local && sid === 'sess-k1' ? { kind: 'bot', bot: { id: 'kanade', avatar: 'kanade' }, hasScene: true } : null),
    resolveSessionAvatarState: () => ({ avatarId: 'kanade', authoritative: currentLibrary.loaded, hintUsed: !currentLibrary.loaded, deferPartnerMain: false }),
    ensureWallpaperTimingSession() {},
    recordWallpaperTimingFor() {},
    wallpaperNowMs: () => 0,
    findAvatarArtwork: (avatars, id) => avatars.find(a => a.id === id),
    localArtworkUrl: url => url ?? null,
    sceneBackgroundOptions: () => ({ width: 960, explicit: true }),
    syncReadingMaskDom() {},
    readingMaskPreference: () => 'balanced',
    setBodySceneMotionActive() {},
    updatePartnerTopbarHintScene: (sid, hasScene, host) => { sceneUpdates.push({ sid, hasScene, host }) },
  }
  const ConversationBackground = new Function(...Object.keys(bgScope), `${bgSlice}\nreturn ConversationBackground`)(...Object.values(bgScope))

  // Cold start on local host with hint: data-kode-topbar-hint="partner" is stamped in layout phase!
  hooks.begin()
  ConversationBackground({ sessionId: 'sess-k1', sessions: null })
  hooks.flushLayout()
  assert.equal(attrs.get('data-kode-topbar-hint'), 'partner', 'ConversationBackground stamps data-kode-topbar-hint="partner" in layout phase on cold start')

  // Switching to remote host removes data-kode-topbar-hint immediately.
  currentHost = 'ssh/remote'
  hooks.begin()
  ConversationBackground({ sessionId: 'sess-k1', sessions: null })
  hooks.flushLayout()
  assert.equal(attrs.has('data-kode-topbar-hint'), false, 'remote host clears data-kode-topbar-hint')

  // Back to local with loaded library & authoritative avatar -> records hasScene=true on hint.
  currentHost = 'local'
  currentLibrary = { loaded: true, error: '', avatars: [{ id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' }] }
  hooks.begin()
  ConversationBackground({ sessionId: 'sess-k1', sessions: null })
  hooks.flushLayout()
  hooks.flushPassive()
  assert.deepEqual(sceneUpdates, [{ sid: 'sess-k1', hasScene: true, host: 'local' }], 'authoritative wallpaper state syncs hasScene onto local partner hint')
  hooks.unmount()
  assert.equal(attrs.has('data-kode-topbar-hint'), false, 'unmount removes data-kode-topbar-hint')
})

test('headless Chrome: cold-start zero-FOUC geometry (CSS :has() fallback, hasSceneHint transparency, settling zero-48px-jump, and intact blank Hero centering)', { skip: skipChrome, timeout: 60000 }, async () => {
  const partnerMarker = '/* Genre II · Liquid Glass floating dual-island partner topbar (partner sessions only). */'
  const partnerStart = stylesSource.indexOf(partnerMarker)
  const partnerEnd = stylesSource.indexOf('\n`\n', partnerStart)
  assert.ok(partnerStart >= 0 && partnerEnd > partnerStart)
  const partnerCss = stylesSource.slice(partnerStart, partnerEnd)

  const macStart = stylesSource.indexOf('html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"] {')
  const macEnd = stylesSource.indexOf('html[data-kode-platform=macos] [data-sidebar-drawer] > [data-shell-leading]', macStart)
  assert.ok(macStart >= 0 && macEnd > macStart)
  const macosCss = stylesSource.slice(macStart, macEnd)

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-topbar-fouc-' })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 0
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++seq
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1120, height: 680, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html data-kode-platform="macos"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1120px; height: 680px; overflow: hidden; font-family: -apple-system, sans-serif; }
      :root {
        --kode-macos-topbar-height: 48px;
        --kode-header-drag-start: 256px;
        --dsw-alias-bg-base: #f5f6fa;
        --dsw-alias-bg-layer-1: #ffffff;
        --dsw-alias-label-primary: #141923;
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: #101420;
        --dsw-alias-bg-layer-1: #1a2030;
        --dsw-alias-label-primary: #eef2fa;
        background: #0b0e16;
      }
      [data-slot="root"] > [class$="_frame"] { display: grid; grid-template-columns: 240px 1fr; width: 1120px; height: 680px; }
      [class$="_sidebarCol"] { width: 240px; height: 680px; }
      [class$="_centerCol"] { position: relative; display: flex; flex-direction: column; min-width: 0; height: 680px; }
      [class$="_mainPanel"] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; min-width: 0; }
      [data-conversation-content] { position: relative; display: flex; flex: 1; flex-direction: column; min-height: 0; }
      [data-conversation-scroll] { flex: 1; min-height: 0; overflow-y: auto; }
      .hero-center { margin: auto; width: 320px; height: 120px; }
      ${macosCss}
      ${partnerCss}
    </style></head><body>
      <div data-slot="root">
        <div class="AppFrame_frame">
          <div class="AppFrame_sidebarCol"></div>
          <div class="AppFrame_centerCol">
            <div class="AppFrame_mainPanel">
              <div id="phase" data-phase="settling">
                <div data-slot="conversation.header" style="display:contents">
                  <header id="hdr" data-window-drag="">
                    <div data-conversation-header-leading=""></div>
                    <div id="hdr-slot" data-slot="conversation.session.header" style="display:contents"></div>
                  </header>
                </div>
                <div data-slot-factory="conversation.content" style="display:contents">
                  <div id="content" data-conversation-content="" data-content-phase="settling">
                    <div id="scroller" data-conversation-scroll="">
                      <div id="hero-box" class="hero-center">Hero</div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
      <script>
        window.probeState = ({ theme, phase, topbarAttr, renderPartnerBar, scene, sceneHint, topbarHint }) => {
          document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
          const phaseEl = document.getElementById('phase');
          const hdrEl = document.getElementById('hdr');
          const hdrSlot = document.getElementById('hdr-slot');
          const contentEl = document.getElementById('content');
          const scrollerEl = document.getElementById('scroller');
          const heroBox = document.getElementById('hero-box');

          phaseEl.setAttribute('data-phase', phase);
          if (topbarAttr) phaseEl.setAttribute('data-kode-topbar', topbarAttr);
          else phaseEl.removeAttribute('data-kode-topbar');

          contentEl.setAttribute('data-content-phase', phase);
          contentEl.toggleAttribute('data-kode-scene', Boolean(scene));
          if (topbarHint) contentEl.setAttribute('data-kode-topbar-hint', topbarHint);
          else contentEl.removeAttribute('data-kode-topbar-hint');

          hdrSlot.innerHTML = renderPartnerBar
            ? '<div class="kode-pg-bar" data-kode-partner-topbar="" ' + (sceneHint ? 'data-kode-scene-hint="" ' : '') + 'data-width-tier="full"><div class="kode-pg-island kode-pg-left"><span class="kode-pg-name">立华奏</span></div><div class="kode-pg-drag-spacer"></div><div class="kode-pg-right-wrap"><div class="kode-pg-island kode-pg-tools"></div></div></div>'
            : '';

          document.body.offsetHeight;
          const hdrStyle = getComputedStyle(hdrEl);
          const scrollStyle = getComputedStyle(scrollerEl);
          const hdrRect = hdrEl.getBoundingClientRect();
          const contentRect = contentEl.getBoundingClientRect();
          const heroRect = heroBox.getBoundingClientRect();
          return {
            headerPos: hdrStyle.position,
            headerHeight: Math.round(hdrRect.height),
            headerTop: Math.round(hdrRect.top),
            headerLeft: Math.round(hdrRect.left),
            headerBgImg: hdrStyle.backgroundImage,
            headerBgColor: hdrStyle.backgroundColor,
            contentTop: Math.round(contentRect.top),
            scrollPaddingTop: parseFloat(scrollStyle.paddingTop),
            heroTop: Math.round(heroRect.top),
          };
        };
      </script>
    </body></html>`

    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    for (const theme of ['light', 'dark']) {
      // 1. Fix B: Even if [data-kode-partner-topbar] renders BEFORE data-kode-topbar="partner" is stamped,
      //    CSS :has() fallback yields IDENTICAL floating geometry & 66px scroll padding (0px 1-frame jump!).
      const beforeAttr = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'active', topbarAttr: null, renderPartnerBar: true, scene: false, sceneHint: false, topbarHint: null })`)
      const afterAttr = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'active', topbarAttr: 'partner', renderPartnerBar: true, scene: false, sceneHint: false, topbarHint: null })`)
      assert.equal(beforeAttr.headerPos, 'absolute', `${theme}: CSS :has() floats partner header immediately`)
      assert.equal(beforeAttr.headerHeight, 62, `${theme}: CSS :has() applies 62px partner header height`)
      assert.equal(beforeAttr.scrollPaddingTop, 66, `${theme}: CSS :has() applies 66px scroll padding-top`)
      assert.deepEqual(beforeAttr, afterAttr, `${theme}: 0px layout diff before vs after data-kode-topbar="partner" attribute`)

      // 2. Fix D: hasSceneHint keeps header background transparent BEFORE [data-kode-scene] arrives (0 gradient->transparent flash).
      const hintScene = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'active', topbarAttr: 'partner', renderPartnerBar: true, scene: false, sceneHint: true, topbarHint: 'partner' })`)
      const realScene = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'active', topbarAttr: 'partner', renderPartnerBar: true, scene: true, sceneHint: false, topbarHint: 'partner' })`)
      assert.equal(hintScene.headerBgImg, 'none', `${theme}: hasSceneHint suppresses solid gradient flash before [data-kode-scene] arrives`)
      assert.equal(hintScene.headerBgColor, 'rgba(0, 0, 0, 0)', `${theme}: hasSceneHint keeps header transparent`)
      assert.equal(realScene.headerBgImg, 'none', `${theme}: real [data-kode-scene] stays transparent seamlessly`)

      // 3. Fix C: settling -> active has ZERO 48px jump both with wallpaper [data-kode-scene] AND with [data-kode-topbar-hint="partner"].
      const settlingWithHint = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'settling', topbarAttr: null, renderPartnerBar: false, scene: false, sceneHint: false, topbarHint: 'partner' })`)
      const settlingWithScene = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'settling', topbarAttr: null, renderPartnerBar: false, scene: true, sceneHint: false, topbarHint: null })`)
      const activePartner = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'active', topbarAttr: 'partner', renderPartnerBar: true, scene: false, sceneHint: false, topbarHint: 'partner' })`)
      assert.equal(settlingWithHint.headerPos, 'absolute', `${theme}: settling + partner hint floats header`)
      assert.equal(settlingWithHint.contentTop, 0, `${theme}: settling + partner hint starts [data-conversation-content] at y=0 (no 48px offset)`)
      assert.equal(settlingWithHint.headerBgColor, 'rgba(0, 0, 0, 0)', `${theme}: settling + partner hint header is transparent`)
      assert.equal(settlingWithScene.headerPos, 'absolute', `${theme}: settling + wallpaper floats header`)
      assert.equal(settlingWithScene.contentTop, 0, `${theme}: settling + wallpaper starts [data-conversation-content] at y=0`)
      assert.equal(activePartner.contentTop, 0, `${theme}: active partner topbar starts [data-conversation-content] at y=0 (0px jump from settling -> active)`)

      // 4. Settling WITH [data-kode-partner-topbar] already rendered preserves partner topbar height (62px) & styling.
      const settlingAlreadyRendered = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'settling', topbarAttr: 'partner', renderPartnerBar: true, scene: false, sceneHint: false, topbarHint: 'partner' })`)
      assert.equal(settlingAlreadyRendered.headerPos, 'absolute')
      assert.equal(settlingAlreadyRendered.headerHeight, 62, `${theme}: settling with partner bar keeps 62px topbar height`)
      assert.match(settlingAlreadyRendered.headerBgImg, /^linear-gradient\(/, `${theme}: empty settling rule does not clobber active partner bar background`)

      // 5. Plain blank Hero (no wallpaper) stays untouched so blank Hero centering geometry is preserved.
      const plainHero = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'hero', topbarAttr: null, renderPartnerBar: false, scene: false, sceneHint: false, topbarHint: null })`)
      assert.equal(plainHero.headerPos, 'static', `${theme}: plain blank Hero keeps in-flow header`)
      assert.equal(plainHero.contentTop, 48, `${theme}: plain blank Hero preserves exact 48px topbar flow offset for centering`)

      // Blank Hero WITH wallpaper still floats cleanly to y=0.
      const wallpaperHero = await evaluate(`window.probeState({ theme: ${JSON.stringify(theme)}, phase: 'hero', topbarAttr: null, renderPartnerBar: false, scene: true, sceneHint: false, topbarHint: null })`)
      assert.equal(wallpaperHero.headerPos, 'absolute', `${theme}: wallpaper Hero floats transparently`)
      assert.equal(wallpaperHero.contentTop, 0, `${theme}: wallpaper Hero reaches y=0`)
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('Regression #1 (Post-#484): tiered partnerTopbarHints.v1 never evicts any partner main_session_id, PA aliases, or active session under 70+ / overflow child session flood', () => {
  const storage = createMemoryStorage()
  const avatarSnap = {
    loaded: true,
    error: '',
    avatars: [{ id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' }],
  }
  const activeChildId = 'child-b1-ancient-active'
  const { api } = createColdStartHarness({
    localStorage: storage,
    avatarSnapshot: avatarSnap,
    catalogById: {
      [activeChildId]: { id: activeChildId, retainedBy: { mainView: 1 } },
    },
  })

  // Seed PA aliases first (oldest entries in map, where naive FIFO/LRU previously evicted them first).
  api.publishPaSummary({
    loaded: true,
    unavailable: false,
    state: {
      name: 'Kira',
      avatar: 'kanade',
      pa_state: { active_session_cursor: '42', active_runtime_session_id: 'pa-rt-main' },
    },
  })

  // 1) Exact forensics scenario: 9 partners + PA + 70 historical child sessions.
  const buildNinePartners = childCount => {
    const bots = Array.from({ length: 9 }, (_, i) => ({
      id: `partner-${i + 1}`,
      name: `伙伴 ${i + 1}`,
      avatar: 'kanade',
      agent_type: 'claude',
      main_session_id: `main-partner-${i + 1}`,
      sessions: [],
    }))
    // Put an ancient active child on partner-1 so recency alone would evict it without active protection.
    bots[0].sessions.push({ id: activeChildId, updated_at: 1 })
    for (let c = 0; c < childCount; c++) {
      const botIndex = c % bots.length
      bots[botIndex].sessions.push({
        id: `child-hist-${c}`,
        updated_at: 1000 + c * 10,
      })
    }
    return bots
  }

  api.publishBots({ data: { partial: false, bots: buildNinePartners(70) }, error: '' }, 'local')
  for (let i = 1; i <= 9; i++) {
    assert.equal(api.getPartnerTopbarHint(`main-partner-${i}`, 'local')?.bot?.id, `partner-${i}`, `70-child flood must keep partner-${i} main_session_id`)
  }
  assert.equal(api.getPartnerTopbarHint('pa-rt-main', 'local')?.kind, 'pa', '70-child flood must keep PA runtime session')
  assert.equal(api.getPartnerTopbarHint('42', 'local')?.kind, 'pa', '70-child flood must keep PA cursor alias')
  assert.equal(api.getPartnerTopbarHint(activeChildId, 'local')?.bot?.id, 'partner-1', '70-child flood must keep active child session')

  // 2) Overflow beyond MAX_PARTNER_TOPBAR_HINTS: evicts only oldest inactive children, keeping all 9 mains + PA + active + newest children.
  const overflowChildren = api.MAX_PARTNER_TOPBAR_HINTS + 30
  api.publishBots({ data: { partial: false, bots: buildNinePartners(overflowChildren) }, error: '' }, 'local')
  const parsed = JSON.parse(storage.getItem(api.PARTNER_TOPBAR_HINTS_KEY))
  assert.equal(parsed.entries.length, api.MAX_PARTNER_TOPBAR_HINTS, 'map stays strictly bounded at MAX_PARTNER_TOPBAR_HINTS')
  for (let i = 1; i <= 9; i++) {
    assert.equal(api.getPartnerTopbarHint(`main-partner-${i}`, 'local')?.bot?.id, `partner-${i}`, `overflow flood must never evict partner-${i} main_session_id`)
  }
  assert.equal(api.getPartnerTopbarHint('pa-rt-main', 'local')?.kind, 'pa', 'overflow flood must never evict PA runtime alias')
  assert.equal(api.getPartnerTopbarHint('42', 'local')?.kind, 'pa', 'overflow flood must never evict PA cursor alias')
  assert.equal(api.getPartnerTopbarHint(activeChildId, 'local')?.bot?.id, 'partner-1', 'overflow flood must never evict active child session')
  assert.equal(api.getPartnerTopbarHint('child-hist-0', 'local'), null, 'oldest inactive child session is evicted first')
  assert.equal(
    api.getPartnerTopbarHint(`child-hist-${overflowChildren - 1}`, 'local')?.bot?.id,
    `partner-${((overflowChildren - 1) % 9) + 1}`,
    'most recently active child session is retained',
  )

  // 3) Direct upsertPartnerTopbarHint child flood also respects tiered protection.
  for (let i = 0; i < api.MAX_PARTNER_TOPBAR_HINTS + 20; i++) {
    api.upsertPartnerTopbarHint(`upsert-child-${i}`, {
      kind: 'bot',
      bot: { id: 'partner-1', name: '伙伴 1', avatar: 'kanade', main_session_id: 'main-partner-1' },
    }, 'local')
  }
  for (let i = 1; i <= 9; i++) {
    assert.equal(api.getPartnerTopbarHint(`main-partner-${i}`, 'local')?.bot?.id, `partner-${i}`, `upsert child flood must never evict partner-${i} main`)
  }
  assert.equal(api.getPartnerTopbarHint('pa-rt-main', 'local')?.kind, 'pa', 'upsert child flood must never evict PA')
  assert.equal(api.getPartnerTopbarHint(activeChildId, 'local')?.bot?.id, 'partner-1', 'upsert child flood must never evict active session')
})

test('Regression #2 (Post-#484): cold-start partial:true resolves bot.main_session.session_id in mainSessions()/GET /api/kode/bots/botOfSession() without false positives once authoritative sessions are ready', async () => {
  const runtime = {
    hasRuntime: () => true,
    profiles: { list: () => [{ id: 'p-claude', name: 'Claude Code', type: 'claude' }], sharedState: { desktop_ids: { 'p-claude': 'claude' } } },
  }
  const roster = {
    bots: [
      { id: 'b-live', name: '立华奏', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'sess-live' } },
      { id: 'b-archived', name: '已归档伙伴', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'sess-archived' } },
      { id: 'b-gui', name: 'GUI伙伴', backend_key: 'claude', main_session: { runtime: 'gui', session_id: 'sess-gui' } },
    ],
  }
  const archived = new Set(['sess-archived'])

  // 1) Direct mainSessions(): cold start (sessions: [], sessionsReady: false) resolves unarchived dsh main_session immediately.
  const coldMains = mainSessions(roster, runtime, [], archived, { sessionsReady: false })
  assert.equal(coldMains.resolved.get('b-live'), 'sess-live', 'cold start mainSessions() resolves unarchived dsh main_session')
  assert.equal(coldMains.resolved.has('b-archived'), false, 'cold start mainSessions() never resolves archived main_session')
  assert.equal(coldMains.resolved.has('b-gui'), false, 'cold start mainSessions() ignores non-dsh main_session')

  // Authoritative sessions ready (default sessionsReady: true) with empty or missing list must NOT false-hit.
  const authEmpty = mainSessions(roster, runtime, [], archived)
  assert.equal(authEmpty.resolved.has('b-live'), false, 'authoritative empty sessions never invents missing main_session')
  const authMissing = mainSessions(roster, runtime, [{ sessionId: 'other-session' }, { sessionId: 'sess-archived' }], archived)
  assert.equal(authMissing.resolved.has('b-live'), false, 'authoritative sessions missing sess-live does not false-hit')
  assert.equal(authMissing.resolved.has('b-archived'), false, 'authoritative sessions with archived sess-archived does not false-hit')
  const authPresent = mainSessions(roster, runtime, [{ sessionId: 'sess-live' }], archived)
  assert.equal(authPresent.resolved.get('b-live'), 'sess-live', 'authoritative sessions containing live session resolves normally')

  // 2) End-to-end GET /api/kode/bots cold start partial:true -> settles to authoritative empty sessions (missing).
  let handler, release
  const gate = new Promise(resolve => { release = resolve })
  const backend = {
    call: async path => {
      if (path === '/api/v1/messaging/workbench/bots') return roster
      await gate
      if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
      return {}
    },
  }
  const services = {
    kodeAgents: runtime,
    sessionController: { list: async () => { await gate; return { items: [] } } },
    workspaceRegistry: { list: () => [], archivedSessionIds: ['sess-archived'] },
  }
  const ctx = {
    get: name => services[name],
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { handler = route.handler; return () => {} } },
  }
  registerBotsApi(ctx, backend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const getBots = async () => {
    const req = { method: 'GET', url: '/api/kode/bots', headers: {} }
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await handler(req, res)
    return res.body
  }
  const firstPartial = await getBots()
  assert.equal(firstPartial.partial, true)
  assert.equal(firstPartial.bots.find(b => b.id === 'b-live')?.main_session_id, 'sess-live', 'cold partial GET /api/kode/bots exposes unarchived dsh main_session_id')
  assert.equal(firstPartial.bots.find(b => b.id === 'b-archived')?.main_session_id, null, 'cold partial GET /api/kode/bots keeps archived main_session_id null')
  assert.equal(firstPartial.bots.find(b => b.id === 'b-gui')?.main_session_id, null, 'cold partial GET /api/kode/bots keeps gui main_session_id null')

  release()
  let settled = null
  for (let i = 0; i < 100; i++) {
    const next = await getBots()
    if (!next.partial) { settled = next; break }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(settled, 'GET /api/kode/bots settles once session-list finishes')
  assert.equal(settled.bots.find(b => b.id === 'b-live')?.main_session_id, null, 'once authoritative empty sessions arrive, missing main_session is cleared')

  // 3) Client botOfSession(): real botsView() output (with main_session_recoverable: true when main_session_id is null)
  //    matches unarchived dsh main_session during partial:true, blocks archived/non-dsh, and never false-hits when non-partial.
  const { api } = createColdStartHarness()
  const realPartialFallbackView = botsView(roster, { runtime, sessions: [], archived, sessionsReady: true, workspaces: [] })
  const liveRealRow = realPartialFallbackView.bots.find(b => b.id === 'b-live')
  const archivedRealRow = realPartialFallbackView.bots.find(b => b.id === 'b-archived')
  assert.equal(liveRealRow.main_session_id, null)
  assert.equal(liveRealRow.main_session_recoverable, true, 'real botsView() sets main_session_recoverable:true when main_session_id is null')
  assert.equal(archivedRealRow.main_session_archived, true, 'real botsView() flags archived main_session_archived:true')
  assert.equal(
    api.botOfSession({ partial: true, bots: realPartialFallbackView.bots }, 'sess-live')?.id,
    'b-live',
    'botOfSession hits real botsView() dsh main_session.session_id during partial:true even with main_session_recoverable:true',
  )
  assert.equal(
    api.botOfSession({ partial: true, bots: realPartialFallbackView.bots }, 'sess-archived'),
    undefined,
    'botOfSession skips archived main_session flagged by server main_session_archived',
  )
  assert.equal(
    api.botOfSession({ partial: true, bots: realPartialFallbackView.bots }, 'sess-gui'),
    undefined,
    'botOfSession ignores non-dsh main_session',
  )
  // Reusing the SAME bots array reference with partial:false verifies cache does not leak provisional index!
  assert.equal(
    api.botOfSession({ partial: false, bots: realPartialFallbackView.bots }, 'sess-live'),
    undefined,
    'authoritative partial:false with main_session_id:null must not false-hit stale main_session',
  )
  assert.equal(
    api.botOfSession({ bots: realPartialFallbackView.bots }, 'sess-live'),
    undefined,
    'authoritative roster without partial flag must not false-hit stale main_session',
  )
  // Sanity-check botsView direct provisional flag as well.
  const provisionalView = botsView(roster, { runtime, sessions: [], archived, sessionsReady: false, workspaces: [] })
  assert.equal(provisionalView.bots.find(b => b.id === 'b-live')?.main_session_id, 'sess-live')
  assert.equal(provisionalView.bots.find(b => b.id === 'b-archived')?.main_session_id, null)
  assert.equal(provisionalView.bots.find(b => b.id === 'b-archived')?.main_session_archived, true)

  // 4) Warm set_root invalidation + rebound main_session + directory gated >200ms:
  //    provisional fallback stays active for the invalidated revision even when stale sessions.length > 0,
  //    then reverts to authoritative session check once the fresh directory read lands.
  let warmHandler
  let warmDirectoryGate = null
  let warmItems = [{ sessionId: 'sess-old' }]
  let warmRoster = {
    bots: [
      { id: 'b-live', name: '立华奏', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'sess-old' } },
      { id: 'b-archived', name: '已归档伙伴', backend_key: 'claude', main_session: { runtime: 'dsh', session_id: 'sess-archived' } },
    ],
  }
  const warmBackend = {
    call: async (path, body) => {
      if (path === '/api/v1/messaging/workbench/bots') {
        if (body?.action === 'set_root') {
          warmRoster = {
            ...warmRoster,
            root: body.root,
            bots: warmRoster.bots.map(b => (b.id === 'b-live'
              ? { ...b, main_session: { runtime: 'dsh', session_id: 'sess-rebound' } }
              : b)),
          }
          return { ok: true }
        }
        return warmRoster
      }
      if (path === '/api/v1/messaging/workbench/watches') return { watches: [], runs: [] }
      return {}
    },
  }
  const warmServices = {
    kodeAgents: runtime,
    sessionController: {
      list: async () => {
        if (warmDirectoryGate) await warmDirectoryGate
        return { items: structuredClone(warmItems) }
      },
    },
    workspaceRegistry: { list: () => [], archivedSessionIds: ['sess-archived'] },
  }
  const warmCtx = {
    get: name => warmServices[name],
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { warmHandler = route.handler; return () => {} } },
  }
  registerBotsApi(warmCtx, warmBackend, { execFile: async () => ({ stdout: '', stderr: '' }) })
  const callWarm = async body => {
    const req = {
      method: body ? 'POST' : 'GET',
      url: '/api/kode/bots',
      headers: {},
      async *[Symbol.asyncIterator]() { if (body) yield Buffer.from(JSON.stringify(body)) },
    }
    const res = { setHeader() {}, end(text) { this.body = JSON.parse(text) } }
    await warmHandler(req, res)
    return res.body
  }
  // Warm up so detailsState.sessions is non-empty (length === 1) and fully settled.
  let warmInitial = null
  for (let i = 0; i < 100; i++) {
    const next = await callWarm()
    if (!next.partial) { warmInitial = next; break }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(warmInitial, 'warm GET /api/kode/bots settles before write')
  assert.equal(warmInitial.bots.find(b => b.id === 'b-live')?.main_session_id, 'sess-old')

  // Gate the post-write directory read past the 200ms warm timeout and trigger set_root (invalidating details).
  let releaseWarmDir
  warmDirectoryGate = new Promise(resolve => { releaseWarmDir = resolve })
  const afterSetRoot = await callWarm({ action: 'set_root', root: '/tmp/kode-bots-rebound' })
  assert.equal(afterSetRoot.partial, true, 'gated >200ms directory read returns partial view after set_root')
  assert.equal(
    afterSetRoot.bots.find(b => b.id === 'b-live')?.main_session_id,
    'sess-rebound',
    'warm invalidation with non-empty stale sessions still resolves rebound dsh main_session_id while fresh directory is pending',
  )
  assert.equal(afterSetRoot.bots.find(b => b.id === 'b-live')?.main_session_recoverable, false)
  assert.equal(afterSetRoot.bots.find(b => b.id === 'b-archived')?.main_session_id, null, 'archived guard stays intact during warm invalidation')
  assert.equal(afterSetRoot.bots.find(b => b.id === 'b-archived')?.main_session_archived, true)

  // Release fresh directory read without sess-rebound -> authoritative empty/missing check clears main_session_id.
  warmDirectoryGate = null
  releaseWarmDir()
  let afterWarmSettled = null
  for (let i = 0; i < 100; i++) {
    const next = await callWarm()
    if (!next.partial) { afterWarmSettled = next; break }
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.ok(afterWarmSettled, 'warm view settles once fresh directory finishes')
  assert.equal(
    afterWarmSettled.bots.find(b => b.id === 'b-live')?.main_session_id,
    null,
    'once fresh directory settles without sess-rebound, authoritative check clears missing main_session_id',
  )
})

test('Regression #3 (Post-#484): hasSceneHint stays true when avatarLibrary.loaded === true while data.partial === true or !matched, and hands off to real [data-kode-scene] upon authoritative convergence', () => {
  const storage = createMemoryStorage()
  const loadedAvatars = {
    loaded: true,
    error: '',
    avatars: [{ id: 'kanade', background: '/api/kode/avatars/background?avatar=kanade&v=1' }],
  }
  const seed = createColdStartHarness({ localStorage: storage, avatarSnapshot: loadedAvatars })
  seed.api.publishBots({
    data: {
      partial: false,
      bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', agent_type: 'claude', main_session_id: 'sess-k1', sessions: [{ id: 'sess-k-child' }] }],
    },
    error: '',
  }, 'local')

  // Simulate fast avatarLibrary load (loaded: true) while bots roster is still unloaded / partial / unmatched.
  const cold = createColdStartHarness({
    localStorage: storage,
    avatarSnapshot: { ...loadedAvatars },
    backgroundMode: 'still',
  })
  const NativeHeader = () => null
  const rawUseViews = select => select([{ id: 'chat', label: '对话' }, { id: 'kode-bot-settings', label: '设置' }])
  const render = sessionId => {
    cold.hookRuntime.begin()
    return cold.api.BotSettingsHeader({
      native: NativeHeader,
      sessionId,
      renderSlot: () => null,
      selectView: () => {},
      useConversationViews: rawUseViews,
    })
  }

  // 1) avatarLibrary.loaded === true, data === null (!matched): hasSceneHint stays true (transparent, 0 gradient flash).
  const beforeRoster = render('sess-k-child')
  assert.equal(beforeRoster.type, cold.api.PartnerLiquidGlassHeader)
  assert.equal(beforeRoster.props.hasSceneHint, true, 'loaded avatarLibrary + unloaded roster (!matched) keeps hasSceneHint true')

  // 2) avatarLibrary.loaded === true, data.partial === true, child session unmatched (only coldHint matches): hasSceneHint stays true!
  cold.api.publishBots({
    data: {
      partial: true,
      bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', main_session_id: 'sess-k1', sessions: [] }],
    },
    error: '',
  }, 'local')
  const duringPartialUnmatched = render('sess-k-child')
  assert.equal(duringPartialUnmatched.type, cold.api.PartnerLiquidGlassHeader)
  assert.equal(duringPartialUnmatched.props.hasSceneHint, true, 'loaded avatarLibrary + data.partial === true + !matched keeps hasSceneHint true')

  // Even when matched during data.partial === true, hasSceneHint remains true until partial clears.
  const duringPartialMatched = render('sess-k1')
  assert.equal(duringPartialMatched.type, cold.api.PartnerLiquidGlassHeader)
  assert.equal(duringPartialMatched.props.hasSceneHint, true, 'loaded avatarLibrary + data.partial === true keeps hasSceneHint true until roster settles')

  // Background preference 'off' still immediately suppresses hasSceneHint.
  cold.setBackgroundMode('off')
  assert.equal(render('sess-k-child').props.hasSceneHint, false, 'background off suppresses hasSceneHint even while partial/unmatched')
  cold.setBackgroundMode('still')

  // 3) Authoritative convergence (partial: false + matched + avatarLibrary.loaded === true) cleanly hands off to real [data-kode-scene].
  cold.api.publishBots({
    data: {
      partial: false,
      bots: [{ id: 'kanade', name: '立华奏', avatar: 'kanade', main_session_id: 'sess-k1', sessions: [{ id: 'sess-k-child' }] }],
    },
    error: '',
  }, 'local')
  const afterConvergeChild = render('sess-k-child')
  assert.equal(afterConvergeChild.type, cold.api.PartnerLiquidGlassHeader)
  assert.equal(afterConvergeChild.props.hasSceneHint, false, 'authoritative convergence clears hasSceneHint for child session')
  const afterConvergeMain = render('sess-k1')
  assert.equal(afterConvergeMain.type, cold.api.PartnerLiquidGlassHeader)
  assert.equal(afterConvergeMain.props.hasSceneHint, false, 'authoritative convergence clears hasSceneHint for main session')
})
