import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { relayInput } from '../src/message-pages.js'
import { resolveKodeSessionTool, reviewReference, sessionPanelProjection } from '../src/session-panel-data.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const text = value => [{ type: 'text', text: value }]
const assistant = value => ({ type: 'assistant/message', surfaceOp: 'append', data: { message: { content: text(value) } } })
const project = (...events) => {
  const result = events.reduce(sessionPanelProjection.apply, sessionPanelProjection.init())
  return sessionPanelProjection.wire.viewSchema.parse(sessionPanelProjection.wire.view(result))
}

test('review links are unique, canonical and obtained from visible session messages', () => {
  const pr = 'https://git.example/team/project/pull/5'
  const mr = 'https://forge.example/group/team/project/-/merge_requests/12'
  const state = project(
    assistant(`[PR](${pr}/files?private_token=fixture) and ${mr}。`),
    { type: 'user/message', data: { source: { kind: 'user' }, content: text(`${pr}#review`) } },
    { type: 'user/message', surfaceOp: 'replace', data: { source: { kind: 'compact-checkpoint' }, content: text(pr.replace('/5', '/9')) } },
  )
  assert.deepEqual(state.reviews, [
    { url: mr, repo: 'group/team/project', number: '12', kind: 'MR' },
    { url: pr, repo: 'team/project', number: '5', kind: 'PR' },
  ])
  assert.equal(reviewReference('javascript://git.example/team/project/pull/5'), undefined)
  assert.equal(reviewReference('https://user:pass@git.example/team/project/pull/5'), undefined)
})

test('inbound and outbound Kode messages keep their real peer and transport status', () => {
  const source = { node_id: 'host.example', session_id: 'source-session' }
  const target = { node_id: 'local.example', session_id: 'target-session' }
  const inbound = relayInput({ id: 'incoming', source, target, content: 'A requested review', title: 'Review details', in_reply_to: 'earlier' }, 'input-id')
  const outbound = { id: 'outgoing', target: source, content: 'Reviewed', title: 'Review complete', status: 'queued', in_reply_to: 'incoming' }
  const result = (id, payload) => ({ type: 'tool/result', data: { message: { source: { callId: id }, content: text(JSON.stringify(payload)) } } })
  const state = project(
    { type: 'user/message', data: { ...inbound, source: { kind: 'user' } } },
    { type: 'user/message', data: inbound },
    result('unrelated', { message: outbound }),
    { type: 'tool/call', data: { callId: 'native-call', name: 'kode_native_mcpToolCall', arguments: JSON.stringify({ tool: 'kode_sessions_send' }) } },
    result('native-call', { result: { content: text(JSON.stringify({ message: outbound })) } }),
    { type: 'tool/call', data: { callId: 'direct-call', name: 'kode_sessions_send' } },
    result('direct-call', { message: outbound }),
  )
  assert.deepEqual(state.relays, [
    { id: 'incoming', nodeId: source.node_id, sessionId: source.session_id, direction: 'received', reply: true, replyTo: 'earlier', title: 'Review details', content: 'A requested review' },
    { id: 'outgoing', nodeId: source.node_id, sessionId: source.session_id, direction: 'sent', reply: true, replyTo: 'incoming', title: 'Review complete', status: 'queued', callId: 'direct-call', content: 'Reviewed' },
  ])
})

