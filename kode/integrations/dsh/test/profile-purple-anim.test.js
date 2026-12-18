import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const between = (from, to) => {
  const start = source.indexOf(from)
  assert.ok(start >= 0, `missing start marker: ${from}`)
  const end = source.indexOf(to, start)
  assert.ok(end > start, `missing end marker: ${from} .. ${to}`)
  return source.slice(start, end)
}
const h = (type, props, ...children) => ({
  type,
  props: props ?? {},
  children: children.flat(Infinity).filter(v => v !== false && v != null),
})
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key
const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const c of node) findAll(c, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

function renderRealAvatar(scope, el) {
  if (!el || typeof el !== 'object') return el
  if (el.type === scope.BotAvatar) return renderRealAvatar(scope, scope.BotAvatar(el.props))
  if (el.type === scope.AgentAvatar) return scope.AgentAvatar(el.props)
  return { ...el, children: (el.children ?? []).map(child => renderRealAvatar(scope, child)) }
}

test('useAvatarStatus derives delegating from sessionTreeStore descendants and preserves awaiting > running > delegating priority', () => {
  let statuses = new Map([
    ['parent', { running: false }],
    ['child', { running: true }],
    ['chain-root', { running: false }],
    ['chain-mid', { running: false }],
    ['chain-leaf', { running: true }],
    ['await-parent', { running: false }],
    ['await-child', { running: false, pendingInteraction: { kind: 'approval' } }],
    ['busy-parent', { running: true }],
    ['pending-parent', { running: false, pendingInteraction: { kind: 'question' } }],
    ['idle-parent', { running: false }],
    ['archived-child', { running: true }],
  ])
  let catalogById = {
    'dir-parent': { running: false },
    'cat-parent': { running: false },
    'cat-child': { running: true },
  }
  let dirSnapshot = {
    current: 'local',
    hosts: [{ id: 'local', sessions: [{ id: 'dir-parent', running: false }, { id: 'dir-child', running: true }] }],
  }
  const treeListeners = new Set()
  const sessionTreeStore = {
    links: [
      { parent: 'parent', child: 'child' },
      { parent: 'chain-root', child: 'chain-mid' },
      { parent: 'chain-mid', child: 'chain-leaf' },
      { parent: 'await-parent', child: 'await-child' },
      { parent: 'busy-parent', child: 'child' },
      { parent: 'pending-parent', child: 'child' },
      { parent: 'idle-parent', child: 'archived-child', archived: true },
      { parent: 'cat-parent', child: 'cat-child' },
      { parent: 'dir-parent', child: 'dir-child' },
    ],
    listeners: treeListeners,
  }
  const subscriptions = []
  const scope = {
    sessionTreeStore,
    workspaceDirectoryStore: {
      subscribe: fn => { subscriptions.push(['dir', fn]); return () => {} },
      getSnapshot: () => dirSnapshot,
    },
    avatarContext: {
      get: name => name === 'uiSession'
        ? { sessionStatus: { subscribe: fn => { subscriptions.push(['status', fn]); return () => {} }, getSnapshot: () => statuses } }
        : undefined,
      sessions: {
        list: { subscribe: fn => { subscriptions.push(['catalog', fn]); return () => {} }, getSnapshot: () => ({ byId: catalogById }) },
      },
    },
    useSyncExternalStore: (subscribe, getSnapshot) => {
      const unsub = subscribe(() => {})
      const value = getSnapshot()
      unsub?.()
      return value
    },
  }
  vm.runInNewContext(between('  const emptyAvatarStatuses', '  async function stageAvatarPrompt'), scope)

  assert.equal(scope.useAvatarStatus('parent'), 'delegating', 'idle parent with running direct child is delegating')
  assert.equal(scope.useAvatarStatus('chain-root'), 'delegating', 'idle ancestor with running grandchild is delegating')
  assert.equal(scope.useAvatarStatus('await-parent'), 'delegating', 'idle parent with awaiting child is delegating')
  assert.equal(scope.useAvatarStatus('cat-parent'), 'delegating', 'catalog-only running child triggers delegating')
  assert.equal(scope.useAvatarStatus('dir-parent'), 'delegating', 'directory-only running child triggers delegating')
  assert.equal(scope.useAvatarStatus('busy-parent'), 'running', 'own running outranks delegating')
  assert.equal(scope.useAvatarStatus('pending-parent'), 'awaiting', 'own pendingInteraction outranks running and delegating')
  assert.equal(scope.useAvatarStatus('idle-parent'), 'idle', 'archived child link does not trigger delegating')
  assert.equal(scope.useAvatarStatus('not-loaded'), undefined, 'unloaded session without working children remains undefined')
  assert.equal(treeListeners.size, 0, 'sessionTreeStore listener is cleaned up on unsubscribe')
})

test('AgentIdentity (panel card & header), SidebarAgentAvatar, and SessionParentSection all emit data-avatar-state="delegating" for delegating partner main and ordinary parent sessions', () => {
  let statuses = new Map([
    ['bot-main', { running: false }],
    ['bot-child', { running: true }],
    ['ord-parent', { running: false }],
    ['ord-child', { running: true }],
  ])
  const bot = {
    id: 'kanade',
    name: '小奏-Kode',
    agent_type: 'claude',
    avatar: 'gallery/kanade',
    main_session_id: 'bot-main',
    sessions: [{ id: 'bot-main' }, { id: 'bot-child', kind: 'subtask' }],
  }
  const treeLinks = [
    { parent: 'ord-parent', child: 'ord-child', kind: 'helper', title: '子任务' },
  ]
  const catalogById = {
    'bot-main': { id: 'bot-main', title: '小奏-Kode', running: false },
    'bot-child': { id: 'bot-child', title: '修复紫色动效', running: true },
    'ord-parent': { id: 'ord-parent', title: '普通母会话', running: false },
    'ord-child': { id: 'ord-child', title: '普通子会话', running: true },
  }
  const directoryState = {
    current: 'local',
    hosts: [{
      id: 'local',
      sessions: [
        { id: 'bot-main', running: false, agent: { id: 'claude', name: 'Claude Code', type: 'claude' } },
        { id: 'bot-child', running: true, agent: { id: 'codex', name: 'Codex', type: 'codex' } },
        { id: 'ord-parent', running: false, agent: { id: 'codex', name: 'Codex', type: 'codex' } },
        { id: 'ord-child', running: true, agent: { id: 'codex', name: 'Codex', type: 'codex' } },
      ],
    }],
  }
  const sessionsApi = {
    list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: catalogById }) },
  }
  const scope = {
    React: { Fragment: 'fragment', useRef: value => ({ current: value }), useLayoutEffect() {} },
    h,
    kodeT,
    createPortal: el => el,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {},
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, get) => get(),
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
    IconEditOutlineRegular: 'edit',
    IconSettingsOutlineRegular: 'settings',
    Button: 'Button',
    Tooltip: 'Tooltip',
    HandoffAction: 'HandoffAction',
    SessionPanelRow: 'SessionPanelRow',
    SettingsTag: 'SettingsTag',
    pendingBadges: { approval: { label: '待确认', title: '待确认' } },
    sessionTreeStore: { links: treeLinks, listeners: new Set() },
    workspaceDirectoryStore: { subscribe: () => () => {}, getSnapshot: () => directoryState },
    avatarContext: {
      get: name => name === 'uiSession'
        ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } }
        : name === 'uiWorkspace'
          ? { openSession() {} }
          : undefined,
      sessions: sessionsApi,
    },
    useAvatarLibrary: () => ({ loaded: true, avatars: [] }),
    useDirectory: id => ({
      data: {
        currentProfile: id.startsWith('bot') ? { id: 'claude', name: 'Claude Code', type: 'claude' } : { id: 'codex', name: 'Codex', type: 'codex' },
        types: { claude: { name: 'Claude Code' }, codex: { name: 'Codex' } },
      },
    }),
    useWorkspaceDirectory: () => directoryState,
    useBotsData: () => ({ bots: [bot], agents: [] }),
    useSessionStatuses: () => statuses,
    useSessionTreeLinks: () => treeLinks,
    useSessionCatalog: () => catalogById,
    botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    catalogBlank: () => false,
    openBotSettings() {},
    openAvatarDialog() {},
  }
  vm.runInNewContext([
    between('  const emptyAvatarStatuses', '  async function stageAvatarPrompt'),
    between('  /** Unread bot notifications', '  function BotsSidebarSection('),
    between('  function botProfile(', '  function useCurrentSessionId('),
    between('  // ── Profile-card child rows', '  function PanelAgentRow('),
    between('  function AgentIdentity(', '  function SessionAvatarMenuItem('),
    between('  function SidebarAgentAvatar(', '  // Model and effort open as native submenus'),
    between('  const sessionRowTitle =', '  function SessionPolicySection('),
  ].join('\n'), scope)

  const avatarStatesOf = tree => findAll(renderRealAvatar(scope, tree), n => n?.props?.className === 'kode-agent-avatar')

  // 1. Partner main session delegating: profile card (panel=true, 32px), header (panel=false, 24px), sidebar avatar
  const botPanelAvatars = avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: true }))
  assert.equal(botPanelAvatars.length, 1)
  assert.equal(botPanelAvatars[0].props['data-avatar-state'], 'delegating', 'partner main profile card enters delegating')
  assert.equal(botPanelAvatars[0].props.style.width, 32)

  const botHeaderAvatars = avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: false }))
  assert.equal(botHeaderAvatars.length, 1)
  assert.equal(botHeaderAvatars[0].props['data-avatar-state'], 'delegating', 'partner main header enters delegating')
  assert.equal(botHeaderAvatars[0].props.style.width, 24)

  const botSidebarAvatar = renderRealAvatar(scope, scope.SidebarAgentAvatar({ sessionId: 'bot-main' }))
  assert.equal(botSidebarAvatar.props['data-avatar-state'], 'delegating', 'partner main sidebar avatar enters delegating')

  // 2. Ordinary parent session delegating: profile card (32px) & header (24px)
  const ordPanelAvatars = avatarStatesOf(scope.AgentIdentity({ sessionId: 'ord-parent', sessions: sessionsApi, panel: true }))
  assert.equal(ordPanelAvatars[0].props['data-avatar-state'], 'delegating', 'ordinary parent profile card enters delegating')

  const ordHeaderAvatars = avatarStatesOf(scope.AgentIdentity({ sessionId: 'ord-parent', sessions: sessionsApi, panel: false }))
  assert.equal(ordHeaderAvatars[0].props['data-avatar-state'], 'delegating', 'ordinary parent header enters delegating')

  // 3. SessionParentSection (18px compact) shows delegating for both partner child and ordinary child
  const botParentRow = scope.SessionParentSection({ sessionId: 'bot-child' })
  const botParentAvatar = renderRealAvatar(scope, botParentRow.props.icon)
  assert.equal(botParentAvatar.props['data-avatar-state'], 'delegating', 'partner parent return row shows delegating')
  assert.equal(botParentAvatar.props['data-avatar-compact'], '')
  assert.equal(botParentAvatar.props.style.width, 18)

  const ordParentRow = scope.SessionParentSection({ sessionId: 'ord-child' })
  const ordParentAvatar = renderRealAvatar(scope, ordParentRow.props.icon)
  assert.equal(ordParentAvatar.props['data-avatar-state'], 'delegating', 'ordinary parent return row shows delegating')

  // 4. Own running / awaiting keeps priority over delegating
  statuses = new Map([
    ['bot-main', { running: true }],
    ['bot-child', { running: true }],
    ['ord-parent', { running: false, pendingInteraction: { kind: 'approval' } }],
    ['ord-child', { running: true }],
  ])
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'running')
  assert.equal(renderRealAvatar(scope, scope.SessionParentSection({ sessionId: 'bot-child' }).props.icon).props['data-avatar-state'], 'running')
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'ord-parent', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'awaiting')
  assert.equal(renderRealAvatar(scope, scope.SessionParentSection({ sessionId: 'ord-child' }).props.icon).props['data-avatar-state'], 'awaiting')

  // 5. Partner main session done emits data-avatar-state="done" on profile card, header, and sidebar even when useSessionAvatarStatus returns 'idle'; non-partner child and ordinary sessions stay idle
  scope.useSessionAvatarStatus = () => 'idle'
  statuses = new Map([
    ['bot-main', { running: false, completionUnread: true }],
    ['bot-child', { running: false }],
    ['ord-parent', { running: false, completionUnread: false }],
    ['ord-child', { running: false }],
  ])
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'done', 'partner main profile card preserves done')
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: false }))[0].props['data-avatar-state'], 'done', 'partner main header preserves done')
  assert.equal(renderRealAvatar(scope, scope.SidebarAgentAvatar({ sessionId: 'bot-main' })).props['data-avatar-state'], 'done', 'partner main sidebar avatar preserves done')
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'ord-parent', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'idle', 'non-partner idle session stays idle')

  statuses = new Map([
    ['bot-main', { running: false, completionUnread: false }],
    ['bot-child', { running: false, completionUnread: true }],
  ])
  catalogById['bot-child'].running = false
  directoryState.hosts[0].sessions[1].running = false
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-main', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'idle', 'cleared partner main returns to idle even when child has completionUnread')
  assert.equal(avatarStatesOf(scope.AgentIdentity({ sessionId: 'bot-child', sessions: sessionsApi, panel: true }))[0].props['data-avatar-state'], 'idle', 'partner child with completionUnread does not render done on non-main identity')
  assert.equal(renderRealAvatar(scope, scope.SidebarAgentAvatar({ sessionId: 'bot-child' })).props['data-avatar-state'], 'idle', 'partner child sidebar avatar stays idle')
})

