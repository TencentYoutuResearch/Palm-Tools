/** Session name fallback, event-driven refresh, failed send degradation, and DelegationCreateCard placeholder filtering. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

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
    transport: { current: 'local' },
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

test('useNames falls back to local.byId when directory.nodeId is undefined, while guarding explicit remote SSH nodes', () => {
  const { scope, sessionsApi } = createNamesSandbox({
    directory: { nodeId: undefined, sessions: [], error: '暂时无法读取会话名称' },
    localById: {
      'mobile-abc12345': { title: '前端构建排查' },
      's-remote-clash': { title: '错误的本地同 ID 会话' },
      's-placeholder': { title: '未命名会话', projections: { values: { title: '真实投影标题' } } },
    },
    workspaceDirectory: {
      current: 'local',
      hosts: [
        { id: 'local', sessions: [] },
        { id: 'ssh-dev-1', node_id: 'dev.remote.node', sessions: [{ id: 's-remote-clash', title: '远端开发机真实会话' }] },
      ],
    },
  })
  const nameOf = scope.useNames(sessionsApi)

  assert.equal(nameOf('dsh-local-48974', 'mobile-abc12345'), '前端构建排查', 'cold start with undefined nodeId resolves local.byId')
  assert.equal(nameOf(undefined, 'mobile-abc12345'), '前端构建排查')
  assert.equal(nameOf('dsh-local-48974', 's-placeholder'), '真实投影标题', 'placeholder title falls through to projection title')
  assert.equal(nameOf('dev.remote.node', 's-remote-clash'), '远端开发机真实会话', 'explicit remote host in workspaceDirectory never leaks local.byId')
  assert.equal(nameOf('ssh:gpu-box', 's-remote-clash'), '会话名称暂不可用', 'explicit ssh:* node never leaks local.byId')
  assert.equal(nameOf('dsh-local-48974', 'kode:notice:watch-1'), 'Kode 通知')
})

test('useNames resolves titles across all 5 sources in priority order and filters invalid placeholder titles', () => {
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
    treeLinks: [
      { parent: 's-1', child: 's-tree-child', title: '会话树子标题' },
      { parent: 's-1', child: 's-tree-real', alias: 'mobile-alias-001', title: '会话树别名标题' },
    ],
  })
  const nameOf = scope.useNames(sessionsApi)

  assert.equal(nameOf('dsh-local-48974', 's-1'), '本地标题-1', '1. local.byId wins over directory')
  assert.equal(nameOf('dsh-local-48974', 's-2'), '目录标题-2', '2. directory.sessions used when local.byId title equals sessionId')
  assert.equal(nameOf('dsh-local-48974', 's-ws'), '工作区目录标题', '3. workspaceDirectory used when directory title is session-* placeholder')
  assert.equal(nameOf('dsh-local-48974', 's-bot-main'), '小奏 · 架构师', '4a. roster main_session_id resolves to partner name')
  assert.equal(nameOf('dsh-local-48974', 's-bot-child'), '伙伴子任务标题', '4b. roster child session resolves to its title')
  assert.equal(nameOf('dsh-local-48974', 's-tree-child'), '会话树子标题', '5a. session-tree matches child')
  assert.equal(nameOf('dsh-local-48974', 'mobile-alias-001'), '会话树别名标题', '5b. session-tree matches alias')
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

  // After 2000ms threshold, a new miss triggers one refresh.
  fakeNow += 600
  nameOf('dsh-local-48974', 'mobile-cccccccccccc')
  await Promise.resolve()
  assert.equal(refreshCalls.length, 2, 'miss after 2000ms cooldown triggers refreshNames again')
})

test('namesStore refreshes immediately on directory_changed, new session in catalog, and session-tree updates', async () => {
  let plugin
  const registry = [], disposers = [], sessionListeners = new Set(), directoryListeners = new Set()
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
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    window: {
      addEventListener() {},
      removeEventListener() {},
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
  assert.ok(afterMount >= 1, 'initial mount fetches /api/kode/sessions')

  // 1) directory_changed event for local host refreshes namesStore immediately (no 120s wait).
  directoryPayload = {
    nodeId: 'dsh-local-48974',
    sessions: [
      ...directoryPayload.sessions,
      { address: { node_id: 'dsh-local-48974', session_id: 'mobile-new-child' }, title: '新派发子会话' },
    ],
  }
  for (const fn of directoryListeners) fn('local', { revision: 42 })
  await new Promise(r => setImmediate(r))
  assert.equal(sessionFetches, afterMount + 1, 'directory_changed triggers immediate refreshNames')
  assert.match(textOf(renderSend('mobile-new-child')), /新派发子会话/)
  await new Promise(r => setImmediate(r))

  // Remote host directory_changed does not trigger local namesStore refresh.
  const beforeOtherHost = sessionFetches
  for (const fn of directoryListeners) fn('ssh-other', { revision: 43 })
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
  assert.equal(sessionFetches, beforeOtherHost + 1, 'new session added to catalog triggers immediate refreshNames')

  // 3) Relay arrival in LocalSubagentsPill refreshes session-tree and namesStore immediately.
  const pillEntry = registry.find(row => row.options.id === 'kode-subagents-pill').component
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
  assert.ok(sessionFetches > beforeRelay, 'new relay triggers immediate namesStore refresh')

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
})

test('DelegationCreateCard ignores placeholder peer titles (zh and i18n) and prefers session-tree title before 协作会话 fallback', () => {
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

  // 3) Empty result.title & args.title + session-tree link has title -> prefers session-tree title over 协作会话
  const { scope: s3 } = createNamesSandbox({
    directory: { nodeId: 'dsh-local-48974', sessions: [], error: '' },
    treeLinks: [{ parent: 's-self', child: 's-tree-real', alias: 'mobile-tree-alias', title: '修复名称兜底任务' }],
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