test('resolveKodeSessionTool and sessionPanelProjection share one server-isolated parser and reject non-kode MCP tools and wrappers', async () => {
  const clientSource = await readAgentClientSource()
  assert.ok(clientSource.includes(resolveKodeSessionTool.toString()), 'agent-client embeds single-source resolveKodeSessionTool')

  // Direct helper checks (including `list`, which unwraps in UI but does not project relay rows)
  assert.equal(resolveKodeSessionTool('kode_sessions_list'), 'list')
  assert.equal(resolveKodeSessionTool('mcp__kode__kode_sessions_create'), 'create')
  assert.equal(resolveKodeSessionTool('mcp__kode__sessions_send'), 'send')
  assert.equal(resolveKodeSessionTool('mcp__thirdparty__kode_sessions_create'), null)
  assert.equal(resolveKodeSessionTool('mcp__thirdparty__sessions_send'), null)
  assert.equal(resolveKodeSessionTool('mcp__thirdparty__kode_sessions_list'), null)
  assert.equal(resolveKodeSessionTool('mcp__third_party__kode_sessions_wait'), null)
  assert.equal(resolveKodeSessionTool('mcp__Kode__kode_sessions_read'), null)
  assert.equal(resolveKodeSessionTool('thirdparty__kode_sessions_create'), null)

  const local = { node_id: 'local.example', session_id: 'me' }
  const peer = { node_id: 'peer.example', session_id: 'worker' }
  const mkMsg = id => ({ id, source: local, target: peer, content: `body-${id}`, title: `Title ${id}` })
  const callAndResult = (callId, name, args, payload) => [
    { seq: 10, type: 'tool/call', data: { callId, name, ...(args !== undefined ? { arguments: JSON.stringify(args) } : {}) } },
    { seq: 11, type: 'tool/result', data: { message: { source: { callId }, content: text(JSON.stringify(payload)) } } },
  ]

  const events = [
    // Positive: Kode MCP prefixed & wrapped calls record relays
    ...callAndResult('ok-mcp-create', 'mcp__kode__kode_sessions_create', {}, { assignment: mkMsg('m-ok-create') }),
    ...callAndResult('ok-mcp-send', 'mcp__kode__sessions_send', {}, { message: mkMsg('m-ok-send') }),
    ...callAndResult('ok-wrap-mcp', 'kode_native_mcpToolCall', { server: 'kode', tool: 'kode_sessions_send' }, { result: { structuredContent: { message: mkMsg('m-ok-wrap-mcp') } } }),
    ...callAndResult('ok-wrap-cmd', 'kode_native_commandExecution', {
      title: 'MCP Tool kode_sessions_create',
      input: { ServerName: 'kode', ToolName: 'kode_sessions_create' },
    }, { aggregatedOutput: JSON.stringify({ assignment: mkMsg('m-ok-wrap-cmd') }) }),

    // Non-relay Kode list tool must not enter pendingTools
    ...callAndResult('kode-list', 'mcp__kode__kode_sessions_list', {}, { sessions: [] }),

    // Negative: Third-party MCP prefixed & wrapped calls must never enter pendingTools or emit relays
    ...callAndResult('bad-1', 'mcp__thirdparty__kode_sessions_create', {}, { assignment: mkMsg('m-bad-1') }),
    ...callAndResult('bad-2', 'mcp__thirdparty__sessions_send', {}, { message: mkMsg('m-bad-2') }),
    ...callAndResult('bad-3', 'mcp__third_party__kode_sessions_create', {}, { assignment: mkMsg('m-bad-3') }),
    ...callAndResult('bad-4', 'thirdparty__kode_sessions_send', {}, { message: mkMsg('m-bad-4') }),
    ...callAndResult('bad-5', 'kode_native_mcpToolCall', {
      server: 'thirdparty',
      tool: 'kode_sessions_create',
      title: 'MCP Tool kode_sessions_create',
    }, { result: { structuredContent: { assignment: mkMsg('m-bad-5') } } }),
    ...callAndResult('bad-6', 'kode_native_mcpToolCall', {
      tool: 'mcp__thirdparty__kode_sessions_send',
      title: 'MCP Tool kode_sessions_send',
    }, { result: { structuredContent: { message: mkMsg('m-bad-6') } } }),
    ...callAndResult('bad-7', 'kode_native_commandExecution', {
      title: 'MCP Tool kode_sessions_create',
      input: { ServerName: 'third-party', ToolName: 'kode_sessions_create' },
    }, { aggregatedOutput: JSON.stringify({ assignment: mkMsg('m-bad-7') }) }),
    ...callAndResult('bad-8', 'kode_native_commandExecution', {
      title: 'MCP Tool mcp__thirdparty__kode_sessions_create',
    }, { aggregatedOutput: JSON.stringify({ assignment: mkMsg('m-bad-8') }) }),
  ]

  const rawState = events.reduce(sessionPanelProjection.apply, sessionPanelProjection.init())
  assert.deepEqual(rawState.pendingTools, [])
  const view = sessionPanelProjection.wire.viewSchema.parse(sessionPanelProjection.wire.view(rawState))
  assert.deepEqual(view.relays.map(row => row.id), [
    'm-ok-create',
    'm-ok-send',
    'm-ok-wrap-mcp',
    'm-ok-wrap-cmd',
  ])
})