test('BotSettingsPage topbar BotAvatar tracks live bot delegation updates (not stale initial draft) and BotNameplate renders 72px lg delegating avatar', () => {
  let statuses = new Map([['bot-main', { running: false }]])
  const catalogById = { 'bot-main': { running: false } }
  const stateSlots = []
  let stateCursor = 0
  const effectRecords = []
  let effectCursor = 0

  const scope = {
    React: { Fragment: 'fragment', useRef: initial => { const idx = stateCursor++; return stateSlots[idx] ??= { current: initial } } },
    h,
    kodeT,
    transport: null,
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
    Button: 'Button',
    SelectField: 'SelectField',
    SettingsTag: 'SettingsTag',
    BotModelPicker: 'BotModelPicker',
    BotWorkspacePicker: 'BotWorkspacePicker',
    BotSkillsPanel: 'BotSkillsPanel',
    BotTonePicker: 'BotTonePicker',
    BotAppearanceInline: 'BotAppearanceInline',
    BotBannerCard: 'BotBannerCard',
    BotConnectorsPanel: 'BotConnectorsPanel',
    BotsKanbanBoard: 'BotsKanbanBoard',
    BotWatches: 'BotWatches',
    BotSkillChips: 'BotSkillChips',
    BotConnectorChips: 'BotConnectorChips',
    Failure: 'Failure',
    BOT_CEILINGS: [],
    pendingBadges: {},
    sessionTreeStore: { links: [], listeners: new Set() },
    avatarContext: {
      get: name => name === 'uiSession'
        ? { sessionStatus: { subscribe: () => () => {}, getSnapshot: () => statuses } }
        : undefined,
      sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: catalogById }) } },
    },
    useState(initial) {
      const idx = stateCursor++
      if (!(idx in stateSlots)) stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      return [stateSlots[idx], next => { stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next }]
    },
    useRef(initial) {
      const idx = stateCursor++
      return stateSlots[idx] ??= { current: initial }
    },
    useEffect(fn, deps) {
      const idx = effectCursor++
      const prev = effectRecords[idx]
      const changed = !prev || !deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        effectRecords[idx] = { deps, cleanup: fn() }
      }
    },
    useSyncExternalStore: (_sub, get) => get(),
    useWatches: () => ({ data: { tasks: [] } }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    useBackgroundPreference: () => ['still', () => {}],
    botBannerStyle: () => null,
    botBannerVars: () => undefined,
    toneMeta: () => ({ label: '同事' }),
    botsCall: async () => ({}),
    storedBotFields: bot => bot,
    normalizeBotSettingsTab: tab => tab,
    ceilingLabel: () => '常规',
  }
  vm.runInNewContext([
    between('  const emptyAvatarStatuses', '  async function stageAvatarPrompt'),
    between('  /** Unread bot notifications', '  function BotsSidebarSection('),
    between('  function botProfile(', '  function useCurrentSessionId('),
    between('  function sortedBotWorkspaces', '  function storedBotFields'),
    between('  const BOT_OUTBOUND', '  // Where bots without'),
    between('  function BotNameplate(', '  function BotProfilePopover('),
  ].join('\n'), scope)

  const renderSettings = bot => {
    stateCursor = 0
    effectCursor = 0
    const tree = scope.BotSettingsPage({
      bot,
      data: { agents: [], workspaces: [], tone_presets: [] },
      initialTab: 'identity',
    })
    return findAll(renderRealAvatar(scope, tree), n => n?.props?.className === 'kode-agent-avatar')
  }

  // Initial open: bot is idle with only main session (draft captures this initial snapshot).
  const initialBot = { id: 'b1', name: '小奏', backend_key: 'claude', avatar: 'gallery/kanade', main_session_id: 'bot-main', sessions: [{ id: 'bot-main' }] }
  const idleAvatars = renderSettings(initialBot)
  assert.equal(idleAvatars[0].props['data-avatar-state'], 'idle', 'initially idle while no child runs')

  // Later, while the settings page remains open (same bot.id, draft NOT reset), bot delegates to a new child session.
  statuses = new Map([['bot-main', { running: false }], ['bot-new-child', { running: true }]])
  const liveDelegatingBot = {
    ...initialBot,
    sessions: [{ id: 'bot-main' }, { id: 'bot-new-child', kind: 'subtask' }],
  }
  const delegatingAvatars = renderSettings(liveDelegatingBot)
  assert.equal(delegatingAvatars[0].props['data-avatar-state'], 'delegating', 'BotSettingsPage topbar reflects live bot delegation without reopening')

  // BotNameplate (72px hover/profile card) renders size=72 with data-avatar-size="lg", 16px dot, and delegating state.
  stateCursor = 0
  effectCursor = 0
  const nameplate = scope.BotNameplate({ bot: liveDelegatingBot, library: { avatars: [] }, agentName: 'Claude Code', live: true })
  const largeAvatar = findAll(renderRealAvatar(scope, nameplate), n => n?.props?.className === 'kode-agent-avatar')[0]
  assert.equal(largeAvatar.props.style.width, 72)
  assert.equal(largeAvatar.props.style['--kode-avatar-dot'], '16px')
  assert.equal(largeAvatar.props['data-avatar-size'], 'lg')
  assert.equal(largeAvatar.props['data-avatar-state'], 'delegating')
})

