import { parseSessionIntentTitle } from '../src/session-intent.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { sessionTreeLinks } from '../src/messaging-api.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key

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

// A restart can bring a bot's main CLI thread back under a new session id.
// The old watch dispatcher recorded that successor as a child of the cold
// pointer; both the API and the client must ignore that self-reference.
const POISONED_LINK = { parent: 'session-old', kind: 'watch', title: '每日站会', created: 100 }
const RUNTIME_SESSIONS = [
  { id: 6, runtime: 'dsh', runtime_session_id: 'session-old', native_thread_id: 'thread-fox' },
  { id: 7, runtime: 'dsh', runtime_session_id: 'session-new', native_thread_id: 'thread-fox', bot_kind: 'main' },
  { id: 9, runtime: 'dsh', runtime_session_id: 'session-child', native_thread_id: 'thread-owl' },
]

test('sessionTreeLinks drops a self-referential main-line edge but keeps real children', () => {
  const doc = { links: {
    'session-new': POISONED_LINK,
    'session-child': { parent: 'session-old', kind: 'helper', title: '调研', created: 101 },
    'session-watch': { parent: 'session-old', kind: 'watch', title: '巡查', created: 102, child_id: 9 },
  } }
  const links = sessionTreeLinks(doc, { runtimeSessions: RUNTIME_SESSIONS })
  assert.deepEqual(links.map(row => row.child), ['session-child', 'session-watch'])
  assert.equal(links[0].parent, 'session-old', 'a real helper keeps its parent')
  assert.equal(links[1].kind, 'watch', 'a real watch child is still projected')
})

test('sessionTreeLinks drops an edge whose parent projects back to the child', () => {
  const runtime = RUNTIME_SESSIONS.map(row => row.runtime_session_id === 'session-new'
    ? { ...row, parent_session_id: 7 }
    : row)
  const links = sessionTreeLinks({ links: { 'session-new': POISONED_LINK } }, { runtimeSessions: runtime })
  assert.deepEqual(links, [], 'the bridge projection already identifies the self-reference')
})

function clientScope(treeLinks) {
  const partnerBot = {
    id: 'bot-palm', name: '刷掌PM', main_session_id: 'session-new',
    sessions: [{ id: 'session-new', kind: 'main', title: '刷掌PM' }],
  }
  const catalogById = { 'session-new': { title: '刷掌PM' }, 'session-child': { title: '调研' } }
  const scope = {
    parseSessionIntentTitle,
    h, kodeT, React: { Fragment: 'fragment', useLayoutEffect: undefined, useEffect() {} },
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect() {}, useCallback: fn => fn, useRef: () => ({ current: null }),
    useSyncExternalStore: (_sub, get) => get(),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', SessionPanelRow: 'SessionPanelRow',
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [partnerBot], agents: [] }),
    useSessionStatuses: () => new Map(),
    useSessionTreeLinks: () => treeLinks,
    useSessionCatalog: () => catalogById,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars: [] }),
    useAvatarStatus: () => undefined,
    useDirectory: () => ({ data: {} }),
    botOfSession: (roster, sid) => roster?.bots?.find(bot => bot.main_session_id === sid || bot.sessions?.some(row => row.id === sid)),
    catalogBlank: () => false,
    avatarContext: new Map([['uiWorkspace', { openSession() {} }]]),
  }
  vm.runInNewContext([
    between('  function AgentIdentity(', '  function SessionAvatarMenuItem('),
    between('  const sessionRowTitle =', '  function SessionPolicySection('),
  ].join('\n'), scope)
  return { scope, partnerBot, catalogById }
}

test('a partner main session never renders a parent breadcrumb or parent row, even with a poisoned tree link', () => {
  const treeLinks = [
    { parent: 'session-old', child: 'session-new', kind: 'watch', title: '每日站会' },
    { parent: 'session-old', child: 'session-child', kind: 'helper', title: '调研' },
  ]
  const { scope, partnerBot, catalogById } = clientScope(treeLinks)
  const sessions = { list: { subscribe() {}, getSnapshot: () => ({ byId: catalogById }) } }
  const useSessions = select => select({ byId: catalogById, projectionsBySession: {} })

  assert.equal(scope.resolveChildParentSession({
    sessionId: 'session-new', host: 'local', bot: partnerBot, isPartnerMain: true,
    links: treeLinks, catalogById, roster: { bots: [partnerBot] },
  }), null, 'the partner main has no parent session')

  const lineage = scope.HeaderChildParentLineage({
    sessionId: 'session-new', lineageSessionId: 'session-new',
    sessions, useSessions, useSession: select => select({}),
  })
  assert.equal(collectNodes(lineage, n => n.props?.className === 'kode-lineage-parent').length, 0)
  assert.equal(collectNodes(lineage, n => n.props?.className === 'kode-parent-crumb').length, 0)
  assert.equal(scope.SessionParentSection({ sessionId: 'session-new' }), null)

  // A genuine child conversation still gets its parent navigation.
  const childLineage = scope.HeaderChildParentLineage({
    sessionId: 'session-child', lineageSessionId: 'session-child',
    sessions, useSessions, useSession: select => select({}),
  })
  const crumb = collectNodes(childLineage, n => n.props?.className === 'kode-parent-crumb')[0]
  assert.ok(crumb, 'an ordinary child session keeps its parent breadcrumb')
  assert.match(textOf(crumb), /←/)
})