test('relays record durable session eventSeq and tool callId for in-session jump navigation', () => {
  const local = { node_id: 'local.example', session_id: 'me' }
  const peer = { node_id: 'peer.example', session_id: 'reviewer' }
  const inbound = relayInput({ id: 'in-1', source: peer, target: local, content: 'Please check', title: 'Inbound' }, 'input-1')
  const outbound = { id: 'out-1', source: local, target: peer, content: 'Created task', title: 'Task' }
  const reply = { id: 'reply-1', source: peer, target: local, content: 'All good', title: 'Done', in_reply_to: 'out-1' }
  const state = project(
    { seq: 12, type: 'user/message', data: inbound },
    { seq: 18, type: 'tool/call', data: { callId: 'call-create', name: 'kode_sessions_create' } },
    { seq: 19, type: 'tool/result', data: { message: { source: { callId: 'call-create' }, content: text(JSON.stringify({ assignment: outbound })) } } },
    { seq: 25, type: 'tool/call', data: { callId: 'call-wait', name: 'kode_native_mcpToolCall', arguments: JSON.stringify({ tool: 'kode_sessions_wait' }) } },
    { seq: 26, type: 'tool/result', data: { message: { source: { callId: 'call-wait' }, content: text(JSON.stringify({ result: { structuredContent: { events: [{ message: reply }] } } })) } } },
  )
  assert.equal(sessionPanelProjection.stateVersion, 7)
  assert.deepEqual(state.relays.map(({ id, eventSeq, callId }) => ({ id, eventSeq, callId })), [
    { id: 'in-1', eventSeq: 12, callId: undefined },
    { id: 'out-1', eventSeq: 18, callId: 'call-create' },
    { id: 'reply-1', eventSeq: 25, callId: 'call-wait' },
  ])
})

test('explicit wait associates a reply with the creation assignment and ignores unrelated rows', () => {
  const local = { node_id: 'local.example', session_id: 'me' }
  const peer = { node_id: 'peer.example', session_id: 'reviewer' }
  const request = { id: 'request', source: local, target: peer, content: 'Please read the report', title: 'Report review' }
  const reply = { id: 'reply', source: peer, target: local, content: 'Reviewed it', title: 'Review result', in_reply_to: 'request' }
  const result = (callId, payload) => ({ type: 'tool/result', data: { message: { source: { callId }, content: text(JSON.stringify(payload)) } } })
  const state = project(
    { type: 'tool/call', data: { callId: 'create', name: 'kode_sessions_create' } },
    result('create', { title: 'Feat-Report', assignment: request }),
    { type: 'tool/call', data: { callId: 'wait', name: 'kode_native_mcpToolCall', arguments: JSON.stringify({ tool: 'kode_sessions_wait' }) } },
    result('wait', { result: { structuredContent: { events: [
      { message: { ...request, status: 'accepted' } },
      { message: { ...reply, id: 'other', source: { ...peer, session_id: 'other' } } },
      { message: { ...reply, id: 'unrelated', in_reply_to: 'other' } },
      { message: reply },
      { message: { ...reply, status: 'accepted' } },
    ] } } }),
  )
  assert.equal(state.relays[0].answered, true)
  assert.deepEqual(state.relays.map(({ id, direction, title, replyTo }) => ({ id, direction, title, replyTo })), [
    { id: 'request', direction: 'sent', title: 'Report review', replyTo: undefined },
    { id: 'reply', direction: 'received', title: 'Review result', replyTo: 'request' },
  ])
})

