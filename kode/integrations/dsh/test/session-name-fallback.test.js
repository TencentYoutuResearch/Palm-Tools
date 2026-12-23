/** Session name fallback, event-driven refresh, failed send degradation, and DelegationCreateCard placeholder filtering. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { sessionTreeLinks } from '../src/messaging-api.js'

const source = await readAgentClientSource()
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(params, n) ? String(params[n]) : m)) : key

const between = (start, end) => {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `missing slice start: ${start}`)
  const to = source.indexOf(end, from)
  assert.ok(to > from, `missing slice end: ${end}`)
  return source.slice(from, to)
}

function collectNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  collectNodes(node.children, predicate, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return textOf(node.children)
  return ''
}

function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type({ ...(node.props ?? {}), children: node.children }))
  return { ...node, children: expand(node.children) }
}

function createNamesSandbox({
  directory = { nodeId: undefined, sessions: [], error: '' },
  localById = {},
  workspaceDirectory = { current: 'local', hosts: [] },
  transportHost = workspaceDirectory?.current ?? 'local',
  roster = { bots: [], agents: [] },
  treeLinks = [],
  refreshNames = () => {},
  namesLastFetchedAt = 0,
  namesPending = undefined,
  hidden = false,
  translate = kodeT,
  now,
} = {}) {
  const scope = {
    h, kodeT: translate, React: { Fragment: 'fragment' },
    ...(now ? { Date: { now } } : {}),
    document: { hidden },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    refreshNames,
    namesLastFetchedAt,
    namesPending,
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    workspaceDirectoryStore: { subscribe() {}, getSnapshot: () => workspaceDirectory },
    useWorkspaceDirectory: () => workspaceDirectory,
    useBotsData: () => roster,
    useSessionTreeLinks: () => treeLinks,
    useSessionStatuses: () => new Map(),
    useSessionCatalog: () => localById,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    botOfSession: (data, sid) => data?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    botProfile: bot => ({ type: 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Failure: 'Failure', SessionImages: 'SessionImages',
    MarkdownText: 'MarkdownText', markdownLabels: {}, PanelMarkdown: 'PanelMarkdown', RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    textContent: v => (typeof v === 'string' ? v : ''),
    transport: { current: transportHost },
    switchHost() {},
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function showPeerNavigationError(', '  function RelayToggle('),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: localById }) } }
  return { scope, sessionsApi }
}

test('useNames cold-start (directory.nodeId === undefined) resolves confirmed local nodes and fails closed on bare remote hostnames like mac-mini', async () => {
  const refreshCalls = []
  const realTreeLinks = sessionTreeLinks({
    links: {
      's-tree-clash': { parent: 's-root', kind: 'helper', title: '本地树子任务', created: 1 },
    },
  })
  const { scope, sessionsApi } = createNamesSandbox({
    directory: { nodeId: undefined, sessions: [], error: '暂时无法读取会话名称' },
    localById: {
      'mobile-abc12345': { title: '前端构建排查' },
      's-remote-clash': { title: '错误的本地同 ID 会话' },
      's-placeholder': { title: '未命名会话', projections: { values: { title: '真实投影标题' } } },
    },
    roster: {
      bots: [{
        id: 'bot-local',
        name: '本地小奏',
        main_session_id: 's-bot-clash',
        sessions: [{ id: 's-bot-clash', kind: 'main', title: '本地小奏' }],
      }],
      agents: [],
    },
    treeLinks: realTreeLinks,
    workspaceDirectory: {
      current: 'local',
      hosts: [
        { id: 'local', node_id: 'dsh-local-48974', sessions: [] },
        { id: 'ssh-dev-1', node_id: 'dev.remote.node', sessions: [{ id: 's-remote-clash', title: '远端开发机真实会话' }] },
      ],
    },
    refreshNames: opts => refreshCalls.push(opts),
  })
  const nameOf = scope.useNames(sessionsApi)

  // Confirmed local nodes (null / '' / 'local' / 'self' / workspaceDirectory local node_id) resolve local sources.
  assert.equal(nameOf(undefined, 'mobile-abc12345'), '前端构建排查')
  assert.equal(nameOf('', 'mobile-abc12345'), '前端构建排查')
  assert.equal(nameOf('local', 'mobile-abc12345'), '前端构建排查')
  assert.equal(nameOf('self', 'mobile-abc12345'), '前端构建排查')
  assert.equal(nameOf('dsh-local-48974', 'mobile-abc12345'), '前端构建排查', 'confirmed workspaceDirectory local node_id resolves local.byId')
  assert.equal(nameOf('dsh-local-48974', 's-placeholder'), '真实投影标题', 'placeholder title falls through to projection title')

  // Unconfirmed bare remote hostname `mac-mini` (not yet in workspaceDirectory.hosts) MUST NOT fail-open to local.byId / roster / tree!
  assert.equal(nameOf('mac-mini', 'mobile-abc12345'), '会话名称暂不可用', 'bare remote hostname mac-mini never leaks local.byId')
  assert.equal(nameOf('mac-mini', 's-bot-clash'), '会话名称暂不可用', 'bare remote hostname mac-mini never leaks local bot roster')
  assert.equal(nameOf('mac-mini', 's-tree-clash'), '会话名称暂不可用', 'bare remote hostname mac-mini never leaks local session-tree')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 1, 'unconfirmed bare remote hostname schedules refreshNames')

  // DelegationCreateCard reuses the exact same strict local check on cold start.
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
  const remoteCreateCard = expand(scope.DelegationCreateCard({
    block: { args: makeArgs({}), content: '{}' },
    phase: 'result',
    args: makeArgs({}),
    raw: '{}',
    result: { address: { node_id: 'mac-mini', session_id: 's-tree-clash' } },
    open: false,
    setOpen() {},
    nameOf,
    relays: [],
  }))
  const dgTitle = collectNodes(remoteCreateCard, n => n.props?.className === 'kode-dg-title')[0]
  assert.equal(textOf(dgTitle), '协作会话', 'DelegationCreateCard does not leak local session-tree title to bare remote mac-mini')
  assert.equal(collectNodes(remoteCreateCard, n => n.props?.className === 'kode-dg-open-btn').length, 0, 'bare remote mac-mini is not openable locally on cold start')

  assert.equal(nameOf('dev.remote.node', 's-remote-clash'), '远端开发机真实会话', 'explicit remote host in workspaceDirectory resolves remote title without local leak')
  assert.equal(nameOf('ssh:gpu-box', 's-remote-clash'), '会话名称暂不可用', 'explicit ssh:* node never leaks local.byId')
  assert.equal(nameOf('dsh-local-48974', 'kode:notice:watch-1'), 'Kode 通知')
})

test('viewing an SSH remote host separates isCurrentHost from isLocalHost and never leaks local roster, session-tree, or local.byId titles', () => {
  const realTreeLinks = sessionTreeLinks({
    links: {
      's-same-tree': { parent: 's-root', kind: 'helper', title: '本地会话树标题', created: 10 },
    },
  })
  const { scope, sessionsApi } = createNamesSandbox({
    transportHost: 'mac-mini',
    directory: {
      nodeId: 'mac-mini',
      sessions: [
        { address: { node_id: 'mac-mini', session_id: 's-remote-named' }, title: '远端构建任务' },
      ],
      error: '',
    },
    localById: {
      's-same-byid': { title: '本地 byId 同名会话' },
    },
    workspaceDirectory: {
      current: 'mac-mini',
      hosts: [
        { id: 'local', node_id: 'dsh-local-48974', sessions: [{ id: 's-local-ws', title: '本机工作区会话' }] },
        { id: 'mac-mini', node_id: 'mac-mini', sessions: [{ id: 's-remote-ws', title: '远端工作区会话' }] },
      ],
    },
    roster: {
      bots: [{
        id: 'bot-kanade',
        name: '本地小奏伙伴',
        avatar: 'gallery/kanade',
        main_session_id: 's-same-bot-main',
        sessions: [
          { id: 's-same-bot-main', kind: 'main', title: '本地小奏伙伴' },
          { id: 's-same-bot-child', kind: 'subtask', title: '本地伙伴子任务' },
        ],
      }],
      agents: [],
    },
    treeLinks: realTreeLinks,
  })
  const nameOf = scope.useNames(sessionsApi)

  // Remote sessions on current SSH host `mac-mini` resolve from remote directory / remote workspaceDirectory:
  assert.equal(nameOf('mac-mini', 's-remote-named'), '远端构建任务')
  assert.equal(nameOf(undefined, 's-remote-named'), '远端构建任务', 'unqualified session on SSH transport resolves current SSH host')
  assert.equal(nameOf('mac-mini', 's-remote-ws'), '远端工作区会话')

  // Colliding remote session IDs on SSH host NEVER hit local roster, local session-tree, or local.byId:
  assert.equal(nameOf('mac-mini', 's-same-bot-main'), '会话名称暂不可用', 'remote session on SSH host never hits local bot main_session_id')
  assert.equal(nameOf(undefined, 's-same-bot-main'), '会话名称暂不可用', 'unqualified session on SSH host never hits local bot main_session_id')
  assert.equal(nameOf('mac-mini', 's-same-bot-child'), '会话名称暂不可用', 'remote session on SSH host never hits local bot child session')
  assert.equal(nameOf('mac-mini', 's-same-tree'), '会话名称暂不可用', 'remote session on SSH host never hits local session-tree')
  assert.equal(nameOf('mac-mini', 's-same-byid'), '会话名称暂不可用', 'remote session on SSH host never hits local.byId')
  assert.equal(nameOf.avatar('mac-mini', 's-same-bot-main'), null, 'remote session on SSH host never wears local bot avatar')

  // Explicit `local` peer while viewing SSH host STILL resolves local roster / tree / local workspaceDirectory:
  assert.equal(nameOf('local', 's-same-bot-main'), '本地小奏伙伴')
  assert.equal(nameOf('local', 's-same-tree'), '本地会话树标题')
  assert.equal(nameOf('dsh-local-48974', 's-local-ws'), '本机工作区会话')

  // DelegationCreateCard on SSH host never matches remote targetSession against local treeLinks or local bot roster:
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
  const sshDelegationCard = expand(scope.DelegationCreateCard({
    block: { args: makeArgs({ role_id: 'reviewer' }), content: '{}' },
    phase: 'result',
    args: makeArgs({ role_id: 'reviewer' }),
    raw: '{}',
    result: { address: { node_id: 'mac-mini', session_id: 's-same-tree' }, role_id: 'reviewer' },
    open: false,
    setOpen() {},
    nameOf,
    relays: [],
  }))
  const dgTitle = collectNodes(sshDelegationCard, n => n.props?.className === 'kode-dg-title')[0]
  assert.equal(textOf(dgTitle), '协作会话', 'SSH host DelegationCreateCard never pulls local session-tree title')
})

test('useNames resolves titles across all 5 sources in priority order using real sessionTreeLinks() output and filters invalid placeholder titles', () => {
  const realTreeLinks = sessionTreeLinks(
    {
      links: {
        's-tree-child': { parent: 's-1', kind: 'helper', title: '会话树子标题', created: 100 },
        'uuid-42': { parent: 's-1', kind: 'subtask', title: '会话树别名标题', created: 101 },
        'kode:runtime:gui:77': { parent: 's-1', kind: 'helper', title: 'GUI 运行时子会话', created: 102 },
      },
    },
    {
      runtimeSessions: [
        { id: 42, runtime: 'dsh', runtime_session_id: 'mobile-alias-001', session_uuid: 'uuid-42' },
        { id: 77, runtime: 'gui', session_uuid: 'uuid-77' },
      ],
    },
  )
  for (const link of realTreeLinks) {
    assert.equal('alias' in link, false, 'real sessionTreeLinks() output has no fictional alias field')
    assert.equal('aliases' in link, false, 'real sessionTreeLinks() output has no fictional aliases field')
    assert.equal('child_id' in link, false, 'real sessionTreeLinks() output has no raw child_id field')
  }
  const { scope, sessionsApi } = createNamesSandbox({
    directory: {
      nodeId: 'dsh-local-48974',
      sessions: [
        { address: { node_id: 'dsh-local-48974', session_id: 's-1' }, title: '目录标题-1' },
        { address: { node_id: 'dsh-local-48974', session_id: 's-2' }, title: '目录标题-2' },
        { address: { node_id: 'dsh-local-48974', session_id: 's-ws' }, title: 'session-deadbeef-1234' },
        { address: { node_id: 'dsh-local-48974', session_id: 's-untitled' }, title: '' },
      ],
      error: '',
    },
    localById: {
      's-1': { title: '本地标题-1' },
      's-2': { title: 's-2' }, // equals sessionId -> filtered out -> falls back to directory.sessions
    },
    workspaceDirectory: {
      current: 'local',
      hosts: [{
        id: 'local',
        sessions: [
          { id: 's-ws', title: '工作区目录标题' },
          { id: 's-bot-main', title: '未命名会话' },
        ],
      }],
    },
    roster: {
      bots: [{
        id: 'bot-kanade',
        name: '小奏 · 架构师',
        main_session_id: 's-bot-main',
        sessions: [
          { id: 's-bot-main', kind: 'main', title: '' },
          { id: 's-bot-child', kind: 'subtask', title: '伙伴子任务标题' },
        ],
      }],
      agents: [],
    },
    treeLinks: realTreeLinks,
  })
  const nameOf = scope.useNames(sessionsApi)

  assert.equal(nameOf('dsh-local-48974', 's-1'), '本地标题-1', '1. local.byId wins over directory')
  assert.equal(nameOf('dsh-local-48974', 's-2'), '目录标题-2', '2. directory.sessions used when local.byId title equals sessionId')
  assert.equal(nameOf('dsh-local-48974', 's-ws'), '工作区目录标题', '3. workspaceDirectory used when directory title is session-* placeholder')
  assert.equal(nameOf('dsh-local-48974', 's-bot-main'), '小奏 · 架构师', '4a. roster main_session_id resolves to partner name')
  assert.equal(nameOf('dsh-local-48974', 's-bot-child'), '伙伴子任务标题', '4b. roster child session resolves to its title')
  assert.equal(nameOf('dsh-local-48974', 's-tree-child'), '会话树子标题', '5a. session-tree matches direct child')
  assert.equal(nameOf('dsh-local-48974', 'mobile-alias-001'), '会话树别名标题', '5b. session-tree matches normalized DSH child')
  assert.equal(nameOf('dsh-local-48974', '77'), 'GUI 运行时子会话', '5c. session-tree matches normalized kode:runtime:gui:<id> child')
  assert.equal(nameOf('dsh-local-48974', 's-untitled'), '未命名会话', 'known untitled session returns 未命名会话')
  assert.equal(nameOf('dsh-local-48974', 'kode:notice:task-board'), 'Kode 通知')
})

test('useNames schedules a debounced microtask refresh on valid ID miss without synchronous re-entry or storms', async () => {
  const refreshCalls = []
  let fakeNow = 10_000
  const { scope, sessionsApi } = createNamesSandbox({
    directory: { nodeId: 'dsh-local-48974', sessions: [], error: '' },
    refreshNames: opts => { refreshCalls.push({ at: fakeNow, opts }) },
    now: () => fakeNow,
  })
  const nameOf = scope.useNames(sessionsApi)

  // Invalid / non-session / prototype IDs do not trigger refresh.
  assert.equal(nameOf('dsh-local-48974', ''), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'a'), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'bad id with spaces'), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'toString'), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'kode:notice:alert'), 'Kode 通知')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 0, 'invalid and notice IDs never schedule refreshNames')

  // Multiple valid misses in one render coalesce into a single async microtask refresh.
  assert.equal(nameOf('dsh-local-48974', 'mobile-92f6f173e1bd'), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'session-1111-2222-3333'), '会话名称暂不可用')
  assert.equal(nameOf('dsh-local-48974', 'mobile-aaaaaaaaaaaa'), '会话名称暂不可用')
  assert.equal(refreshCalls.length, 0, 'refresh is never invoked synchronously during render')

  await Promise.resolve()
  assert.equal(refreshCalls.length, 1, 'multiple misses coalesce into exactly one refreshNames call')
  assert.equal(refreshCalls[0].opts.minIntervalMs, 2000)

  // Repeated misses within 2000ms threshold do not storm.
  fakeNow += 1500
  nameOf('dsh-local-48974', 'mobile-bbbbbbbbbbbb')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 1, 'misses inside 2000ms cooldown do not trigger another refresh')

  // After 2000ms threshold, re-rendering an ALREADY checked missing ID does not storm; a new unseen ID triggers one refresh.
  fakeNow += 600
  nameOf('dsh-local-48974', 'mobile-92f6f173e1bd')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 1, 'already-checked missing ID on unchanged directory snapshot does not repeat refresh')

  nameOf('dsh-local-48974', 'mobile-cccccccccccc')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 2, 'new unseen miss after 2000ms cooldown triggers refreshNames again')
})

test('namesStore refreshes on events while deduplicating identical revisions and throttling bursts across directory_changed, online, kode-system-resume, and relayRevision', async () => {
  let plugin
  let fakeNow = 10_000
  const FakeDate = Object.assign(function (...args) { return new Date(...args) }, {
    now: () => fakeNow,
    parse: Date.parse,
    UTC: Date.UTC,
  })
  FakeDate.prototype = Date.prototype
  const registry = [], disposers = [], sessionListeners = new Set(), directoryListeners = new Set()
  const windowListeners = new Map()
  let sessionFetches = 0
  let catalogById = { 's-root': { title: '主会话' } }
  let directoryPayload = {
    nodeId: 'dsh-local-48974',
    sessions: [{ address: { node_id: 'dsh-local-48974', session_id: 's-root' }, title: '主会话' }],
  }
  const listeners = new Map()
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: value => [typeof value === 'function' ? value() : value, () => {}],
    useEffect(fn) { fn() },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (subscribe, get) => { subscribe(() => {}); return get() },
  }
  const primitives = new Proxy({}, { get: (_o, key) => key })
  const document = { hidden: false, createElement: () => ({ remove() {} }), head: { append() {} }, addEventListener() {}, removeEventListener() {} }
  vm.runInNewContext(source, {
    Date: FakeDate,
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    window: {
      addEventListener(type, fn) {
        const set = windowListeners.get(type) ?? new Set()
        windowListeners.set(type, set)
        set.add(fn)
      },
      removeEventListener(type, fn) {
        windowListeners.get(type)?.delete(fn)
      },
      __ModuleLoader__: { load: definition => { plugin = definition.factory(name => name === 'react' ? react : primitives) } },
    },
    document,
    fetch: async url => {
      const str = String(url)
      if (str.includes('/api/kode/sessions')) {
        sessionFetches += 1
        return { ok: true, json: async () => directoryPayload }
      }
      if (str.includes('/api/kode/session-tree')) {
        return { ok: true, json: async () => ({ links: [] }) }
      }
      return { ok: true, json: async () => ({ current: 'local', hosts: [] }) }
    },
  })
  const entries = name => registry.filter(row => row.options.name === name)
  const ctx = {
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    kodeNotifications: {
      onDirectoryChanged: fn => { directoryListeners.add(fn); return () => directoryListeners.delete(fn) },
    },
    sessions: {
      list: {
        subscribe: fn => { sessionListeners.add(fn); return () => sessionListeners.delete(fn) },
        getSnapshot: () => ({ byId: catalogById }),
      },
    },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    slots: {
      entries,
      subscribe: (name, fn) => { const set = listeners.get(name) ?? new Set(); listeners.set(name, set); set.add(fn); return () => set.delete(fn) },
      inject: (_name, cb) => { const res = cb(); if (res?.next) for (const _ of res) {}; if (typeof res === 'function') disposers.push(res) },
      register: (options, component) => { registry.push({ options, component }); return () => {} },
    },
    inject: (_names, cb) => cb(ctx),
    effect: cb => { const res = cb(); if (typeof res === 'function') disposers.push(res) },
  }
  plugin.apply(ctx)

  // Mount a consumer of useNames (MessagingTool) so nameListeners.size > 0.
  const sendView = registry.find(row => row.options.name === 'tool.call.toolview' && row.options.key === 'kode_sessions_send').component
  const renderSend = targetSession => expand(sendView({
    toolName: 'kode_sessions_send',
    phase: 'result',
    sessions: ctx.sessions,
    sessionId: 's-root',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    block: {
      args: { text: key => ({ node_id: 'dsh-local-48974', session_id: targetSession, title: '派发', content: 'hi' })[key] },
      content: [{ type: 'text', text: JSON.stringify({ message: { id: 'm1', status: 'accepted' } }) }],
    },
  }))

  renderSend('mobile-new-child')
  await new Promise(r => setImmediate(r))
  const afterMount = sessionFetches
  assert.equal(afterMount, 1, 'initial mount fetches /api/kode/sessions once')

  // 1) After 800ms throttle window, simultaneous burst of directory_changed + duplicate revision + online + kode-system-resume coalesces into 1 GET.
  fakeNow += 1000
  directoryPayload = {
    nodeId: 'dsh-local-48974',
    sessions: [
      ...directoryPayload.sessions,
      { address: { node_id: 'dsh-local-48974', session_id: 'mobile-new-child' }, title: '新派发子会话' },
    ],
  }
  for (const fn of directoryListeners) fn('local', { revision: 42 })
  for (const fn of directoryListeners) fn('local', { revision: 42 })
  for (const fn of windowListeners.get('online') ?? []) fn()
  for (const fn of windowListeners.get('kode-system-resume') ?? []) fn()
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, afterMount + 1, 'simultaneous directory_changed + online + kode-system-resume burst produces exactly 1 GET')
  assert.match(textOf(renderSend('mobile-new-child')), /新派发子会话/)
  await new Promise(r => setImmediate(r))

  // Sub-800ms follow-up events are throttled by minIntervalMs: 800.
  fakeNow += 200
  for (const fn of directoryListeners) fn('local', { revision: 43 })
  for (const fn of windowListeners.get('online') ?? []) fn()
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, afterMount + 1, 'events inside 800ms minIntervalMs window are throttled')

  // Duplicate directory_changed revision (<= 43) even after 1000ms does NOT trigger another GET.
  fakeNow += 1000
  for (const fn of directoryListeners) fn('local', { revision: 42 })
  for (const fn of directoryListeners) fn('local', { revision: 43 })
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, afterMount + 1, 'duplicate directory_changed revision is ignored')

  // Remote host directory_changed does not trigger local namesStore refresh.
  fakeNow += 1000
  const beforeOtherHost = sessionFetches
  for (const fn of directoryListeners) fn('ssh-other', { revision: 44 })
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, beforeOtherHost, 'other host directory_changed is ignored')

  // 2) Status-only update on existing session does NOT trigger refreshNames; adding a new session ID DOES.
  catalogById = { ...catalogById, 's-root': { title: '主会话', running: true } }
  for (const fn of sessionListeners) fn()
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, beforeOtherHost, 'existing session tick does not trigger refreshNames')

  catalogById = { ...catalogById, 'mobile-second-child': { title: '第二个子会话' } }
  for (const fn of sessionListeners) fn()
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, beforeOtherHost + 1, 'new session added to catalog triggers refreshNames')

  // 3) Relay arrival in LocalSubagentsPill passes minIntervalMs (throttled inside 800ms, refreshes after 800ms).
  const pillEntry = registry.find(row => row.options.id === 'kode-subagents-pill').component
  const beforeThrottledRelay = sessionFetches
  fakeNow += 200
  expand(pillEntry({
    sessionId: 's-root',
    sessions: ctx.sessions,
    useProjection: (name, select) => {
      if (name === 'kodeSessionPanel') return select({ relays: [{ id: 'relay-throttled' }] })
      return undefined
    },
  }))
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, beforeThrottledRelay, 'subagents-pill relayRevision passes minIntervalMs and throttles inside 800ms')

  fakeNow += 1000
  const beforeRelay = sessionFetches
  expand(pillEntry({
    sessionId: 's-root',
    sessions: ctx.sessions,
    useProjection: (name, select) => {
      if (name === 'kodeSessionPanel') return select({ relays: [{ id: 'relay-new-1' }] })
      return undefined
    },
  }))
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, beforeRelay + 1, 'new relay after 800ms refreshes namesStore once')

  // Cleanup removes listeners cleanly.
  for (const dispose of disposers) dispose()
  assert.equal(directoryListeners.size, 0)
})

test('failed kode_sessions_send renders 无效目标会话 (not 会话名称暂不可用) when target cannot be resolved or node_id is missing', async () => {
  const refreshCalls = []
  const { scope, sessionsApi } = createNamesSandbox({
    directory: {
      nodeId: 'dsh-local-48974',
      sessions: [{ address: { node_id: 'dsh-local-48974', session_id: 's-valid' }, title: '后端联调会话' }],
      error: '',
    },
    localById: { 's-valid': { title: '后端联调会话' } },
    refreshNames: opts => refreshCalls.push(opts),
  })
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })

  // 1) Truncated / unknown session_id with isError: true -> 无效目标会话, non-clickable, no miss-refresh.
  const unknownTarget = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    phase: 'result',
    sessions: sessionsApi,
    sessionId: 's-self',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    block: {
      isError: true,
      args: makeArgs({ node_id: 'dsh-local-48974', session_id: 'mobile-truncated-999999999999', title: '通知进度', content: 'ping' }),
      content: '400: unknown target session',
    },
  }))
  await Promise.resolve()
  assert.match(textOf(unknownTarget), /无效目标会话/)
  assert.doesNotMatch(textOf(unknownTarget), /会话名称暂不可用/)
  assert.equal(collectNodes(unknownTarget, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'invalid target is not a clickable jump link')
  const invalidStrong = collectNodes(unknownTarget, n => n.type === 'strong')[0]
  assert.match(invalidStrong.props.title, /无效目标会话（mobile-truncated-999/)
  assert.equal(refreshCalls.length, 0, 'failed send with invalid target does not trigger miss-refresh')

  // 2) Missing node_id with isError: true -> 无效目标会话 even if session_id exists locally.
  const missingNode = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    phase: 'result',
    sessions: sessionsApi,
    sessionId: 's-self',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    block: {
      isError: true,
      args: makeArgs({ session_id: 's-valid', title: '漏传 node_id', content: 'ping' }),
      content: '400: missing field node_id',
    },
  }))
  assert.match(textOf(missingNode), /无效目标会话/)
  assert.doesNotMatch(textOf(missingNode), /会话名称暂不可用|后端联调会话/)

  // 3) Valid target session with transient failure keeps the real peer name + fail badge.
  const validFailed = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    phase: 'result',
    sessions: sessionsApi,
    sessionId: 's-self',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    block: {
      isError: true,
      args: makeArgs({ node_id: 'dsh-local-48974', session_id: 's-valid', title: '重试派发', content: 'ping' }),
      content: '503: target busy',
    },
  }))
  assert.match(textOf(validFailed), /后端联调会话/)
  assert.doesNotMatch(textOf(validFailed), /无效目标会话/)

  // 4) directory.error (502) + valid remote target timing out / failing transiently MUST NOT report 无效目标会话 or render a jump button.
  const { scope: errScope, sessionsApi: errApi } = createNamesSandbox({
    directory: {
      nodeId: undefined,
      sessions: [],
      error: '暂时无法读取会话名称', // 502 from /api/kode/sessions
    },
  })
  for (const transientError of [
    '504: Gateway Timeout waiting for remote node',
    '502 Bad Gateway',
    'Request timed out after 15000ms',
    'fetch failed: ETIMEDOUT',
  ]) {
    const remoteTransient = expand(errScope.MessagingTool({
      toolName: 'kode_sessions_send',
      phase: 'result',
      sessions: errApi,
      sessionId: 's-self',
      useDisclosure: () => ({ expanded: false, setExpanded() {} }),
      block: {
        isError: true,
        args: makeArgs({ node_id: 'mac-mini', session_id: 'session-remote-worker-1', title: '远端同步', content: 'ping' }),
        content: transientError,
      },
    }))
    assert.doesNotMatch(textOf(remoteTransient), /无效目标会话/, `transient error "${transientError}" must not claim invalid target`)
    assert.match(textOf(remoteTransient), /会话名称暂不可用/)
    assert.equal(collectNodes(remoteTransient, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'unresolved failed send renders no jump link')
    assert.equal(collectNodes(remoteTransient, n => n.props?.['data-badge'] === 'fail').length, 1, 'renders failure badge')
  }
})

test('DelegationCreateCard ignores placeholder peer titles (zh and i18n) and prefers real sessionTreeLinks() title before 协作会话 fallback', () => {
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })

  // 1) Empty result.title & args.title + unresolved target -> 协作会话 (not 会话名称暂不可用)
  const { scope: s1, sessionsApi: api1 } = createNamesSandbox({
    directory: { nodeId: 'dsh-local-48974', sessions: [], error: '' },
  })
  const fallbackCard = expand(s1.MessagingTool({
    toolName: 'kode_sessions_create',
    phase: 'result',
    sessions: api1,
    sessionId: 's-self',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    block: {
      args: makeArgs({ task: '执行排查' }),
      content: JSON.stringify({ address: { node_id: 'dsh-local-48974', session_id: 'mobile-no-title' }, status: 'assigned' }),
    },
  }))
  const titleEl1 = collectNodes(fallbackCard, n => n.props?.className === 'kode-dg-title')[0]
  assert.equal(textOf(titleEl1), '协作会话')
  assert.doesNotMatch(textOf(fallbackCard), /会话名称暂不可用|未命名会话/)

  // 2) Known untitled target (peerTitle === '未命名会话') + localized English placeholder -> still falls back to translated 协作会话
  const enDict = {
    '会话名称暂不可用': 'Session name temporarily unavailable',
    '未命名会话': 'Untitled session',
    '协作会话': 'Delegated session',
  }
  const enT = (key, params) => {
    const base = enDict[key] ?? key
    return params ? base.replace(/\{(\w+)\}/g, (m, n) => (Object.hasOwn(params, n) ? String(params[n]) : m)) : base
  }
  const { scope: s2, sessionsApi: api2 } = createNamesSandbox({
    directory: {
      nodeId: 'dsh-local-48974',
      sessions: [{ address: { node_id: 'dsh-local-48974', session_id: 's-untitled' }, title: '' }],
      error: '',
    },
    translate: enT,
  })
  const enCard = expand(s2.DelegationCreateCard({
    block: { args: makeArgs({}), content: '{}' },
    phase: 'result',
    args: makeArgs({}),
    raw: '{}',
    result: { address: { node_id: 'dsh-local-48974', session_id: 's-untitled' } },
    open: false,
    setOpen() {},
    nameOf: () => 'Untitled session',
    relays: [],
  }))
  const titleEl2 = collectNodes(enCard, n => n.props?.className === 'kode-dg-title')[0]
  assert.equal(textOf(titleEl2), 'Delegated session')

  // 3) Empty result.title & args.title + real sessionTreeLinks() output -> prefers session-tree title over 协作会话
  const realTreeLinks = sessionTreeLinks(
    {
      links: {
        'uuid-88': { parent: 's-self', kind: 'helper', title: '修复名称兜底任务', created: 200 },
      },
    },
    {
      runtimeSessions: [
        { id: 88, runtime: 'dsh', runtime_session_id: 'mobile-tree-alias', session_uuid: 'uuid-88' },
      ],
    },
  )
  const { scope: s3 } = createNamesSandbox({
    directory: { nodeId: 'dsh-local-48974', sessions: [], error: '' },
    treeLinks: realTreeLinks,
  })
  const treeCard = expand(s3.DelegationCreateCard({
    block: { args: makeArgs({}), content: '{}' },
    phase: 'result',
    args: makeArgs({}),
    raw: '{}',
    result: { address: { node_id: 'dsh-local-48974', session_id: 'mobile-tree-alias' } },
    open: false,
    setOpen() {},
    nameOf: () => '会话名称暂不可用',
    relays: [],
  }))
  const titleEl3 = collectNodes(treeCard, n => n.props?.className === 'kode-dg-title')[0]
  assert.equal(textOf(titleEl3), '修复名称兜底任务')
})
