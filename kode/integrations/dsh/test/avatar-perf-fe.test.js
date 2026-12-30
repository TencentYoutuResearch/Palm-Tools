import { parseSessionIntentTitle } from '../src/session-intent.js'
/** Regression tests for FE avatar & background performance optimizations (P0-3, P0-4, P1-6, P2-8):
 * 1. P0-3: Stable subscribe callbacks in useAvatarStatus / useBotAvatarStatus / useCurrentSessionId / useBotsData / useBots;
 *          memoized parent->children, dirSessionsById, and O(1) avatar library Map lookup; React.memo on AgentAvatar preserving redrawn URL updates;
 *          AvatarChoices / BotAppearanceInline / PaAlterView grid preview=true ONLY on selected or hovered/focused item.
 * 2. P0-4: styles.js removes per-frame CSS filter on motion video and promotes compositor layer (translateZ(0) + contain: strict);
 *          PA cockpit downgrades backdrop-filter ONLY when motion dynamic video is active (preserving still/off/incognito).
 * 3. P1-6: BackgroundVideo same-src DOM pooling across session switches + preload="none" in still mode;
 *          w= sizing tiers (botBannerStyle=320, SidebarAgentAvatar=80, ConversationBackground=960/1280);
 *          followBotsFreshness 5-min focus gate & loadAvatars zero-listener-notification on 304 / unchanged payload.
 * 4. P2-8: SessionStatusAvatars eliminates JSON.stringify([...sessionStates].sort()) and throttles/filters MutationObserver bursts.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const appearanceSource = await readFile(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
const botProfileSource = await readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
const modelSource = await readFile(new URL('../src/agent-client/agent-appearance-and-model.js', import.meta.url), 'utf8')
const paSource = await readFile(new URL('../src/agent-client/pa-cockpit.js', import.meta.url), 'utf8')
const subagentsSource = await readFile(new URL('../src/agent-client/subagents-pill.js', import.meta.url), 'utf8')
const stylesSource = await readFile(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const sidebarSource = await readFile(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
const panelSource = await readFile(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')
const messagingSource = await readFile(new URL('../src/agent-client/session-messaging.js', import.meta.url), 'utf8')

const between = (src, from, to) => {
  const start = src.indexOf(from)
  assert.ok(start >= 0, `missing start anchor: ${from}`)
  const end = to ? src.indexOf(to, start) : src.length
  assert.ok(end > start, `missing end anchor: ${to}`)
  return src.slice(start, end)
}

function evalSnippet(code, bindings = {}, exportNames = []) {
  const keys = Object.keys(bindings)
  const values = keys.map(k => bindings[k])
  const footer = exportNames.length ? `\nreturn { ${exportNames.join(', ')} }` : ''
  const fn = new Function(...keys, `${code}${footer}`)
  return fn(...values)
}

function createHookRunner() {
  const states = [], refs = [], effects = [], callbacks = [], memos = []
  let sIdx = 0, rIdx = 0, eIdx = 0, cIdx = 0, mIdx = 0
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const storeSubscriptions = new Map()
  const hooks = {
    useState(initial) {
      const idx = sIdx++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], next => { states[idx] = typeof next === 'function' ? next(states[idx]) : next }]
    },
    useRef(initial) {
      const idx = rIdx++
      if (!(idx in refs)) refs[idx] = { current: initial }
      return refs[idx]
    },
    useEffect(fn, deps) {
      const idx = eIdx++
      const prev = effects[idx]
      if (!prev || !sameDeps(prev.deps, deps)) {
        prev?.cleanup?.()
        const cleanup = fn()
        effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
      }
    },
    useCallback(fn, deps) {
      const idx = cIdx++
      const prev = callbacks[idx]
      if (!prev || !sameDeps(prev.deps, deps)) callbacks[idx] = { fn, deps }
      return callbacks[idx].fn
    },
    useMemo(fn, deps) {
      const idx = mIdx++
      const prev = memos[idx]
      if (!prev || !sameDeps(prev.deps, deps)) memos[idx] = { value: fn(), deps }
      return memos[idx].value
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const ref = hooks.useRef(null)
      if (!ref.current) {
        const record = { subscribe, unsubscribe: subscribe(() => { record.notified += 1 }), notified: 0, resubscribes: 1 }
        ref.current = record
        storeSubscriptions.set(ref, record)
      } else if (ref.current.subscribe !== subscribe) {
        ref.current.unsubscribe?.()
        ref.current.subscribe = subscribe
        ref.current.unsubscribe = subscribe(() => { ref.current.notified += 1 })
        ref.current.resubscribes += 1
      }
      return getSnapshot()
    },
    reset() { sIdx = 0; rIdx = 0; eIdx = 0; cIdx = 0; mIdx = 0 },
    cleanup() {
      for (const entry of effects) entry?.cleanup?.()
      for (const rec of storeSubscriptions.values()) rec.unsubscribe?.()
    },
  }
  return hooks
}

function flatten(node) {
  if (!node || typeof node !== 'object') return []
  if (Array.isArray(node)) return node.flatMap(flatten)
  return [node, ...(node.children ?? []).flatMap(flatten)]
}

test('P0-3: AvatarChoices enables preview animation ONLY for selected or hovered/focused grid item', () => {
  const slice = between(modelSource, '  function AvatarChoices(', '  function openAvatarDialog(')
  const hooks = createHookRunner()
  const avatars = Array.from({ length: 28 }, (_, i) => ({
    id: `gallery/avatar-${i}`,
    name: `Avatar ${i}`,
    background: `/bg-${i}.webp`,
    backgroundVideo: `/bg-${i}.mp4`,
  }))
  const { AvatarChoices } = evalSnippet(slice, {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: hooks.useState,
    useEffect: hooks.useEffect,
    useRef: hooks.useRef,
    useAvatarLibrary: () => ({ loaded: true, avatars, error: '' }),
    useBackgroundPreference: () => ['still', () => {}],
    localArtworkUrl: v => v,
    BackgroundVideo: 'BackgroundVideo',
    loadAvatars: async () => {},
    AgentAvatar: 'AgentAvatar',
    Button: 'Button',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    IconPlusOutlineRegular: 'IconPlus',
    IconEditOutlineRegular: 'IconEdit',
    transport: { current: 'local' },
  }, ['AvatarChoices'])

  const render = () => {
    hooks.reset()
    return AvatarChoices({
      profile: { type: 'codex', avatar: { id: 'gallery/avatar-3' } },
      host: 'local',
      onChoose: async () => {},
      onCancel: () => {},
    })
  }

  const gridItems = tree => {
    const grid = flatten(tree).find(n => n.props?.className === 'kode-avatar-grid')
    return flatten(grid).filter(n => n.type === 'button' && n.props?.title?.startsWith('Avatar '))
  }
  const animatedIds = tree => gridItems(tree)
    .filter(btn => flatten(btn).find(n => n.type === 'AgentAvatar')?.props?.preview === true)
    .map(btn => btn.props.title)

  // Initial render: ONLY selected item (Avatar 3) animates in the 28-item grid (1 instead of 28).
  let tree = render()
  assert.equal(gridItems(tree).length, 28)
  assert.deepEqual(animatedIds(tree), ['Avatar 3'])

  // Hovering Avatar 7 enables preview on Avatar 7 + selected Avatar 3 (2 total).
  const btn7 = gridItems(tree).find(b => b.props.title === 'Avatar 7')
  btn7.props.onMouseEnter()
  tree = render()
  assert.deepEqual(animatedIds(tree), ['Avatar 3', 'Avatar 7'])

  // Leaving Avatar 7 returns to 1 animated item.
  btn7.props.onMouseLeave()
  tree = render()
  assert.deepEqual(animatedIds(tree), ['Avatar 3'])

  // Focusing Avatar 12 enables preview on Avatar 12; mouseEnter + mouseLeave on Avatar 12 MUST NOT clear keyboard focus preview!
  const btn12 = gridItems(tree).find(b => b.props.title === 'Avatar 12')
  btn12.props.onFocus()
  tree = render()
  assert.deepEqual(animatedIds(tree), ['Avatar 3', 'Avatar 12'])
  btn12.props.onMouseEnter()
  btn12.props.onMouseLeave()
  tree = render()
  assert.deepEqual(animatedIds(tree), ['Avatar 3', 'Avatar 12'], 'mouse leave must not clear keyboard focus preview')
  btn12.props.onBlur()
  tree = render()
  assert.deepEqual(animatedIds(tree), ['Avatar 3'])

  // BotAppearanceInline & PaAlterView resolve renamed aliases to canonical IDs and split hover vs focus state.
  assert.match(botProfileSource, /const selectedAvatarId = selected\?\.id \?\? draft\.avatar \?\? null/)
  assert.match(botProfileSource, /'aria-pressed': selectedAvatarId === avatar\.id/)
  assert.match(botProfileSource, /preview: Boolean\(selectedAvatarId === avatar\.id \|\| hoveredAvatarId === avatar\.id \|\| focusedAvatarId === avatar\.id\)/)
  assert.match(paSource, /const resolvedCurrentAvatarId =[\s\S]*?findAvatarArtwork\(library\.avatars, currentAvatar\)[\s\S]*?\?\.id \?\? currentAvatar/)
  assert.match(paSource, /'aria-pressed': resolvedCurrentAvatarId === avatar\.id/)
  assert.match(paSource, /preview: Boolean\(resolvedCurrentAvatarId === avatar\.id \|\| hoveredAvatarId === avatar\.id \|\| focusedAvatarId === avatar\.id\)/)

  // Runtime check: BotAppearanceInline matches renamed alias to canonical ID for aria-pressed & preview, and keeps focus preview on mouse leave.
  const botInlineHooks = createHookRunner()
  const botInlineSlice = between(botProfileSource, '  function BotAppearanceInline(', '  /** 资料卡横幅:')
  const { BotAppearanceInline } = evalSnippet(botInlineSlice, {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    useState: botInlineHooks.useState,
    useRef: botInlineHooks.useRef,
    useAvatarLibrary: () => ({
      loaded: true,
      avatars: [
        { id: 'gallery/kanade-v2', aliases: ['gallery/kanade-old'], name: 'Kanade' },
        { id: 'gallery/fox', aliases: [], name: 'Fox' },
      ],
      error: '',
    }),
    useBackgroundPreference: () => ['still', () => {}],
    botProfile: d => ({ type: 'custom', avatar: d.avatar ? { id: d.avatar } : null }),
    botArtwork: (lib, d) => lib.avatars.find(a => a.id === d.avatar || a.aliases?.includes(d.avatar)),
    localArtworkUrl: v => v,
    AgentAvatar: 'AgentAvatar',
    BackgroundVideo: 'BackgroundVideo',
    SettingsTag: 'SettingsTag',
    Button: 'Button',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    IconPlusOutlineRegular: 'IconPlus',
    kodeT: s => s,
  }, ['BotAppearanceInline'])
  const renderBotInline = () => {
    botInlineHooks.reset()
    return BotAppearanceInline({ bot: { id: 'b1' }, draft: { name: 'Bot', avatar: 'gallery/kanade-old' }, busy: false, onChange: async () => {} })
  }
  let botTree = renderBotInline()
  const kanadeBtn = flatten(botTree).find(n => n.type === 'button' && n.props?.title === 'Kanade')
  const foxBtn = flatten(botTree).find(n => n.type === 'button' && n.props?.title === 'Fox')
  assert.equal(kanadeBtn.props['aria-pressed'], true, 'alias draft.avatar resolves to canonical aria-pressed')
  assert.equal(flatten(kanadeBtn).find(n => n.type === 'AgentAvatar').props.preview, true, 'alias draft.avatar resolves to canonical preview')
  assert.equal(flatten(foxBtn).find(n => n.type === 'AgentAvatar').props.preview, false)
  foxBtn.props.onFocus()
  foxBtn.props.onMouseEnter()
  foxBtn.props.onMouseLeave()
  botTree = renderBotInline()
  const foxAfterLeave = flatten(botTree).find(n => n.type === 'button' && n.props?.title === 'Fox')
  assert.equal(flatten(foxAfterLeave).find(n => n.type === 'AgentAvatar').props.preview, true, 'BotAppearanceInline preserves focus preview after mouseLeave')
  botInlineHooks.cleanup()
  hooks.cleanup()
})

test('P0-3: useAvatarStatus, useBotAvatarStatus, useCurrentSessionId, useBotsData and useBots keep subscribe stable across re-renders', () => {
  const hooksA = createHookRunner()
  const counts = { statusSub: 0, statusUnsub: 0, catalogSub: 0, catalogUnsub: 0, dirSub: 0, dirUnsub: 0, botsSub: 0, botsUnsub: 0 }
  const treeListeners = new Set()
  const watchesListeners = new Set()
  const statusStore = {
    subscribe: () => { counts.statusSub += 1; return () => { counts.statusUnsub += 1 } },
    getSnapshot: () => new Map([['child-1', { running: true }]]),
  }
  const catalogStore = {
    subscribe: () => { counts.catalogSub += 1; return () => { counts.catalogUnsub += 1 } },
    getSnapshot: () => ({ byId: { 'main-1': { retainedBy: { mainView: 1 }, running: false }, 'child-1': { running: true } } }),
  }
  const dirStore = {
    subscribe: () => { counts.dirSub += 1; return () => { counts.dirUnsub += 1 } },
    getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [{ id: 's-dir', running: true }] }] }),
  }
  const treeStore = { links: [{ parent: 'parent-1', child: 'child-1' }], listeners: treeListeners }
  const avatarCtx = {
    get: name => name === 'uiSession' ? { sessionStatus: statusStore } : undefined,
    sessions: { list: catalogStore },
  }

  const appearanceSlice = between(appearanceSource, '  const emptyAvatarStatuses =', '  // Map component states')
  const { useAvatarStatus, getSessionTreeChildrenByParent, getDirSessionsById } = evalSnippet(appearanceSlice, {
    avatarContext: avatarCtx,
    sessionTreeStore: treeStore,
    workspaceDirectoryStore: dirStore,
    useCallback: hooksA.useCallback,
    useSyncExternalStore: hooksA.useSyncExternalStore,
  }, ['useAvatarStatus', 'getSessionTreeChildrenByParent', 'getDirSessionsById'])

  // Render useAvatarStatus 5 times in a row: subscribe must attach ONCE and never churn!
  for (let i = 0; i < 5; i++) {
    hooksA.reset()
    assert.equal(useAvatarStatus('parent-1'), 'delegating')
  }
  assert.equal(counts.statusSub, 1, 'sessionStatus subscribed once across 5 renders')
  assert.equal(counts.statusUnsub, 0, 'sessionStatus never unsubscribed during re-renders')
  assert.equal(counts.catalogSub, 1, 'catalog subscribed once across 5 renders')
  assert.equal(counts.catalogUnsub, 0)
  assert.equal(counts.dirSub, 1, 'workspaceDirectory subscribed once across 5 renders')
  assert.equal(counts.dirUnsub, 0)
  assert.equal(treeListeners.size, 1)

  // Memoized parent->children & dirSessionsById return exact same Map instance for same reference.
  assert.equal(getSessionTreeChildrenByParent(treeStore.links), getSessionTreeChildrenByParent(treeStore.links))
  const dirSessions = dirStore.getSnapshot().hosts[0].sessions
  assert.equal(getDirSessionsById(dirSessions), getDirSessionsById(dirSessions))
  hooksA.cleanup()

  // Now verify useBotAvatarStatus + useCurrentSessionId + useBotsData + useBots stability.
  const hooksB = createHookRunner()
  const botCounts = { statusSub: 0, statusUnsub: 0, catalogSub: 0, catalogUnsub: 0, dirSub: 0, dirUnsub: 0, rosterSub: 0, rosterUnsub: 0 }
  const botSlice = [
    'const botsListeners = new Set(), remoteBotsListeners = new Set()',
    'const botsStore = { subscribe: fn => { __botCounts.rosterSub += 1; botsListeners.add(fn); return () => { __botCounts.rosterUnsub += 1; botsListeners.delete(fn) } }, getSnapshot: () => ({ data: { bots: [{ id: "b1", main_session_id: "main-1", sessions: [{ id: "main-1" }, { id: "child-1" }] }] }, error: "" }) }',
    'const getBotsSnapshot = () => botsStore.getSnapshot()',
    'const followBotsFreshness = () => {}, followBotNotifications = () => {}, refreshBots = async () => {}',
    'const emptyAvatarSubscribe = () => () => {}',
    'const botSessionIds = bot => [bot?.main_session_id, ...(bot?.sessions ?? []).map(r => r.id)].filter(Boolean)',
    'const botLinkedSessionIds = (bot) => botSessionIds(bot)',
    'const botNotificationUnread = () => 0',
    between(botProfileSource, '  const remoteBotsSubscribe =', '  // Lucide Heart,'),
    between(botProfileSource, '  const botsByIdCache =', '  function botsActivitySummary('),
    between(botProfileSource, '  function useBotAvatarStatus(', '  function BotAvatar('),
    between(botProfileSource, '  function useCurrentSessionId(', '  function botChildSessions('),
  ].join('\n')
  const botStatusStore = { subscribe: () => { botCounts.statusSub += 1; return () => { botCounts.statusUnsub += 1 } }, getSnapshot: () => new Map([['child-1', { running: true }]]) }
  const botCatalogStore = { subscribe: () => { botCounts.catalogSub += 1; return () => { botCounts.catalogUnsub += 1 } }, getSnapshot: () => ({ byId: { 'main-1': { retainedBy: { mainView: 1 }, running: false }, 'child-1': { running: true } } }) }
  const botUiSession = { sessionStatus: botStatusStore }
  const botExports = evalSnippet(botSlice, {
    __botCounts: botCounts,
    avatarContext: {
      get: name => name === 'uiSession' ? botUiSession : undefined,
      sessions: { list: botCatalogStore },
    },
    sessionTreeStore: { links: [], listeners: new Set() },
    watchesListeners,
    watchesSnapshot: { data: null },
    workspaceDirectoryStore: { subscribe: () => { botCounts.dirSub += 1; return () => { botCounts.dirUnsub += 1 } }, getSnapshot: () => ({ current: 'local', hosts: [] }) },
    useCallback: hooksB.useCallback,
    useEffect: hooksB.useEffect,
    useSyncExternalStore: hooksB.useSyncExternalStore,
  }, ['useBotAvatarStatus', 'useCurrentSessionId', 'useBotsData', 'useBots'])

  const bot = { id: 'b1', main_session_id: 'main-1', sessions: [{ id: 'main-1' }, { id: 'child-1' }] }
  for (let i = 0; i < 5; i++) {
    hooksB.reset()
    assert.equal(botExports.useBotAvatarStatus(bot, true, 'local'), 'delegating')
    assert.equal(botExports.useCurrentSessionId(), 'main-1')
    assert.equal(botExports.useBotsData('local').bots[0].id, 'b1')
    assert.equal(botExports.useBots('local').data.bots[0].id, 'b1')
  }
  assert.equal(botCounts.statusSub, 1)
  assert.equal(botCounts.statusUnsub, 0)
  assert.equal(botCounts.catalogSub, 2, 'useBotAvatarStatus + useCurrentSessionId each subscribe once')
  assert.equal(botCounts.catalogUnsub, 0)
  assert.equal(botCounts.dirSub, 1)
  assert.equal(botCounts.dirUnsub, 0)
  assert.equal(botCounts.rosterSub, 3, 'useBotAvatarStatus + useBotsData + useBots each subscribe once')
  assert.equal(botCounts.rosterUnsub, 0)
  hooksB.cleanup()
})

test('P0-3: findAvatarArtwork builds O(1) Map index and AgentAvatar React.memo preserves redrawn URL updates', () => {
  const lookupSlice = between(appearanceSource, '  const avatarLookupCache =', '  function avatarsNeedFocusRefresh(')
  const { getAvatarLookupMap, findAvatarArtwork } = evalSnippet(lookupSlice, {}, ['getAvatarLookupMap', 'findAvatarArtwork'])
  const list = [
    { id: 'gallery/alpha', aliases: ['gallery/old-alpha'], url: '/api/kode/avatars/media?avatar=alpha&v=1' },
    { id: 'gallery/beta', aliases: ['gallery/old-beta'], url: '/api/kode/avatars/media?avatar=beta&v=1' },
  ]
  const map1 = getAvatarLookupMap(list)
  const map2 = getAvatarLookupMap(list)
  assert.equal(map1, map2, 'memoizes lookup Map by avatars array reference')
  assert.equal(findAvatarArtwork(list, 'gallery/alpha'), list[0])
  assert.equal(findAvatarArtwork(list, 'gallery/old-beta'), list[1])
  assert.equal(findAvatarArtwork(list, 'gallery/missing'), undefined)

  // Verify React.memo comparator isolates non-active rows while refreshing immediately when versioned URL changes.
  let memoWrapped = null
  const avatarSlice = between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt(')
  evalSnippet(avatarSlice, {
    React: { useRef: () => ({ current: null }), memo: (comp, eq) => { memoWrapped = { comp, eq }; return { $$memo: true, comp, eq } } },
    h: () => null,
    useState: init => [init, () => {}],
    useEffect: () => {},
    useAvatarLibrary: () => ({ avatars: [] }),
    transport: null,
    FishLogo: 'Fish',
    IconAgentPresetOutlineRegular: 'Preset',
  })
  assert.ok(memoWrapped && typeof memoWrapped.eq === 'function', 'AgentAvatar is wrapped with React.memo and comparator')
  assert.equal(
    memoWrapped.eq(
      { profile: { type: 'codex', avatar: { id: 'a', url: '/m?v=1' } }, host: 'local', size: 20, status: 'idle', preview: false, compact: false, mediaWidth: 80 },
      { profile: { type: 'codex', avatar: { id: 'a', url: '/m?v=1' } }, host: 'local', size: 20, status: 'idle', preview: false, compact: false, mediaWidth: 80 },
    ),
    true,
    'fresh wrapper object with identical avatar/status/size skips re-render',
  )
  assert.equal(
    memoWrapped.eq(
      { profile: { type: 'codex', avatar: { id: 'a', url: '/m?v=1' } }, host: 'local', size: 20, status: 'idle', preview: false, compact: false, mediaWidth: 80 },
      { profile: { type: 'codex', avatar: { id: 'a', url: '/m?v=2' } }, host: 'local', size: 20, status: 'idle', preview: false, compact: false, mediaWidth: 80 },
    ),
    false,
    'redrawn frame URL (?v=2) triggers re-render',
  )
})

test('P0-3: React.memo(AgentAvatar) object renders AgentAvatar in subagentRowLeading, subagentPillLeading, PaAvatar, and PaAlterView grid instead of fallback icons', async () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const reactMemo = (type, compare = null) => ({
    $$typeof: Symbol.for('react.memo'),
    type,
    compare,
  })

  // 1. Produce the real React.memo-wrapped AgentAvatar object (`typeof MemoAgentAvatar === 'object'`).
  const { AgentAvatar: MemoAgentAvatar } = evalSnippet(
    between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt('),
    {
      React: { useRef: () => ({ current: null }), memo: reactMemo },
      h,
      useState: init => [typeof init === 'function' ? init() : init, () => {}],
      useEffect: () => {},
      useAvatarLibrary: () => ({ avatars: [] }),
      transport: null,
      FishLogo: 'FishLogo',
      IconAgentPresetOutlineRegular: 'PresetIcon',
    },
    ['AgentAvatar'],
  )
  assert.equal(typeof MemoAgentAvatar, 'object')
  assert.equal(MemoAgentAvatar.$$typeof, Symbol.for('react.memo'))
  assert.equal(typeof MemoAgentAvatar.type, 'function')
  assert.equal(typeof MemoAgentAvatar.compare, 'function')

  // 2. Verify subagentRowLeading & subagentPillLeading render MemoAgentAvatar rather than fallback branch/users icons.
  const subagentsSlice = between(subagentsSource, '  const pillStateRanks =', '  function subagentMetaTag(')
  const subagentExports = evalSnippet(subagentsSlice, {
    h,
    AgentAvatar: MemoAgentAvatar,
    IconBranchOutlineRegular: 'IconBranchOutlineRegular',
    IconUsersOutlineRegular: 'IconUsersOutlineRegular',
  }, ['resolveSubagentAvatar', 'subagentRowLeading', 'subagentPillLeading'])

  const sessionEntry = { key: 'session:s1', type: 'session', id: 's1', childSessionId: 's1', status: 'working', agent: 'Codex', agent_type: 'codex' }
  const sessionResolved = subagentExports.resolveSubagentAvatar(sessionEntry, {})
  const sessionRow = subagentExports.subagentRowLeading(sessionEntry, { resolved: sessionResolved }, 'running')
  assert.equal(sessionRow.isAvatar, true, 'session row recognizes React.memo(AgentAvatar)')
  assert.equal(sessionRow.node.type, MemoAgentAvatar)
  assert.equal(sessionRow.node.props.size, 32)
  assert.equal(sessionRow.node.props.status, 'running')

  const identifiedSubagent = { key: 'agent:a1', type: 'subagent', id: 'a1', status: 'waiting', agent: 'Claude Code', agent_type: 'claude' }
  const identifiedResolved = subagentExports.resolveSubagentAvatar(identifiedSubagent, {})
  const subagentRow = subagentExports.subagentRowLeading(identifiedSubagent, { resolved: identifiedResolved }, 'awaiting')
  assert.equal(subagentRow.isAvatar, true, 'identified CLI subagent row recognizes React.memo(AgentAvatar)')
  assert.equal(subagentRow.node.type, MemoAgentAvatar)
  assert.equal(subagentRow.node.props.status, 'awaiting')

  const anonSubagent = { key: 'agent:anon', type: 'subagent', id: 'anon', status: 'working' }
  const anonResolved = subagentExports.resolveSubagentAvatar(anonSubagent, {})
  const anonRow = subagentExports.subagentRowLeading(anonSubagent, { resolved: anonResolved }, 'running')
  assert.equal(anonRow.isAvatar, false, 'anonymous CLI subagent without identity keeps fallback icon')
  assert.equal(anonRow.node.type, 'IconUsersOutlineRegular')

  const pillLeading = subagentExports.subagentPillLeading([
    { entry: sessionEntry, state: 'running', resolved: sessionResolved },
    { entry: anonSubagent, state: 'awaiting', resolved: anonResolved },
  ], { cliSubagentCount: 1 })
  assert.equal(pillLeading.isStack, true, 'SubagentsPill renders avatar stack when AgentAvatar is React.memo object')
  assert.equal(pillLeading.node.props.className, 'kode-subagents-stack')
  const pillAvatars = flatten(pillLeading.node).filter(n => n.type === MemoAgentAvatar)
  assert.equal(pillAvatars.length, 1, 'identified slot renders MemoAgentAvatar')
  assert.equal(pillAvatars[0].props.size, 20)
  assert.equal(pillAvatars[0].props.status, 'running')
  assert.equal(
    flatten(pillLeading.node).filter(n => n.props?.className === 'kode-subagents-stack-fallback').length,
    1,
    'unidentified slot inside stack renders fallback badge',
  )

  // Missing AgentAvatar binding still degrades safely without throwing ReferenceError.
  const noAvatarSubagents = evalSnippet(subagentsSlice, {
    h,
    IconBranchOutlineRegular: 'IconBranchOutlineRegular',
    IconUsersOutlineRegular: 'IconUsersOutlineRegular',
  }, ['subagentRowLeading', 'subagentPillLeading'])
  assert.equal(noAvatarSubagents.subagentRowLeading(sessionEntry, { resolved: sessionResolved }, 'running').isAvatar, false)
  assert.equal(noAvatarSubagents.subagentPillLeading([{ entry: sessionEntry, state: 'running', resolved: sessionResolved }], { cliSubagentCount: 0 }).isStack, false)

  // 3. Verify PaAvatar & PaAlterView (PaAlterPanel avatar selection grid) render MemoAgentAvatar instead of starburst fallback SVG.
  const paHooks = createHookRunner()
  const paAvatars = [
    { id: 'gallery/Kode娘', aliases: [], name: 'Kode娘', url: '/api/kode/avatars/media?avatar=kode-girl' },
    { id: 'gallery/fox', aliases: [], name: 'Fox', url: '/api/kode/avatars/media?avatar=fox' },
  ]
  const paSlice = [
    "const PA_ICON_PATHS = ['M1', 'M2', 'M3'], PA_ICON_DOT = { cx: 18.2, cy: 5.8, r: 1.15 }, sidebarIconSize = 18",
    between(paSource, '  function buildPaIdentityUpdate(', '  async function refreshPaSummary('),
    between(paSource, '  function paIcon(', '  function usePaPanelSelected('),
    between(paSource, '  function PaAlterPanel(', '  function KodePaPage('),
  ].join('\n')
  const { PaAvatar, PaAlterPanel: PaAlterView } = evalSnippet(paSlice, {
    decisionCopy: zh => zh,
    h,
    useState: paHooks.useState,
    useEffect: paHooks.useEffect,
    DEFAULT_PA_NAME: 'Kira',
    AgentAvatar: MemoAgentAvatar,
    botProfile: d => ({ type: 'custom', avatar: d?.avatar ? { id: d.avatar } : null }),
    useAvatarLibrary: () => ({ loaded: true, avatars: paAvatars, error: '' }),
    findAvatarArtwork: (list, id) => list.find(row => row.id === id || row.aliases?.includes(id)),
    publishPaIdentityConfig: () => {},
    paErrorMessage: err => String(err?.message ?? err),
    paFormatTime: ms => String(ms),
    paReportMarkdown: s => s,
    PanelMarkdown: 'PanelMarkdown',
    loadAvatars: async () => {},
    openMemoryPage: () => {},
    openSettings: () => {},
    avatarContext: null,
    kodeT: (s, params) => params ? s.replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? '')) : s,
    paRequest: async path => {
      if (path === '/config') {
        return {
          data: {
            name: '阿诺',
            avatar: 'gallery/Kode娘',
            home_dir: '/tmp/pa',
            reflection_enabled: true,
            reflection_cron: '0 22 * * *',
            auto_drive_level: 'observe_only',
            architecture_smell_fix_threshold: 2,
            version: 1,
          },
        }
      }
      if (path === '/files/AGENT.md') return { data: { name: 'AGENT.md', content: '# PA', sha256: 's1', version: 1, updated_at_ms: 1000 } }
      if (path === '/git') return { data: { branch: 'kode-pa', head_sha: 'abcdef1234567', backup_pa: true } }
      if (path === '/files/MEMORY.md') return { data: { content: '' } }
      return { data: {} }
    },
  }, ['PaAvatar', 'PaAlterPanel'])

  const customPaAvatar = PaAvatar({ avatar: 'gallery/Kode娘', size: 48, preview: true, orb: true })
  assert.equal(customPaAvatar.props.className, 'kode-pa-avatar-frame is-orb')
  assert.equal(customPaAvatar.props['data-pa-avatar'], 'gallery/Kode娘')
  assert.equal(customPaAvatar.children[0].type, MemoAgentAvatar, 'PaAvatar renders React.memo(AgentAvatar) instead of starburst orb')
  assert.equal(customPaAvatar.children[0].props.size, 48)
  assert.equal(customPaAvatar.children[0].props.preview, true)
  assert.equal(flatten(customPaAvatar).filter(n => n.type === 'svg').length, 0)

  const defaultPaAvatar = PaAvatar({ avatar: null, size: 36, orb: true })
  assert.equal(defaultPaAvatar.props.className, 'kode-pa-avatar-orb')
  assert.equal(defaultPaAvatar.children[0].type, 'svg', 'null PA avatar keeps default starburst SVG')

  // Mount PaAlterView, flush async load(), and inspect identity preview + avatar selection grid.
  const renderPaAlter = () => {
    paHooks.reset()
    return PaAlterView({ refresh: () => {} })
  }
  renderPaAlter()
  await new Promise(resolve => setImmediate(resolve))
  let alterTree = renderPaAlter()

  const identityRow = flatten(alterTree).find(n => n.props?.className === 'kode-pa-identity-row')
  assert.ok(identityRow, 'PaAlterView renders identity row after config loads')
  const previewPaAvatarEl = flatten(identityRow).find(n => n.type === PaAvatar)
  assert.ok(previewPaAvatarEl, 'identity row renders 48px PaAvatar')
  const expandedPreviewPaAvatar = previewPaAvatarEl.type(previewPaAvatarEl.props)
  assert.equal(expandedPreviewPaAvatar.children[0].type, MemoAgentAvatar, 'identity row 48px PaAvatar expands to MemoAgentAvatar')

  const paGrid = flatten(alterTree).find(n => String(n.props?.className ?? '').includes('kode-pa-avatar-grid'))
  assert.ok(paGrid, 'PaAlterView renders kode-pa-avatar-grid')
  const choiceButtons = paGrid.children.filter(n => n?.type === 'button' && n.props?.className === 'kode-avatar-choice')
  assert.equal(choiceButtons.length, 3, 'default button + 2 gallery avatar buttons')

  // Default button renders starburst PaAvatar (avatar: null), while gallery buttons render MemoAgentAvatar directly.
  assert.equal(choiceButtons[0].children[0].type, PaAvatar)
  assert.equal(choiceButtons[0].children[0].props.avatar, null)

  const kodeGirlBtn = choiceButtons.find(btn => btn.props.title === 'Kode娘')
  const foxBtn = choiceButtons.find(btn => btn.props.title === 'Fox')
  assert.equal(kodeGirlBtn.props['aria-pressed'], true)
  assert.equal(kodeGirlBtn.children[0].type, MemoAgentAvatar, 'selected PA grid item renders MemoAgentAvatar directly')
  assert.equal(kodeGirlBtn.children[0].props.size, 36)
  assert.equal(kodeGirlBtn.children[0].props.preview, true)
  assert.equal(flatten(kodeGirlBtn).filter(n => n.type === PaAvatar || n.type === 'svg').length, 0)

  assert.equal(foxBtn.props['aria-pressed'], false)
  assert.equal(foxBtn.children[0].type, MemoAgentAvatar, 'unselected PA grid item renders MemoAgentAvatar directly')
  assert.equal(foxBtn.children[0].props.preview, false)

  foxBtn.props.onMouseEnter()
  alterTree = renderPaAlter()
  const hoveredFoxBtn = flatten(alterTree).find(n => n.type === 'button' && n.props?.title === 'Fox')
  assert.equal(hoveredFoxBtn.children[0].type, MemoAgentAvatar)
  assert.equal(hoveredFoxBtn.children[0].props.preview, true, 'hovering PA grid item activates preview on MemoAgentAvatar')
  paHooks.cleanup()
})

test('P0-4: video keeps opacity:1 & filter:none for hardware overlay, static ::after scrim controls dimming, and motion mode downgrades backdrop-filter', () => {
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  evalSnippet(stylesSource, {
    document: { createElement: () => styleNode, head: { append(n) { css = n.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  const baseVideoRule = css.match(/\.kode-scene-video>video\{([^}]*)\}/)
  assert.ok(baseVideoRule, 'found base .kode-scene-video>video rule')
  assert.match(baseVideoRule[1], /(?:^|;)opacity:1(?:;|$)/, 'base scene video keeps strict opacity:1 for hardware overlay')
  assert.match(baseVideoRule[1], /(?:^|;)filter:none(?:;|$)/, 'base scene video keeps strict filter:none for hardware overlay')
  assert.doesNotMatch(baseVideoRule[1], /--kode-scene-(?:video-)?opacity/, 'base scene video must not dim via video opacity')

  const motionVideoRule = css.match(/\.kode-scene-video\[data-scene-mode="motion"\]>video\{([^}]*)\}/)
  assert.ok(motionVideoRule, 'found motion video rule')
  assert.match(motionVideoRule[1], /(?:^|;)opacity:1(?:;|$)/, 'motion video keeps strict opacity:1 for hardware overlay')
  assert.match(motionVideoRule[1], /(?:^|;)filter:none(?:;|$)/, 'motion video keeps strict filter:none for hardware overlay')
  assert.doesNotMatch(motionVideoRule[1], /filter\s*:\s*(?!none\b)/, 'removes per-frame CSS filter on motion video')
  assert.match(motionVideoRule[1], /transform:translateZ\(0\)/)
  assert.match(motionVideoRule[1], /contain:strict/)

  // Dimming & readability scrim live on the independent static ::after overlay driven by --kode-scene-opacity.
  const baseScrimRule = css.match(/\.kode-scene-video::after\{([^}]*)\}/)
  assert.ok(baseScrimRule, 'found static .kode-scene-video::after scrim rule')
  assert.match(baseScrimRule[1], /position:absolute/)
  assert.match(baseScrimRule[1], /inset:0/)
  assert.match(baseScrimRule[1], /z-index:1/)
  assert.match(baseScrimRule[1], /pointer-events:none/)
  assert.match(baseScrimRule[1], /--kode-scene-opacity/)

  const motionScrimRule = css.match(/\.kode-scene-video\[data-scene-mode="motion"\]::after\{([^}]*)\}/)
  assert.ok(motionScrimRule, 'found motion ::after gradient scrim rule')
  assert.match(motionScrimRule[1], /--kode-scene-opacity/)
  assert.match(motionScrimRule[1], /linear-gradient\(90deg,/)

  const darkMotionScrimRule = css.match(/body\[data-ds-dark-theme\] \.kode-scene-video\[data-scene-mode="motion"\]::after\{([^}]*)\}/)
  assert.ok(darkMotionScrimRule, 'found dark-theme motion ::after scrim rule')
  assert.match(darkMotionScrimRule[1], /--kode-scene-opacity/)
  assert.doesNotMatch(css, /--kode-scene-video-opacity/, 'obsolete video opacity variable removed from styles.js')
  assert.match(css, /body:has\(\[data-kode-scene-motion\]\) \.kode-settings-mask\{backdrop-filter:none;-webkit-backdrop-filter:none\}/)

  // PA cockpit CSS aligns --kode-scene-base with --pa-canvas, keeps backdrop-filter in still/off mode, and downgrades only under [data-kode-scene-motion] / active motion video.
  assert.match(paSource, /\.kode-pa-chat-panel\[data-kode-scene\] \{[\s\S]*?--kode-scene-base: var\(--pa-canvas\);/)
  assert.doesNotMatch(paSource, /--kode-scene-video-opacity/, 'obsolete video opacity variable removed from pa-cockpit.js')
  assert.match(paSource, /\.kode-pa-chat-panel\[data-kode-scene\] \.kode-pa-composer-shell \{[\s\S]*?backdrop-filter: blur\(10px\);/)
  assert.match(paSource, /\.kode-pa-chat-panel\[data-kode-scene\]\[data-kode-scene-motion\] \.kode-pa-composer-shell,[\s\S]*?backdrop-filter: none;[\s\S]*?-webkit-backdrop-filter: none;/)
  assert.doesNotMatch(paSource, /\.kode-pa-sidebar-card\b/, 'PA sidebar entry reuses Scheme B partner card without frosted glass backdrop-filter')
  assert.match(paSource, /const paHasScene = Boolean\(!incognito && \(paBgImage \|\| paBgVideo\)\)/, 'incognito still hides PA scene')
  assert.match(paSource, /const paMotionActive = Boolean\(paShowVideo && paBgDisplay === 'motion'\)/)
  assert.match(paSource, /'data-kode-scene-motion': paMotionActive \? '' : undefined/)
})

test('P1-6: w= width tiers for botBannerStyle (320), SidebarAgentAvatar (80), and sceneBackgroundOptions (960/1280)', () => {
  const urlSlice = between(appearanceSource, '  const ARTWORK_WIDTH_BUCKETS =', '  const MAX_IMAGE_DECODE_CONCURRENCY =')
  const bgOptSlice = between(appearanceSource, '  function sceneBackgroundOptions(', '  const MAX_SESSION_AVATAR_HINTS =')
  const bannerSlice = between(botProfileSource, '  function botBannerStyle(', '  function botOfSession(')

  // Standard 1000px 1x viewport -> w=960
  const narrowEnv = evalSnippet(`${urlSlice}\n${bgOptSlice}\n${bannerSlice}`, {
    URL,
    window: { innerWidth: 1000, devicePixelRatio: 1 },
    transport: null,
    BOT_BANNER_PRESETS: [],
  }, ['artworkMediaUrl', 'sceneBackgroundOptions', 'localArtworkUrl', 'botBannerStyle'])
  assert.deepEqual(narrowEnv.sceneBackgroundOptions(), { width: 960, explicit: true })
  assert.equal(
    narrowEnv.localArtworkUrl('/api/kode/avatars/background?avatar=k&v=1', narrowEnv.sceneBackgroundOptions()),
    '/api/kode/avatars/background?avatar=k&v=1&w=960',
  )

  // Retina 1440px 2x viewport -> w=1280
  const wideEnv = evalSnippet(`${urlSlice}\n${bgOptSlice}\n${bannerSlice}`, {
    URL,
    window: { innerWidth: 1440, devicePixelRatio: 2 },
    transport: null,
    BOT_BANNER_PRESETS: [],
  }, ['artworkMediaUrl', 'sceneBackgroundOptions', 'localArtworkUrl', 'botBannerStyle'])
  assert.deepEqual(wideEnv.sceneBackgroundOptions(), { width: 1280, explicit: true })
  assert.equal(
    wideEnv.localArtworkUrl('/api/kode/avatars/background?avatar=k&v=1', wideEnv.sceneBackgroundOptions()),
    '/api/kode/avatars/background?avatar=k&v=1&w=1280',
  )

  // botBannerStyle explicitly requests w=320 by default (sidebar rows) and supports custom width (960 for wide settings topbar)
  const banner = narrowEnv.botBannerStyle(
    { avatars: [{ id: 'gallery/kanade', banner: '/api/kode/avatars/background?avatar=gallery%2Fkanade&variant=banner&v=1' }] },
    { avatar: 'gallery/kanade' },
    'local',
  )
  assert.equal(banner.kind, 'image')
  assert.match(banner.url, /[?&]w=320(?:&|$)/)
  const wideBanner = narrowEnv.botBannerStyle(
    { avatars: [{ id: 'gallery/kanade', banner: '/api/kode/avatars/background?avatar=gallery%2Fkanade&variant=banner&v=1' }] },
    { avatar: 'gallery/kanade' },
    'local',
    960,
  )
  assert.equal(wideBanner.kind, 'image')
  assert.match(wideBanner.url, /[?&]w=960(?:&|$)/)
  assert.match(botProfileSource, /topbarBanner\s*=[\s\S]*?botBannerStyle\(settingsLibrary,\s*draft,\s*'local',\s*960\)/)

  // SidebarAgentAvatar passes mediaWidth: 80 and AgentAvatar appends w=80
  const sidebarMatches = modelSource.match(/SidebarAgentAvatar[\s\S]*?return null\n  \}/)
  assert.ok(sidebarMatches)
  assert.equal((sidebarMatches[0].match(/mediaWidth: 80/g) ?? []).length, 3, 'all 3 SidebarAgentAvatar render branches pass mediaWidth: 80')

  const hooks = createHookRunner()
  const { AgentAvatar } = evalSnippet(
    `${urlSlice}\n${between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt(')}`,
    {
      URL,
      React: { useRef: hooks.useRef },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useAvatarLibrary: () => ({ loaded: true, error: '', avatars: [{ id: 'gallery/a', animations: { idle: ['/api/kode/avatars/media?avatar=gallery%2Fa&state=idle&frame=1&v=1'] } }] }),
      transport: null,
      FishLogo: 'Fish',
      IconAgentPresetOutlineRegular: 'Preset',
    },
    ['AgentAvatar'],
  )
  hooks.reset()
  const rendered = AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/a' } }, size: 20, mediaWidth: 80, status: 'idle' })
  assert.equal(rendered.children[0].children[0].props.src, '/api/kode/avatars/media?avatar=gallery%2Fa&state=idle&frame=1&v=1&w=80')
  hooks.cleanup()
})

test('P1-6: BackgroundVideo reuses same-src <video> DOM across session switches and uses preload="none" in still mode', () => {
  const videoSlice = between(appearanceSource, '  const canAnimate =', '  function syncAvatarAnimationTimer(')
    + between(appearanceSource, '  function BackgroundVideo(', '  function sceneBackgroundOptions(')

  let createdVideos = 0
  const scheduledTimers = []
  class FakeVideoElement {
    constructor() {
      createdVideos += 1
      this.id = `video-${createdVideos}`
      this.readyState = 3
      this.paused = true
      this.ended = false
      this.attrs = new Map()
      this.listeners = new Map()
      this.parentElement = null
      this.loadCalls = 0
      this.removedSrc = 0
    }
    setAttribute(k, v) { this.attrs.set(k, String(v)) }
    hasAttribute(k) { return this.attrs.has(k) }
    removeAttribute(k) { if (k === 'src') this.removedSrc += 1; this.attrs.delete(k) }
    addEventListener(type, fn) { this.listeners.set(type, fn) }
    removeEventListener(type) { this.listeners.delete(type) }
    play() { this.paused = false; return Promise.resolve() }
    pause() { this.paused = true }
    load() { this.loadCalls += 1 }
    remove() {
      if (this.parentElement) {
        const idx = this.parentElement.children.indexOf(this)
        if (idx >= 0) this.parentElement.children.splice(idx, 1)
        this.parentElement = null
      }
    }
  }
  const makeContainer = () => ({
    children: [],
    appendChild(el) { el.parentElement = this; this.children.push(el) },
  })
  const containerA = makeContainer()
  const containerB = makeContainer()
  let activeContainer = containerA
  const hooksA = createHookRunner()
  const hooksB = createHookRunner()
  let activeHooks = hooksA
  const reduced = { matches: false, addEventListener() {}, removeEventListener() {} }

  const { BackgroundVideo } = evalSnippet(videoSlice, {
    HTMLVideoElement: FakeVideoElement,
    document: {
      hidden: false,
      hasFocus: () => true,
      documentElement: { hasAttribute: () => false },
      createElement: tag => { assert.equal(tag, 'video'); return new FakeVideoElement() },
      addEventListener() {},
      removeEventListener() {},
    },
    window: { matchMedia: () => reduced, addEventListener() {}, removeEventListener() {} },
    navigator: {},
    setTimeout: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} }
      scheduledTimers.push(handle)
      return handle
    },
    clearTimeout: handle => { if (handle) handle.cleared = true },
    React: {
      useRef: init => {
        const r = activeHooks.useRef(init)
        if (init === undefined && r.current === undefined) r.current = { parentElement: activeContainer }
        return r
      },
    },
    useState: init => activeHooks.useState(init),
    useEffect: (fn, deps) => activeHooks.useEffect(fn, deps),
    h: (type, props) => ({ type, props }),
  }, ['BackgroundVideo'])

  // Mount session A with src=/shared.mp4 -> creates video-1
  hooksA.reset()
  BackgroundVideo({ src: '/shared.mp4', poster: '/bg.webp', animate: true, reuse: true })
  assert.equal(createdVideos, 1)
  assert.equal(containerA.children.length, 1)
  const firstVideoEl = containerA.children[0]
  assert.equal(firstVideoEl.preload, 'auto')

  // Unmount session A (switching to session B) -> parks readyState>=3 video-1 in pool with 20s TTL, preload="metadata", and pause()-only (no src removal/load)
  hooksA.cleanup()
  assert.equal(containerA.children.length, 0)
  assert.equal(firstVideoEl.paused, true)
  assert.equal(firstVideoEl.preload, 'metadata', 'parking in pool downgrades preload to metadata to stop 12MB background pull')
  assert.equal(firstVideoEl.removedSrc, 0, 'parking in pool keeps src intact without calling removeAttribute(src)')
  assert.equal(firstVideoEl.loadCalls, 0, 'parking in pool does not reset decoder via load()')
  assert.equal(scheduledTimers.at(-1).delay, 20_000, 'pool TTL is 20s to avoid retaining Chromium >15s offscreen suspended zombies')

  // Mount session B with the SAME src=/shared.mp4 -> reuses video-1 without creating a new <video> and restores preload="auto"
  activeContainer = containerB
  activeHooks = hooksB
  hooksB.reset()
  BackgroundVideo({ src: '/shared.mp4', poster: '/bg.webp', animate: true, reuse: true })
  assert.equal(createdVideos, 1, 'same-src session switch reuses pooled <video> DOM element')
  assert.equal(containerB.children[0], firstVideoEl)
  assert.equal(firstVideoEl.preload, 'auto', 'restoring pooled video in motion mode sets preload back to auto')

  // Still mode with poster sets preload="none"
  hooksB.reset()
  BackgroundVideo({ src: '/shared.mp4', poster: '/bg.webp', animate: false, reuse: true })
  assert.equal(containerB.children[0].preload, 'none')
  hooksB.cleanup()

  // Unmounting while readyState < 3 (0, 1, 2) does NOT enter pool and immediately calls releaseVideo() to abort HTTP Range stream.
  BackgroundVideo._pool.clear()
  for (const unbufferedState of [0, 1, 2]) {
    const c = makeContainer()
    const hk = createHookRunner()
    activeContainer = c
    activeHooks = hk
    hk.reset()
    BackgroundVideo({ src: `/unbuffered-${unbufferedState}.mp4`, animate: true, reuse: true })
    const el = c.children[0]
    el.readyState = unbufferedState
    hk.cleanup()
    assert.equal(BackgroundVideo._pool.has(`/unbuffered-${unbufferedState}.mp4`), false, `readyState=${unbufferedState} must not enter pool`)
    assert.equal(el.paused, true)
    assert.equal(el.removedSrc, 1, `readyState=${unbufferedState} removes src immediately to abort Range request`)
    assert.equal(el.loadCalls, 1, `readyState=${unbufferedState} calls load() immediately to abort Range stream`)
  }
  assert.equal(BackgroundVideo._pool.size, 0)

  // Pool retains up to 3 distinct readyState>=3 videos with LRU eviction on the 4th.
  BackgroundVideo._pool.clear()
  const parked = []
  for (let i = 1; i <= 3; i++) {
    const c = makeContainer()
    const hk = createHookRunner()
    activeContainer = c
    activeHooks = hk
    hk.reset()
    BackgroundVideo({ src: `/v-${i}.mp4`, animate: true, reuse: true })
    parked.push(c.children[0])
    hk.cleanup()
    assert.equal(parked.at(-1).preload, 'metadata')
  }
  assert.equal(BackgroundVideo._pool.size, 3, 'pool holds 3 distinct videos without evicting')
  assert.equal(parked[0].removedSrc, 0)

  // Access /v-1.mp4 to promote it in LRU order (restoring preload="auto"), then park it back (downgrading to "metadata").
  {
    const c = makeContainer()
    const hk = createHookRunner()
    activeContainer = c
    activeHooks = hk
    hk.reset()
    BackgroundVideo({ src: '/v-1.mp4', animate: true, reuse: true })
    assert.equal(c.children[0], parked[0], 'reuses /v-1.mp4 from 3-slot pool')
    assert.equal(parked[0].preload, 'auto')
    hk.cleanup()
    assert.equal(parked[0].preload, 'metadata')
  }
  // Insert 4th distinct video -> evicts /v-2.mp4 (now LRU), preserving /v-1.mp4 and /v-3.mp4.
  {
    const c = makeContainer()
    const hk = createHookRunner()
    activeContainer = c
    activeHooks = hk
    hk.reset()
    BackgroundVideo({ src: '/v-4.mp4', animate: true, reuse: true })
    hk.cleanup()
  }
  assert.equal(BackgroundVideo._pool.size, 3)
  assert.equal(BackgroundVideo._pool.has('/v-1.mp4'), true, 'LRU access preserved /v-1.mp4')
  assert.equal(BackgroundVideo._pool.has('/v-3.mp4'), true, 'recent /v-3.mp4 stays in 3-slot pool')
  assert.equal(BackgroundVideo._pool.has('/v-4.mp4'), true, 'newest /v-4.mp4 stays in 3-slot pool')
  assert.equal(BackgroundVideo._pool.has('/v-2.mp4'), false, '4th entry evicted least recently used /v-2.mp4')
  assert.equal(parked[1].removedSrc, 1, 'evicted entry releases src')
  assert.equal(parked[1].loadCalls, 1, 'evicted entry calls load() to reclaim decoder')

  // Firing the 20s TTL timer evicts and releases the parked video.
  const latestTimer = scheduledTimers.at(-1)
  assert.equal(latestTimer.delay, 20_000)
  assert.equal(latestTimer.cleared, false)
  latestTimer.fn()
  assert.equal(BackgroundVideo._pool.has('/v-4.mp4'), false, '20s TTL expiry removes /v-4.mp4 from pool')
  BackgroundVideo._pool.clear()
})

test('P1-6: followBotsFreshness skips focus avatar reload within 5min and loadAvatars avoids empty listener broadcasts on 304', async () => {
  let now = 1_000_000
  let fetchCalls = 0
  let nextResponse = { status: 200, ok: true, body: { avatars: [{ id: 'a1', url: '/m?v=1' }], canRename: false } }
  let listenerCalls = 0
  const winListeners = new Map()
  const docListeners = new Map()
  const addTo = (map, type, fn) => { const s = map.get(type) ?? new Set(); s.add(fn); map.set(type, s) }
  const emit = (map, type) => { for (const fn of [...(map.get(type) ?? [])]) fn() }

  const combined = [
    between(appearanceSource, '  const AVATAR_RETRY_DELAYS =', '  const loadAvatarLibrary ='),
    '  let botsSnapshot = { data: { bots: [] }, error: "" }',
    '  const refreshBots = async () => {}',
    between(botProfileSource, '  let botsWatchingFocus =', '  botsListeners.add('),
  ].join('\n')

  const { loadAvatars, avatarSubscribe, followBotsFreshness } = evalSnippet(combined, {
    Date: { now: () => now },
    setTimeout,
    clearTimeout,
    document: { hidden: false, addEventListener: (t, fn) => addTo(docListeners, t, fn), removeEventListener() {} },
    window: { addEventListener: (t, fn) => addTo(winListeners, t, fn), removeEventListener() {} },
    fetchHost: async () => {
      fetchCalls += 1
      return { status: nextResponse.status, ok: nextResponse.ok, _body: nextResponse.body }
    },
    parseHostJson: async res => res._body,
  }, ['loadAvatars', 'avatarSubscribe', 'followBotsFreshness'])

  const unsub = avatarSubscribe(() => { listenerCalls += 1 })
  followBotsFreshness()

  // Initial load -> 1 fetch, 1 listener notification
  await loadAvatars()
  assert.equal(fetchCalls, 1)
  assert.equal(listenerCalls, 1)

  // Focus after 40s (>30s bots throttle, <5min avatar revalidate) -> must NOT refetch avatars!
  now += 40_000
  emit(winListeners, 'focus')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 1, 'focus within 5min does not force-reload avatars')
  assert.equal(listenerCalls, 1)

  // Focus after 5min + 1s with HTTP 304 -> revalidates once, notifies 0 listeners!
  now += 5 * 60 * 1000 + 1000
  nextResponse = { status: 304, ok: false, body: {} }
  emit(winListeners, 'focus')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 2, 'focus after >5min revalidates avatar catalog')
  assert.equal(listenerCalls, 1, '304 Not Modified must not broadcast to avatarListeners')

  // Focus after another 5min with 200 but redrawn frame URL (?v=2) -> notifies listeners immediately!
  now += 5 * 60 * 1000 + 1000
  nextResponse = { status: 200, ok: true, body: { avatars: [{ id: 'a1', url: '/m?v=2' }], canRename: false } }
  emit(winListeners, 'focus')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 3)
  assert.equal(listenerCalls, 2, 'redrawn frame URL change notifies avatarListeners')

  // Explicit change notification triggers immediate revalidation even within 5min.
  now += 2000
  nextResponse = { status: 200, ok: true, body: { avatars: [{ id: 'a1', url: '/m?v=3' }], canRename: false } }
  emit(winListeners, 'kode-avatars-changed')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCalls, 4)
  assert.equal(listenerCalls, 3)
  unsub()
})

test('P2-8: SessionStatusAvatars avoids JSON.stringify full serialization and filters/throttles MutationObserver bursts', () => {
  const ssaSlice = between(sidebarSource, '  function SessionStatusAvatars(', '  const MemoSessionStatusAvatars =')
  assert.doesNotMatch(ssaSlice, /JSON\.stringify\(\[\.\.\.sessionStates\]/, 'eliminates JSON.stringify([...sessionStates].sort())')
  assert.doesNotMatch(ssaSlice, /JSON\.stringify\(\[\.\.\.workspaceSessionStates\]/, 'eliminates JSON.stringify([...workspaceSessionStates].sort())')
  assert.match(ssaSlice, /MUTATION_THROTTLE_MS/, 'throttles bursty MutationObserver callbacks')
  assert.match(ssaSlice, /recordAffectsRows/, 'filters irrelevant non-row mutations')
  assert.match(ssaSlice, /mediaWidth: 80/, 'uses w=80 for 20px sidebar status avatar overlay')
})

test('Instant switch: AgentAvatar renders frame-0 <img loading="eager"> for small/static avatars without IntersectionObserver gate, while large animated avatars remain viewport-gated', () => {
  const urlSlice = between(appearanceSource, '  const ARTWORK_WIDTH_BUCKETS =', '  const MAX_IMAGE_DECODE_CONCURRENCY =')
  const avatarSlice = between(appearanceSource, '  function avatarAnimationStatus(', '  async function stageAvatarPrompt(')
  const observed = []
  let triggerIntersection = null
  class MockIO {
    constructor(cb) { triggerIntersection = cb }
    observe(el) { observed.push(el) }
    unobserve() {}
    disconnect() {}
  }
  const el = { tag: 'span' }
  const makeEnv = (avatars = []) => {
    const hooks = createHookRunner()
    const { AgentAvatar } = evalSnippet(`${urlSlice}\n${avatarSlice}`, {
      URL,
      IntersectionObserver: MockIO,
      React: { useRef: init => { const r = hooks.useRef(init); if (init === null && r.current === null) r.current = el; return r } },
      h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
      useState: hooks.useState,
      useEffect: hooks.useEffect,
      useAvatarLibrary: () => ({ loaded: true, error: '', avatars }),
      transport: null,
      FishLogo: 'Fish',
      IconAgentPresetOutlineRegular: 'Preset',
    }, ['AgentAvatar'])
    return { AgentAvatar, hooks }
  }

  // 1. Small (size=20) static avatar renders <img src loading="eager" decoding="async"> immediately on frame 0 without IO.
  observed.length = 0
  const envSmall = makeEnv()
  envSmall.hooks.reset()
  const smallTree = envSmall.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/a', url: '/a.webp?v=1' } }, size: 20, status: 'idle' })
  const smallImg = smallTree.children[0].children[0]
  assert.equal(smallImg.type, 'img')
  assert.equal(smallImg.props.src, '/a.webp?v=1', 'small/static avatar renders src immediately on frame 0')
  assert.equal(smallImg.props.loading, 'eager', 'small avatar uses loading="eager"')
  assert.equal(smallImg.props.decoding, 'async')
  assert.equal(observed.length, 0, 'static avatar skips IntersectionObserver registration')
  envSmall.hooks.cleanup()

  // 2. Small animated avatar (size=32, running with 4 frames) renders frame 0 immediately with loading="eager" while still registering IO for moving ticker.
  observed.length = 0
  const envSmallAnim = makeEnv([{ id: 'gallery/b', animations: { running: ['/b-1.webp?v=1', '/b-2.webp?v=1', '/b-3.webp?v=1', '/b-4.webp?v=1'] } }])
  envSmallAnim.hooks.reset()
  const anim32 = envSmallAnim.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/b' } }, size: 32, status: 'running' })
  const img32 = anim32.children[0].children[0]
  assert.equal(img32.props.src, '/b-1.webp?v=1', 'size<=32 animated avatar renders frame 0 immediately without waiting for IO')
  assert.equal(img32.props.loading, 'eager')
  assert.equal(observed.length, 1, 'animated avatar still observes viewport so offscreen ticker pauses')
  envSmallAnim.hooks.cleanup()

  // 3. Large animated avatar (size=48, preview=true with 2 frames) keeps IntersectionObserver gate and loading="lazy".
  observed.length = 0
  const envLargeAnim = makeEnv([{ id: 'gallery/c', animations: { idle: ['/c-1.webp?v=1', '/c-2.webp?v=1'] } }])
  envLargeAnim.hooks.reset()
  const beforeIO = envLargeAnim.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/c' } }, size: 48, preview: true })
  assert.equal(beforeIO.children[0].children[0].props.src, null, 'large animated avatar stays gated until IntersectionObserver fires')
  assert.equal(beforeIO.children[0].children[0].props.loading, 'lazy')
  triggerIntersection([{ target: el, isIntersecting: true }])
  envLargeAnim.hooks.reset()
  const afterIO = envLargeAnim.AgentAvatar({ profile: { type: 'codex', avatar: { id: 'gallery/c' } }, size: 48, preview: true })
  assert.equal(afterIO.children[0].children[0].props.src, '/c-1.webp?v=1')
  envLargeAnim.hooks.cleanup()
})

test('Instant switch: PanelAgentRow & SessionParentSection parallelize useAvatarRules/useAvatarLibrary, BotSessionsSection throttles refreshBots >= 15s, and openPeerSession/SessionParentSection seed wallpaper hints before jump', async () => {
  // 1. PanelAgentRow calls useAvatarLibrary(true) even while avatarRules.rules is empty/loading.
  const panelRowSlice = between(panelSource, '  function PanelAgentRow(', '  function useSlotEntry(')
  const libEnabledCalls = []
  const { PanelAgentRow } = evalSnippet(panelRowSlice, {
    sessionIntentTitle: value => value,
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [], agents: [] }),
    useSessionStatuses: () => new Map(),
    useSessionCatalog: () => ({}),
    useAvatarRules: () => ({ rules: [], loaded: false }),
    useAvatarLibrary: enabled => { libEnabledCalls.push(enabled); return { avatars: [], loaded: false } },
    panelAvatarState: () => 'idle',
    panelAgentProfile: () => ({ name: 'Codex', type: 'codex', profile: { type: 'codex' } }),
    panelRelativeTime: () => '刚刚',
    panelDetailTag: () => null,
    panelStateLabels: { idle: '空闲' },
    SessionPanelRow: 'SessionPanelRow',
    AgentAvatar: 'AgentAvatar',
    kodeT: s => s,
  }, ['PanelAgentRow'])
  PanelAgentRow({ row: { id: 'child-1' }, title: 'Child', kind: '子会话', onOpen: () => {} })
  assert.deepEqual(libEnabledCalls, [true], 'PanelAgentRow invokes useAvatarLibrary in parallel without waiting for avatarRules.rules.length')

  // 2. BotSessionsSection throttles refreshBots on session switch to >= 15s.
  const botSecSlice = between(panelSource, '  function BotSessionsSection(', '  // ── P0: the session tree')
  const refreshOpts = []
  const botSecHooks = createHookRunner()
  const { BotSessionsSection } = evalSnippet(botSecSlice, {
    h: () => null,
    useState: botSecHooks.useState,
    useEffect: botSecHooks.useEffect,
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBotsData: () => ({ bots: [] }),
    botOfSession: () => undefined,
    useSessionStatuses: () => new Map(),
    useSessionCatalog: () => ({}),
    refreshBots: opts => { refreshOpts.push(opts); return Promise.resolve() },
  }, ['BotSessionsSection'])
  botSecHooks.reset()
  BotSessionsSection({ sessionId: 's-1' })
  assert.equal(refreshOpts.length, 1)
  assert.ok(refreshOpts[0].minIntervalMs >= 15000, `BotSessionsSection refreshBots minIntervalMs >= 15000 (got ${refreshOpts[0]?.minIntervalMs})`)
  botSecHooks.cleanup()

  // 3. SessionParentSection calls useAvatarLibrary in parallel and seeds wallpaper hint BEFORE openSession.
  const parentSlice = between(panelSource, '  function SessionParentSection(', '  /** P2: permission tier')
  const parentLibCalls = []
  const parentOrder = []
  const { SessionParentSection } = evalSnippet(parentSlice, {
    parseSessionIntentTitle,
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [{ id: 's-parent', agent: { avatar: { id: 'gallery/kanade' } } }] }] }),
    useBotsData: () => ({ bots: [{ id: 'b1', name: '小奏', main_session_id: 's-parent', avatar: 'gallery/kanade', sessions: [{ id: 's-child' }] }] }),
    useSessionStatuses: () => new Map(),
    useSessionTreeLinks: () => [{ parent: 's-parent', child: 's-child' }],
    useSessionCatalog: () => ({}),
    useAvatarRules: () => ({ rules: [], loaded: false }),
    useAvatarLibrary: enabled => { parentLibCalls.push(enabled); return { avatars: [], loaded: false } },
    botOfSession: roster => roster.bots[0],
    resolveChildParentSession: () => ({ id: 's-parent', name: '小奏', isPartnerMain: true, bot: { id: 'b1', avatar: 'gallery/kanade' }, profile: { type: 'custom', avatar: { id: 'gallery/kanade' } } }),
    resolveSidebarSessionAvatarHint: ({ sessionId }) => ({ avatarId: 'gallery/kanade', partnerMain: true, botId: 'b1', source: 'bot', rowKnown: true, sessionId }),
    seedSidebarSessionWallpaperHint: (hostId, sid, hint) => { parentOrder.push(['seed', hostId, sid, hint.avatarId, hint.partnerMain]) },
    avatarContext: { get: name => name === 'uiWorkspace' ? { openSession: id => { assert.equal(id, 's-parent'); parentOrder.push(['open', id]); return Promise.resolve() } } : undefined },
    panelAvatarState: () => 'delegating',
    SessionPanelRow: 'SessionPanelRow',
    AgentAvatar: 'AgentAvatar',
    kodeT: s => s,
  }, ['SessionParentSection'])
  const parentRow = SessionParentSection({ sessionId: 's-child', dismissOverlay: () => parentOrder.push(['dismiss']) })
  assert.deepEqual(parentLibCalls, [true], 'SessionParentSection calls useAvatarLibrary in parallel with useAvatarRules')
  parentRow.props.onClick()
  assert.deepEqual(parentOrder, [
    ['dismiss'],
    ['seed', 'local', 's-parent', 'gallery/kanade', true],
    ['open', 's-parent'],
  ], 'SessionParentSection seeds wallpaper hint synchronously before openSession')

  // 4. openPeerSession seeds wallpaper hint BEFORE switchHost (including treeLink/rule child session not in directory).
  const peerSlice = between(messagingSource, '  async function openPeerSession(', '  function RelayToggle(')
  const peerOrder = []
  const { openPeerSession } = evalSnippet(peerSlice, {
    transport: { current: 'local' },
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }) },
    botsSnapshot: { data: { bots: [] } },
    sessionTreeStore: { links: [{ parent: 's-main', child: 's-child-rule', model: 'deepseek-v4.1-flash' }] },
    avatarRulesState: { rules: [{ id: 'r1', enabled: true, avatarId: 'gallery/DeepSeek娘' }], loaded: true },
    avatarSnapshot: { avatars: [{ id: 'gallery/DeepSeek娘' }], loaded: true },
    resolveSidebarSessionAvatarHint: () => ({ avatarId: null, partnerMain: false, botId: null, source: 'none', rowKnown: false }),
    resolveSessionAvatarState: ({ sessionId }) => sessionId === 's-child-rule'
      ? { avatarId: 'gallery/DeepSeek娘', authoritative: true, hintUsed: false, deferPartnerMain: false, source: 'rule' }
      : { avatarId: null },
    seedSidebarSessionWallpaperHint: (hostId, sid, hint) => { peerOrder.push(['seed', hostId, sid, hint.avatarId]) },
    switchHost: async (hostId, opts) => { peerOrder.push(['switchHost', hostId, opts.sessionId, opts.resume]) },
    showPeerNavigationError: () => {},
  }, ['openPeerSession'])
  await openPeerSession('s-child-rule')
  assert.deepEqual(peerOrder, [
    ['seed', 'local', 's-child-rule', 'gallery/DeepSeek娘'],
    ['switchHost', 'local', 's-child-rule', true],
  ], 'openPeerSession seeds wallpaper hint before switchHost')
})