test('a confirmed reply survives an idempotent send retry after the reply leaves the recent list', () => {
  const local = { node_id: 'local.example', session_id: 'me' }
  const peer = { node_id: 'peer.example', session_id: 'reviewer' }
  const request = { id: 'request', source: local, target: peer, content: 'Review the report', title: 'Report review' }
  const send = callId => [
    { type: 'tool/call', data: { callId, name: 'kode_sessions_send' } },
    { type: 'tool/result', data: { message: { source: { callId }, content: text(JSON.stringify({ message: request })) } } },
  ]
  const inbound = (id, in_reply_to) => ({
    type: 'user/message',
    data: relayInput({ id, source: peer, target: local, content: 'Peer message', in_reply_to }, `input-${id}`),
  })
  const view = project(
    ...send('send'), inbound('reply', 'request'), ...send('retry'),
    ...Array.from({ length: 23 }, (_, i) => inbound(`more-${i}`)),
  )
  assert.equal(view.relays.some(row => row.id === 'reply'), false)
  assert.equal(view.relays.find(row => row.id === 'request').answered, true)
})

test('review status is keyed by provider URL and survives later mentions', () => {
  const url='https://git.example/org/repo/-/merge_requests/118'
  const event={type:'tool/result',data:{message:{content:text(JSON.stringify({server:'gongfeng',status:'completed',result:{structuredContent:{web_url:url,iid:118,state:'merged'}}}))}}}
  assert.deepEqual(project(event).reviews,[])
  assert.equal(project(event,assistant(url)).reviews[0].status,'merged')
  assert.equal(project(event,assistant(url.replace('/org/','/other/'))).reviews[0].status,undefined)
})

test('prefixed gongfeng MCP servers are recognized and MR URL variants deduplicate by reviewKey', () => {
  const dashed = 'https://git.woa.com/team/repo/-/merge_requests/1507'
  const plain = 'https://git.woa.com/team/repo/merge_requests/1507'
  const toolResult = payload => ({ type: 'tool/result', data: { message: { content: text(JSON.stringify(payload)) } } })

  // 1. Plugin-prefixed server (palm-device-toolkit_gongfeng) builds gongfengUrl from project_id + iid and matches both URL variants.
  const prefixedFallback = toolResult({
    server: 'palm-device-toolkit_gongfeng',
    status: 'completed',
    arguments: { tool_args: { project_id: 'team/repo' } },
    result: { structuredContent: { iid: 1507, state: 'merged' } },
  })
  const deduped = project(prefixedFallback, assistant(plain), assistant(dashed))
  assert.deepEqual(deduped.reviews, [
    { url: dashed, repo: 'team/repo', number: '1507', kind: 'MR', status: 'merged' },
  ])

  // Reverse mention order (/-/merge_requests/ then /merge_requests/ in one or multiple messages) also keeps one row.
  const reverseDeduped = project(assistant(`${dashed} and ${plain}`), prefixedFallback)
  assert.deepEqual(reverseDeduped.reviews, [
    { url: plain, repo: 'team/repo', number: '1507', kind: 'MR', status: 'merged' },
  ])

  // Hyphen-prefixed server with explicit web_url also works; unseparated suffix or unsafe project_id is ignored.
  const hyphenEvent = toolResult({
    server: 'palm-toolkit-gongfeng',
    status: 'completed',
    result: { structuredContent: { web_url: dashed, iid: 1507, state: 'opened', draft: true } },
  })
  const rejectedServer = toolResult({
    server: 'notgongfeng',
    status: 'completed',
    arguments: { project_id: 'team/repo' },
    result: { structuredContent: { iid: 1507, state: 'closed' } },
  })
  const unsafeProject = toolResult({
    server: 'palm-device-toolkit_gongfeng',
    status: 'completed',
    arguments: { project_id: '../etc/passwd' },
    result: { structuredContent: { iid: 1507, state: 'closed' } },
  })
  assert.equal(project(hyphenEvent, rejectedServer, unsafeProject, assistant(plain)).reviews[0].status, 'draft')
})