test('headless Chrome CSSOM: 32px, 72px nameplate, and 18px compact avatars verify Plan A lifecycle motion (orbit for working, stationary beacon/twinkle for awaiting/done), positive outer ring gaps, and rim-hugging 72px dot', async () => {
  const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })

  const chromeCandidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
  ].filter(Boolean)
  const chromePath = chromeCandidates.find(path => existsSync(path))
  assert.ok(chromePath, 'headless Chrome binary should be available to verify real computed CSSOM')

  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-profile-purple-anim-'))
  const chrome = spawn(chromePath, [
    '--headless=new',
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1080, height: 480, deviceScaleFactor: 2, mobile: false })
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --dsw-alias-bg-base: #1e1f22;
    --dsw-alias-bg-surface-l1: #24262b;
    --dsw-alias-bg-module-platform: #2b2d31;
    --dsw-alias-border-l2: rgba(255,255,255,.12);
    --dsw-alias-label-primary: #f2f3f5;
  }
  body { margin: 0; padding: 40px; background: #1e1f22; }
  .stage { display: flex; gap: 40px; align-items: center; flex-wrap: wrap; }
  .nameplate-box { position: relative; width: 120px; height: 120px; }
</style>
<style>${css}</style>
</head>
<body>
  <div class="stage">
    <span id="av-32-del" class="kode-agent-avatar" data-avatar-state="delegating" data-avatar-artwork="gallery" style="width:32px;height:32px;--kode-avatar-dot:9px">
      <span class="kode-agent-avatar-art"></span>
      <span class="kode-agent-avatar-face"></span>
      <span class="kode-agent-avatar-dot"></span>
    </span>
    <span id="av-32-run" class="kode-agent-avatar" data-avatar-state="running" data-avatar-artwork="gallery" style="width:32px;height:32px;--kode-avatar-dot:9px">
      <span class="kode-agent-avatar-art"></span>
      <span class="kode-agent-avatar-face"></span>
      <span class="kode-agent-avatar-dot"></span>
    </span>
    <span id="av-32-await" class="kode-agent-avatar" data-avatar-state="awaiting" data-avatar-artwork="gallery" style="width:32px;height:32px;--kode-avatar-dot:9px">
      <span class="kode-agent-avatar-art"></span>
      <span class="kode-agent-avatar-face"></span>
      <span class="kode-agent-avatar-dot"></span>
    </span>
    <span id="av-32-done" class="kode-agent-avatar" data-avatar-state="done" data-avatar-artwork="gallery" style="width:32px;height:32px;--kode-avatar-dot:9px">
      <span class="kode-agent-avatar-art"></span>
      <span class="kode-agent-avatar-face"></span>
      <span class="kode-agent-avatar-dot"></span>
    </span>
    <div class="nameplate-box">
      <div class="kode-bot-nameplate-avatar">
        <span id="av-72-del" class="kode-agent-avatar" data-avatar-state="delegating" data-avatar-size="lg" data-avatar-artwork="gallery" style="width:72px;height:72px;--kode-avatar-dot:16px">
          <span class="kode-agent-avatar-art"></span>
          <span class="kode-agent-avatar-face"></span>
          <span class="kode-agent-avatar-dot"></span>
        </span>
      </div>
    </div>
    <div class="nameplate-box">
      <div class="kode-bot-nameplate-avatar">
        <span id="av-72-nameplate-only" class="kode-agent-avatar" data-avatar-state="delegating" data-avatar-artwork="gallery" style="width:72px;height:72px">
          <span class="kode-agent-avatar-art"></span>
          <span class="kode-agent-avatar-face"></span>
          <span class="kode-agent-avatar-dot"></span>
        </span>
      </div>
    </div>
    <div class="nameplate-box">
      <div class="kode-bot-nameplate-avatar">
        <span id="av-72-await" class="kode-agent-avatar" data-avatar-state="awaiting" data-avatar-size="lg" data-avatar-artwork="gallery" style="width:72px;height:72px;--kode-avatar-dot:16px">
          <span class="kode-agent-avatar-art"></span>
          <span class="kode-agent-avatar-face"></span>
          <span class="kode-agent-avatar-dot"></span>
        </span>
      </div>
    </div>
    <div class="nameplate-box">
      <div class="kode-bot-nameplate-avatar">
        <span id="av-72-done" class="kode-agent-avatar" data-avatar-state="done" data-avatar-size="lg" data-avatar-artwork="gallery" style="width:72px;height:72px;--kode-avatar-dot:16px">
          <span class="kode-agent-avatar-art"></span>
          <span class="kode-agent-avatar-face"></span>
          <span class="kode-agent-avatar-dot"></span>
        </span>
      </div>
    </div>
    <span id="av-18-del" class="kode-agent-avatar" data-avatar-state="delegating" data-avatar-compact="" data-avatar-artwork="gallery" style="width:18px;height:18px">
      <span class="kode-agent-avatar-art"></span>
      <span class="kode-agent-avatar-face"></span>
      <span class="kode-agent-avatar-dot"></span>
    </span>
    <div class="kode-motion-paused">
      <span id="av-32-paused" class="kode-agent-avatar" data-avatar-state="delegating" data-avatar-artwork="gallery" style="width:32px;height:32px;--kode-avatar-dot:9px">
        <span class="kode-agent-avatar-art"></span>
        <span class="kode-agent-avatar-face"></span>
        <span class="kode-agent-avatar-dot"></span>
      </span>
    </div>
  </div>
  <script>
    const px = v => parseFloat(v) || 0
    window.__measureAll = () => {
      function measure(id) {
        const root = document.getElementById(id)
        const art = root.querySelector('.kode-agent-avatar-art')
        const face = root.querySelector('.kode-agent-avatar-face')
        const dot = root.querySelector('.kode-agent-avatar-dot')
        const artRect = art.getBoundingClientRect()
        const faceRect = face.getBoundingClientRect()
        const dotRect = dot.getBoundingClientRect()
        const faceStyle = getComputedStyle(face)
        const beforeStyle = getComputedStyle(face, '::before')
        const dotStyle = getComputedStyle(dot)
        const artStyle = getComputedStyle(art)
        const borderW = px(faceStyle.borderTopWidth)
        const ringPad = px(beforeStyle.paddingTop)
        const beforeW = px(beforeStyle.width)
        const artRadius = artRect.width / 2
        const faceOuterRadius = faceRect.width / 2
        const beforeOuterRadius = faceOuterRadius - borderW
        const beforeInnerRadius = beforeOuterRadius - ringPad
        const borderInnerRadius = faceOuterRadius - borderW
        const artCx = artRect.left + artRect.width / 2
        const artCy = artRect.top + artRect.height / 2
        const dotCx = dotRect.left + dotRect.width / 2
        const dotCy = dotRect.top + dotRect.height / 2
        const dotCenterDist = Math.hypot(dotCx - artCx, dotCy - artCy)
        return {
          artWidth: artRect.width,
          faceWidth: faceRect.width,
          borderW,
          borderStyle: faceStyle.borderTopStyle,
          ringPad,
          beforeW,
          beforeContent: beforeStyle.content,
          gapOutsideArtBefore: Number((beforeInnerRadius - artRadius).toFixed(3)),
          gapOutsideArtBorder: Number((borderInnerRadius - artRadius).toFixed(3)),
          faceMask: faceStyle.maskImage || faceStyle.webkitMaskImage || 'none',
          artMask: artStyle.maskImage || artStyle.webkitMaskImage || 'none',
          faceAnimName: faceStyle.animationName,
          faceAnimPlayState: faceStyle.animationPlayState,
          beforeAnimName: beforeStyle.animationName,
          beforeAnimPlayState: beforeStyle.animationPlayState,
          dotAnimName: dotStyle.animationName,
          dotAnimPlayState: dotStyle.animationPlayState,
          dotWidth: dotRect.width,
          dotRight: dotStyle.right,
          dotBottom: dotStyle.bottom,
          artRadius,
          dotCenterDist: Number(dotCenterDist.toFixed(3)),
          dotInnerEdgeDist: Number((dotCenterDist - dotRect.width / 2).toFixed(3)),
        }
      }
      return {
        del32: measure('av-32-del'),
        run32: measure('av-32-run'),
        await32: measure('av-32-await'),
        done32: measure('av-32-done'),
        del72: measure('av-72-del'),
        del72NameplateOnly: measure('av-72-nameplate-only'),
        await72: measure('av-72-await'),
        done72: measure('av-72-done'),
        del18: measure('av-18-del'),
        paused32: measure('av-32-paused'),
      }
    }
  </script>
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

    const measureAll = async () => {
      const res = await cdp('Runtime.evaluate', { expression: 'window.__measureAll()', returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    const result = await measureAll()

    // 32px delegating: border: 0, +1.0px outer gap matching running, notch mask, active orbit & dot animations
    assert.equal(result.del32.borderW, 0, '32px delegating face clears border so ::before is not inset inward')
    assert.equal(result.del32.ringPad, 1.5)
    assert.equal(result.del32.gapOutsideArtBefore, 1, '32px delegating has +1.0px positive gap outside art (no -0.5px inward collapse)')
    assert.ok(result.run32.gapOutsideArtBefore >= 1, '32px running also keeps >= 1.0px positive gap outside art')
    assert.equal(result.del32.faceWidth, result.run32.faceWidth, '32px delegating and running share the same outer ring box')
    assert.match(result.del32.faceMask, /radial-gradient/, '32px delegating face carries corner notch mask')
    assert.equal(result.del32.beforeAnimName, 'kode-aura-gpu-spin')
    assert.equal(result.del32.beforeAnimPlayState, 'running')
    assert.equal(result.run32.beforeAnimName, 'kode-aura-gpu-spin', '32px running shares v6 GPU point-symmetric conic spin')
    assert.equal(result.run32.beforeAnimPlayState, 'running')
    assert.equal(result.del32.dotAnimName, 'kode-avatar-dot-breathe')
    assert.equal(result.del32.dotAnimPlayState, 'running')

    // 32px & 72px Plan A awaiting: stationary dashed ring + 2.0s beacon double-beat, ZERO ::before orbit
    for (const [label, m, expectedBorderW, expectedGap] of [
      ['32px awaiting', result.await32, 1.5, 1],
      ['72px awaiting', result.await72, 2.5, 1.5],
    ]) {
      assert.equal(m.borderStyle, 'dashed', `${label} keeps dashed stroke cue`)
      // Blink snaps fractional CSS border-width down to whole device/CSS pixels (e.g. 1.5px -> 1px or 1.5px; 2.5px -> 2px or 2.5px)
      assert.ok(m.borderW >= Math.floor(expectedBorderW) && m.borderW <= expectedBorderW, `${label} stroke width matches ring scale (${m.borderW}px vs ${expectedBorderW}px)`)
      assert.ok(m.gapOutsideArtBorder >= expectedGap, `${label} preserves positive outer gap (${m.gapOutsideArtBorder}px >= ${expectedGap}px)`)
      assert.equal(m.faceAnimName, 'kode-beacon-double', `${label} pulses with Plan A double-beat beacon`)
      assert.equal(m.faceAnimPlayState, 'running')
      assert.equal(m.beforeContent, 'none', `${label} has no ::before orbital ring`)
      assert.equal(m.beforeAnimName, 'none', `${label} never orbits`)
      assert.equal(m.dotAnimName, 'kode-beacon-double-dot', `${label} hollow dot syncs with beacon`)
    }

    // 32px & 72px Plan A done: stationary full emerald specular rim + 3.6s serene twinkle, ZERO orbit
    for (const [label, m, expectedPad, expectedGap] of [
      ['32px done', result.done32, 1.5, 1],
      ['72px done', result.done72, 2.5, 1.5],
    ]) {
      assert.equal(m.borderW, 0, `${label} clears border for masked specular rim`)
      assert.equal(m.ringPad, expectedPad, `${label} specular rim thickness matches ring scale`)
      assert.equal(m.gapOutsideArtBefore, expectedGap, `${label} preserves positive outer gap`)
      assert.equal(m.beforeAnimName, 'kode-serene-twinkle', `${label} uses Plan A serene twinkle without orbit`)
      assert.doesNotMatch(m.beforeAnimName, /orbit/i, `${label} never orbits`)
      assert.equal(m.beforeAnimPlayState, 'running')
      assert.equal(m.dotAnimName, 'kode-serene-twinkle-dot', `${label} dot syncs with serene twinkle`)
    }

    // 72px nameplate delegating: border: 0, thicker 2.5px ring, +1.5px positive outer gap, rim-hugging 16px dot
    assert.equal(result.del72.borderW, 0, '72px delegating face clears border')
    assert.equal(result.del72.ringPad, 2.5, '72px delegating ring scales up to 2.5px stroke')
    assert.equal(result.del72.gapOutsideArtBefore, 1.5, '72px delegating has +1.5px positive outer gap')
    assert.match(result.del72.faceMask, /radial-gradient/, '72px delegating face carries aligned notch mask')
    assert.match(result.del72.artMask, /radial-gradient/, '72px delegating art carries aligned notch mask')
    assert.equal(result.del72.beforeAnimName, 'kode-aura-gpu-spin')
    assert.equal(result.del72.beforeAnimPlayState, 'running')
    assert.equal(result.del72.dotAnimName, 'kode-avatar-dot-breathe')
    assert.equal(result.del72.dotAnimPlayState, 'running')
    assert.equal(result.del72.dotWidth, 16, '72px dot scales to 16px')
    assert.ok(
      Math.abs(result.del72.dotCenterDist - result.del72.artRadius) <= 2,
      `72px dot center (${result.del72.dotCenterDist}px) hugs the 36px circle rim (previously detached at 47.4px)`,
    )
    assert.ok(
      result.del72.dotInnerEdgeDist < result.del72.artRadius,
      `72px dot inner edge (${result.del72.dotInnerEdgeDist}px) seats onto the avatar circle without floating outside`,
    )

    // 72px nameplate fallback (without data-avatar-size attribute) also gets identical 2.5px ring, +1.5px gap, and 16px rim-hugging dot
    assert.equal(result.del72NameplateOnly.borderW, 0)
    assert.equal(result.del72NameplateOnly.ringPad, 2.5)
    assert.equal(result.del72NameplateOnly.gapOutsideArtBefore, 1.5)
    assert.equal(result.del72NameplateOnly.dotWidth, 16)
    assert.ok(Math.abs(result.del72NameplateOnly.dotCenterDist - result.del72NameplateOnly.artRadius) <= 2)

    // 18px compact delegating: positive +0.75px gap and notch mask
    assert.equal(result.del18.borderW, 0)
    assert.equal(result.del18.gapOutsideArtBefore, 0.75)
    assert.match(result.del18.faceMask, /radial-gradient/)

    // Motion-paused guard pauses both ring spin and dot calm breathing
    assert.equal(result.paused32.beforeAnimPlayState, 'paused')
    assert.equal(result.paused32.dotAnimPlayState, 'paused')

    // Reduced-motion media query disables ring orbit, beacon pulse, twinkle, and dot animations
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reduced = await measureAll()
    assert.equal(reduced.del72.beforeAnimName, 'none', 'reduced-motion stops ring orbit spin')
    assert.equal(reduced.del72.dotAnimName, 'none', 'reduced-motion stops delegating dot breathing')
    assert.equal(reduced.del32.beforeAnimName, 'none')
    assert.equal(reduced.run32.beforeAnimName, 'none')
    assert.equal(reduced.del32.dotAnimName, 'none')
    assert.equal(reduced.await32.faceAnimName, 'none', 'reduced-motion stops awaiting beacon pulse')
    assert.equal(reduced.await32.dotAnimName, 'none', 'reduced-motion stops awaiting dot pulse')
    assert.equal(reduced.done32.beforeAnimName, 'none', 'reduced-motion stops done serene twinkle')
    assert.equal(reduced.done32.dotAnimName, 'none', 'reduced-motion stops done dot twinkle')
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  } finally {
    try { ws?.close() } catch {}
    try { chrome.kill('SIGKILL') } catch {}
    await rm(userDataDir, { recursive: true, force: true })
  }
})