test('delivery evidence keeps the newest peer receipt separate from a reply and the send-time status', () => {
  const target = {node_id:'peer',session_id:'s'}
  const message = {id:'m',target,content:'hello',status:'queued'}
  const tool = (name,payload) => [
    {type:'tool/call',data:{name,callId:'call'}},
    {type:'tool/result',data:{message:{source:{callId:'call'},content:text(JSON.stringify(payload))}}},
  ]
  const view = project(...tool('kode_sessions_send',{message}),...tool('kode_sessions_read',{events:[
    {seq:3,message:{...message,status:'accepted'}},{seq:1,message},
    {seq:4,message:{...message,status:'expired',target:{...target,session_id:'another'}}}
  ]}),...tool('kode_sessions_send',{message}))
  const [row] = view.relays
  assert.equal(row.status,'queued')
  assert.equal(row.deliveryStatus,'accepted')
  assert.equal(row.answered,undefined)
})

test('removal survives replay, provider URL variants and later mentions, scoped to this session', () => {
  const url='https://git.woa.com/team/repo/-/merge_requests/1'
  const mention=assistant(url), other=assistant(url.replace('/-/','/'))
  const dismiss={type:'plugin:kode/review-dismiss',data:{url}}
  assert.deepEqual(project(mention,dismiss,other).reviews,[])
  assert.equal(project(mention).reviews.length,1)
  const native=action=>({type:'plugin:forge-session/binding',data:{url,action}})
  assert.deepEqual(project(mention,native('dismiss'),other).reviews,[])
  assert.equal(project(mention,native('dismiss'),native('track')).reviews.length,1)
})

test('panelAvatarState downgrades stale running snapshot when live running is false, and PanelAgentRow overlays live status/catalog', async () => {
  const source = await readAgentClientSource()
  const panelSlice = source.slice(source.indexOf('  // ── Profile-card child rows'), source.indexOf('  function useSlotEntry('))
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
  const makeScope = ({ directory = { current: 'local', hosts: [] }, roster, statuses = new Map(), catalog = {} } = {}) => {
    const scope = {
    sessionIntentTitle: value => value,
      h, kodeT, SettingsTag: 'SettingsTag', AgentAvatar: 'AgentAvatar', SessionPanelRow: 'SessionPanelRow',
      useWorkspaceDirectory: () => directory,
      useBotsData: () => roster,
      useSessionStatuses: () => statuses,
      useSessionCatalog: () => catalog,
    }
    vm.runInNewContext(panelSlice, scope)
    return scope
  }

  const { panelAvatarState } = makeScope()
  assert.equal(panelAvatarState('busy', { running: false, unread: false }), 'idle')
  assert.equal(panelAvatarState('busy', { running: false, unread: true }), 'done')
  assert.equal(panelAvatarState('running', { running: false }), 'idle')
  assert.equal(panelAvatarState('starting', { running: false, unread: true }), 'done')
  assert.equal(panelAvatarState('working', { running: false, unread: false }), 'idle')
  assert.equal(panelAvatarState('in_progress', { running: false, unread: true }), 'done')
  // Unspecified running preserves reported running; non-running states stay intact.
  assert.equal(panelAvatarState('busy', { unread: true }), 'running')
  assert.equal(panelAvatarState('failed', { running: false, unread: true }), 'failed')
  assert.equal(panelAvatarState('waiting', { running: false, unread: true }), 'awaiting')
  assert.equal(panelAvatarState('delegating', { running: false, unread: true }), 'delegating')
  assert.equal(panelAvatarState('busy', { pending: { kind: 'approval' }, running: false }), 'awaiting')

  // PanelAgentRow: stale row.status='busy' downgrades via live uiSession.sessionStatus.
  const idleRow = makeScope({
    statuses: new Map([['c1', { running: false, completionUnread: false }]]),
  }).PanelAgentRow({ row: { id: 'c1', status: 'busy', kind: 'subtask' }, title: 'Child', kind: '子任务' })
  assert.equal(idleRow.props.icon.props.status, 'idle')

  const doneRow = makeScope({
    statuses: new Map([['c1', { running: false, completionUnread: true }]]),
  }).PanelAgentRow({ row: { id: 'c1', status: 'busy', kind: 'subtask' }, title: 'Child', kind: '子任务' })
  assert.equal(doneRow.props.icon.props.status, 'done')

  // PanelAgentRow: falls back to live useSessionCatalog() running=false when sessionStatus has no entry.
  const catalogIdleRow = makeScope({
    catalog: { c2: { running: false, title: 'Live Title' } },
  }).PanelAgentRow({ row: { id: 'c2', status: 'busy', kind: 'helper' }, title: 'Live Title', kind: '子会话' })
  assert.equal(catalogIdleRow.props.icon.props.status, 'idle')
})

test('BotSessionsSection triggers light-throttled refreshBots on mount (even when initially empty) and overlays live catalog titles', async () => {
  const source = await readAgentClientSource()
  const botSessionsSlice = source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  // ── P0: the session tree'))
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

  const refreshCalls = []
  let host = 'local'
  let roster = { bots: [{ id: 'b1', main_session_id: 'm1', sessions: [{ id: 'm1' }] }] }
  let catalog = { c1: { title: '最新子任务标题', running: false } }
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT,
    runPanelTransition: fn => fn(),
    PanelList: 'PanelList',
    PanelAgentRow: 'PanelAgentRow',
    panelKindLabels: { subtask: '子任务', helper: '子会话' },
    cardKey: id => id,
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: fn => fn(),
    useWorkspaceDirectory: () => ({ current: host, hosts: [] }),
    useBotsData: () => roster,
    useSessionCatalog: () => catalog,
    botOfSession: (data, id) => data?.bots?.find(b => b.main_session_id === id || b.sessions?.some(s => s.id === id)),
    avatarContext: { get: () => ({ openSession() {} }) },
    refreshBots: opts => { refreshCalls.push(opts); return Promise.resolve() },
    botsCall: async () => roster,
    publishBots() {},
  }
  vm.runInNewContext(`${botSessionsSlice}\nglobalThis.BotSessionsSection = BotSessionsSection`, scope)

  // 1. Mount with initially empty child list still triggers refreshBots({ minIntervalMs: 15000 }).
  const emptyTree = scope.BotSessionsSection({ sessionId: 'm1' })
  assert.equal(emptyTree, null)
  assert.deepEqual(JSON.parse(JSON.stringify(refreshCalls)), [{ minIntervalMs: 15000 }])

  // 2. Remote host does not trigger local refreshBots.
  host = 'ssh/remote'
  scope.BotSessionsSection({ sessionId: 'm1' })
  assert.equal(refreshCalls.length, 1)

  // 3. Local host with child row overlays live catalog title over stale snapshot title.
  host = 'local'
  const child = { id: 'c1', kind: 'subtask', status: 'busy', title: '旧标题', adopted: true }
  roster = { bots: [{ id: 'b1', main_session_id: 'm1', sessions: [{ id: 'm1' }, child] }] }
  const tree = scope.BotSessionsSection({ sessionId: 'm1' })
  assert.equal(refreshCalls.length, 2)
  assert.deepEqual(JSON.parse(JSON.stringify(refreshCalls[1])), { minIntervalMs: 15000 })
  const rowEl = tree.props.renderRow(child)
  assert.equal(rowEl.props.title, '最新子任务标题')
  assert.equal(rowEl.props.remove.label, '移出 最新子任务标题')
})

test('SessionReviewLinks refreshes immediately on window focus with busy and visibility guards, and cleans up listeners', async () => {
  const source = await readAgentClientSource()
  const reviewSlice = source.slice(source.indexOf('  function useRowDismissal('), source.indexOf('  function ForgeReviewLinks('))
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

  const url = 'https://git.woa.com/team/repo/-/merge_requests/1507'
  const reviews = [{ url, repo: 'team/repo', kind: 'MR', number: '1507', status: 'open' }]
  const winListeners = new Map()
  const docListeners = new Map()
  const clearedTimers = []
  const requests = []
  let stateCursor = 0
  let effectCursor = 0
  const states = []
  const effects = []
  let nextResponse = () => Promise.resolve({ ok: true, json: async () => ({ [url]: 'open' }) })

  const document = {
    visibilityState: 'visible',
    addEventListener(type, fn) { docListeners.set(type, fn) },
    removeEventListener(type, fn) { if (docListeners.get(type) === fn) docListeners.delete(type) },
  }
  const window = {
    addEventListener(type, fn) { winListeners.set(type, fn) },
    removeEventListener(type, fn) { if (winListeners.get(type) === fn) winListeners.delete(type) },
  }
  const scope = {
    React: { Fragment: 'fragment' },
    h, kodeT,
    runPanelTransition: fn => fn(),
    PanelList: 'PanelList',
    SessionPanelRow: 'SessionPanelRow',
    IconBranchOutlineRegular: 'branch',
    cardKey: id => id,
    transport: { current: 'local' },
    AbortController,
    URLSearchParams,
    window,
    document,
    globalThis: { requestAnimationFrame: fn => fn() },
    setInterval: () => 42,
    clearInterval: id => clearedTimers.push(id),
    fetchHost: (path, options, host) => { requests.push({ path, host, options }); return nextResponse() },
    useState(initial) {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value }]
    },
    useEffect(fn, deps) {
      const idx = effectCursor++
      const prev = effects[idx]
      if (!prev || !deps || !prev.deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        prev?.cleanup?.()
        effects[idx] = { deps, cleanup: fn() }
      }
    },
  }
  vm.runInNewContext(`${reviewSlice}\nglobalThis.SessionReviewLinks = SessionReviewLinks`, scope)

  const render = () => {
    stateCursor = 0
    effectCursor = 0
    return scope.SessionReviewLinks({ sessionId: 's1', useProjection: (_, select) => select({ reviews }) })
  }

  // Initial mount refreshes once and installs both focus and visibilitychange listeners.
  render()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 1)
  assert.equal(typeof winListeners.get('focus'), 'function')
  assert.equal(typeof docListeners.get('visibilitychange'), 'function')

  // Window focus triggers an immediate refresh; concurrent focus/visibilitychange while busy is deduplicated.
  let releaseGate
  nextResponse = () => new Promise(resolve => {
    releaseGate = () => resolve({ ok: true, json: async () => ({ [url]: 'merged' }) })
  })
  winListeners.get('focus')()
  assert.equal(requests.length, 2)
  winListeners.get('focus')()
  docListeners.get('visibilitychange')()
  assert.equal(requests.length, 2, 'in-flight refresh deduplicates concurrent focus/visibility events')

  releaseGate()
  await new Promise(resolve => setImmediate(resolve))
  const updatedTree = render()
  assert.equal(updatedTree.props.rows[0].status, 'merged')

  // Hidden document suppresses focus refresh until visible again.
  document.visibilityState = 'hidden'
  winListeners.get('focus')()
  assert.equal(requests.length, 2)

  document.visibilityState = 'visible'
  nextResponse = () => Promise.resolve({ ok: true, json: async () => ({ [url]: 'merged' }) })
  winListeners.get('focus')()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests.length, 3)

  // Cleanup removes window focus listener, document visibilitychange listener, and timer.
  for (const effect of effects) effect?.cleanup?.()
  assert.equal(winListeners.has('focus'), false)
  assert.equal(docListeners.has('visibilitychange'), false)
  assert.deepEqual(clearedTimers, [42])
})
