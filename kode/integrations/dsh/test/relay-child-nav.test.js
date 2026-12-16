import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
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

function hasNestedButtons(node, insideButton = false) {
  if (Array.isArray(node)) return node.some(item => hasNestedButtons(item, insideButton))
  if (!node || typeof node !== 'object') return false
  const isBtn = node.type === 'button'
  if (insideButton && isBtn) return true
  return hasNestedButtons(node.children, insideButton || isBtn)
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0)
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

test('profile card CommunicationRows + SessionPanelRow: split chevron is independent button with no nesting and no blue underline CSS', () => {
  const opened = []
  let toggled = 0
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-peer' }, title: 'DeepSeek 协助', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { address: { node_id: 'remote-node', session_id: 's-remote' }, title: '远端节点会话' },
    ],
    error: '',
  }
  const local = { byId: { 's-self': { title: '当前会话' }, 's-peer': { title: 'DeepSeek 协助' } } }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(), useEffect() {}, useState: v => [v, () => {}], refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [], agents: [] }),
    botOfSession: () => undefined,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Tooltip: 'Tooltip',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    DisclosurePanelRows: 'DisclosurePanelRows', PanelMarkdown: 'PanelMarkdown', cardKey: id => id,
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function SessionPanelRow(', '  function SessionGitLocation('),
    between('  function relayKind(', '  function KodeCommunication('),
  ].join('\n'), scope)

  const messages = [
    { id: 'm1', direction: 'sent', nodeId: 'local', sessionId: 's-peer', title: '派发任务', content: 'details' },
    { id: 'm2', direction: 'received', nodeId: 'remote-node', sessionId: 's-remote', title: '远端消息', content: 'remote' },
  ]
  const captured = scope.CommunicationRows({
    sessionId: 's-self',
    sessions: { list: { subscribe() {}, getSnapshot: () => local } },
    messages,
  }).props

  const localRowProps = captured.rowProps(messages[0])
  const remoteRowProps = captured.rowProps(messages[1])
  assert.equal(localRowProps.detailInteractive, true)
  assert.equal(remoteRowProps.detailInteractive, false)

  // Local peer renders split row with independent .kode-panel-split-chevron button inside [data-row-part=trailing][data-split-chevron]
  const splitRow = scope.SessionPanelRow({ ...localRowProps, compact: true, expanded: false, onClick: () => { toggled += 1 } })
  assert.equal(hasNestedButtons(splitRow), false, 'split SessionPanelRow must never nest buttons')

  const trailingWrap = collectNodes(splitRow, n => n.props?.['data-row-part'] === 'trailing')[0]
  assert.ok(trailingWrap)
  assert.equal(trailingWrap.props['data-split-chevron'], '')
  const chevronBtn = collectNodes(trailingWrap, n => n.type === 'button' && n.props?.className === 'kode-panel-split-chevron')[0]
  assert.ok(chevronBtn, 'split row upgrades trailing chevron to independent high-priority button')
  assert.equal(chevronBtn.props['aria-expanded'], false)

  // Clicking trailing chevron stops propagation and toggles expansion without jumping to peer
  let chevronStopped = false
  chevronBtn.props.onClick({ stopPropagation() { chevronStopped = true } })
  assert.equal(chevronStopped, true)
  assert.equal(toggled, 1)
  assert.deepEqual(opened, [])

  // Clicking peer link stops propagation and opens peer without toggling
  const peerBtn = collectNodes(splitRow, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link')[0]
  assert.ok(peerBtn)
  assert.equal(collectNodes(peerBtn, n => n.props?.className === 'kode-relay-peer-ext').length, 0, 'profile card peer link adds no extra width icon')
  let peerStopped = false
  peerBtn.props.onClick({ stopPropagation() { peerStopped = true } })
  assert.equal(peerStopped, true)
  assert.equal(toggled, 1)
  assert.deepEqual(opened, ['s-peer'])

  // Styles: no #3d6ff5 blue color and no underline on .kode-relay-peer-link:hover
  const peerLinkCss = stylesSource.slice(stylesSource.indexOf('.kode-relay-peer-link{'), stylesSource.indexOf('.kode-panel-detail{'))
  assert.doesNotMatch(peerLinkCss, /#3d6ff5/i, '.kode-relay-peer-link hover must not use #3d6ff5 blue')
  assert.doesNotMatch(peerLinkCss, /text-decoration:\s*underline/i, '.kode-relay-peer-link hover must not use underline')
  assert.match(stylesSource, /\[data-kode-panel-row\]>\[data-row-part=trailing\]\[data-split-chevron\]\{[^}]*z-index:3;[^}]*opacity:0;pointer-events:none/)
})

test('inline RelayToggle / RelayCard / MessagingTool: non-button header, Style A peer link for local peers, plain text for unreachable remote peers, zero nested buttons', () => {
  const opened = []
  let cardOpen = false
  let toolOpen = false
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-peer' }, title: 'Fix-Wallpaper Backend', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { address: { node_id: 'remote-node', session_id: 's-remote' }, title: '离线远端助手' },
    ],
    error: '',
  }
  const local = { byId: { 's-self': { title: '主会话' }, 's-peer': { title: 'Fix-Wallpaper Backend' } } }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(), useEffect() {}, useMemo: fn => fn(),
    useState: initial => [cardOpen ?? initial, next => { cardOpen = typeof next === 'function' ? next(cardOpen) : next }],
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => ({ bots: [], agents: [] }),
    botOfSession: () => undefined,
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Failure: 'Failure', SessionImages: 'SessionImages',
    MarkdownText: 'MarkdownText', markdownLabels: {}, PanelMarkdown: 'PanelMarkdown', RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    textContent: v => typeof v === 'string' ? v : '',
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function CommunicationRows('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)

  const expand = node => !node || typeof node !== 'object' ? node : Array.isArray(node) ? node.map(expand) : typeof node.type === 'function' ? expand(node.type(node.props)) : { ...node, children: expand(node.children) }
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => local } }
  const nameOf = scope.useNames(sessionsApi)

  // 1. Local RelayCard (From local/s-peer) -> clickable Style A capsule + non-button header + chevron button
  const localCard = expand(scope.RelayCard({
    relay: { id: 'r1', address: 'local/s-peer', title: '汇报：完成', content: 'done' },
    time: Date.now(),
    nameOf,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(localCard), false, 'RelayCard must have zero nested buttons')
  const toggleHeader = collectNodes(localCard, n => n.props?.className === 'kode-relay-toggle')[0]
  assert.equal(toggleHeader.type, 'div')
  const peerBtn = collectNodes(localCard, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link is-inline')[0]
  assert.ok(peerBtn, 'local RelayCard renders clickable Style A peer link')
  assert.match(textOf(peerBtn), /Fix-Wallpaper Backend.*↗/)

  // Clicking peer capsule jumps without toggling card
  let stopped = false
  peerBtn.props.onClick({ stopPropagation() { stopped = true } })
  assert.equal(stopped, true)
  assert.deepEqual(opened, ['s-peer'])
  assert.equal(cardOpen, false)

  // Clicking chevron button toggles card
  const chevBtn = collectNodes(localCard, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0]
  assert.ok(chevBtn)
  assert.equal(chevBtn.props['aria-expanded'], false)
  chevBtn.props.onClick({ stopPropagation() {} })
  assert.equal(cardOpen, true)

  // Re-render open card and click header blank/title area -> collapses card
  const openLocalCard = expand(scope.RelayCard({
    relay: { id: 'r1', address: 'local/s-peer', title: '汇报：完成', content: 'done' },
    time: Date.now(),
    nameOf,
    sessionId: 's-self',
  }))
  const openToggleHeader = collectNodes(openLocalCard, n => n.props?.className === 'kode-relay-toggle')[0]
  assert.equal(collectNodes(openLocalCard, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0].props['aria-expanded'], true)
  openToggleHeader.props.onClick({ target: { closest: () => null } })
  assert.equal(cardOpen, false)

  // 2. Remote unreachable RelayCard (From remote-node/s-remote) -> plain <strong>, no peer link button
  const remoteCard = expand(scope.RelayCard({
    relay: { id: 'r2', address: 'remote-node/s-remote', title: '远端汇报', content: 'hi' },
    nameOf,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(remoteCard), false)
  assert.equal(collectNodes(remoteCard, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'unreachable remote peer renders plain text, not button')
  const remotePeerLine = collectNodes(remoteCard, n => n.props?.className === 'kode-relay-peer-line')[0]
  assert.match(textOf(remotePeerLine), /From.*离线远端助手/)

  // 3. Local MessagingTool (To local/s-peer) -> clickable Style A capsule; remote MessagingTool -> plain text
  const sendLocal = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    block: { args: { text: k => ({ node_id: 'local', session_id: 's-peer', title: '派发实现', content: 'go' })[k] }, content: JSON.stringify({ message: { id: 'm1', status: 'accepted' } }) },
    phase: 'result',
    useDisclosure: () => ({ expanded: toolOpen, setExpanded: next => { toolOpen = next } }),
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(sendLocal), false, 'MessagingTool must have zero nested buttons')
  const sendPeerBtn = collectNodes(sendLocal, n => n.type === 'button' && n.props?.className === 'kode-relay-peer-link is-inline')[0]
  assert.ok(sendPeerBtn)
  sendPeerBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(opened, ['s-peer', 's-peer'])
  assert.equal(toolOpen, false)
  collectNodes(sendLocal, n => n.type === 'button' && n.props?.className === 'kode-relay-chevron-btn')[0].props.onClick({ stopPropagation() {} })
  assert.equal(toolOpen, true)

  const sendRemote = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    block: { args: { text: k => ({ node_id: 'remote-node', session_id: 's-remote', title: '发往远端', content: 'go' })[k] }, content: JSON.stringify({ message: { id: 'm2', status: 'accepted' } }) },
    phase: 'result',
    useDisclosure: () => ({ expanded: false, setExpanded() {} }),
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(collectNodes(sendRemote, n => n.props?.className?.includes('kode-relay-peer-link')).length, 0, 'remote MessagingTool renders plain text')
})

test('Scheme A child navigation & identity: partner child (with and without tree link), ordinary child, and partner main in AgentIdentity and SessionParentSection', () => {
  const opened = []
  let dismissed = 0
  const partnerBot = {
    id: 'bot-kanade',
    name: '小奏-Kode',
    avatar: 'gallery/立华奏',
    main_session_id: 's-main',
    sessions: [
      { id: 's-main', kind: 'main', title: '小奏-Kode' },
      { id: 's-partner-child', kind: 'subtask', title: 'Fix-Wallpaper', agent: 'tcodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { id: 's-partner-sibling', kind: 'subtask', title: 'Fix-DSH', agent: 'antigravity', agent_type: 'antigravity', model: 'gemini-2.5-pro' },
    ],
  }
  const rules = [
    { id: 'r-deepseek', enabled: true, agents: ['all'], models: { families: ['deepseek', 'deepseek-flash'], custom: [] }, avatarId: 'gallery/DeepSeek娘' },
    { id: 'r-opus', enabled: true, agents: ['all'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/Opus娘' },
  ]
  const avatars = [
    { id: 'gallery/立华奏', name: '立华奏' },
    { id: 'gallery/DeepSeek娘', name: 'DeepSeek娘' },
    { id: 'gallery/Opus娘', name: 'Opus娘' },
  ]
  const directorySessions = [
    { id: 's-main', title: '小奏-Kode', agent: { id: 'claude', name: 'Claude Code', type: 'claude' }, model: 'claude-opus-4-6' },
    { id: 's-partner-child', title: 'Fix-Wallpaper', agent: { id: 'tcodex', name: 'tcodex', type: 'codex' }, model: 'deepseek-v4.1-flash', running: true },
    { id: 's-ord-parent', title: '普通母会话', agent: { id: 'claude', name: 'Claude Code', type: 'claude' }, model: 'claude-opus-4-6' },
    { id: 's-ord-child', title: '普通子任务', agent: { id: 'tcodex', name: 'tcodex', type: 'codex' }, model: 'deepseek-v4.1-flash' },
  ]
  const catalogById = {
    's-main': { title: '小奏-Kode' },
    's-partner-child': { title: 'Fix-Wallpaper' },
    's-ord-parent': { title: '普通母会话' },
    's-ord-child': { title: '普通子任务' },
  }
  let treeLinks = [
    { parent: 's-ord-parent', child: 's-ord-child', kind: 'helper', title: '普通子任务', model: 'deepseek-v4.1-flash' },
  ]
  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => ({ byId: catalogById }) } }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useEffect() {},
    useSyncExternalStore: (_sub, get) => get(),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', SessionPanelRow: 'SessionPanelRow',
    HandoffAction: 'HandoffAction', Tooltip: 'Tooltip', Button: 'Button', SettingsTag: 'SettingsTag',
    PanelList: 'PanelList', PanelAgentRow: 'PanelAgentRow',
    IconEditOutlineRegular: 'edit', IconSettingsOutlineRegular: 'settings',
    useDirectory: id => ({
      data: {
        currentProfile: id === 's-ord-parent' ? { id: 'claude', name: 'Claude Code', type: 'claude' } : { id: 'tcodex', name: 'tcodex', type: 'codex' },
        selection: { model: id === 's-ord-parent' ? 'claude-opus-4-6' : 'deepseek-v4.1-flash' },
        types: { codex: { name: 'Codex' }, claude: { name: 'Claude Code' } },
      },
    }),
    useAvatarStatus: () => undefined,
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: directorySessions }] }),
    useBotsData: () => ({ bots: [partnerBot], agents: [] }),
    useSessionStatuses: () => new Map([['s-main', { running: false }], ['s-ord-parent', { running: true }]]),
    useSessionTreeLinks: () => treeLinks,
    useSessionCatalog: () => catalogById,
    botOfSession: (roster, sid) => roster?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    botProfile: bot => ({ type: 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    useAvatarRules: () => ({ rules, loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    catalogBlank: () => false,
    cardKey: id => id,
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
  }
  vm.runInNewContext([
    between('  function normalizeModelForAvatarRules(', '  let avatarRulesState ='),
    '  const avatarRulesState = { rules: [] }\n',
    between('  function avatarArtworkById(', '  function avatarRulePreviewProfile('),
    between('  // ── Profile-card child rows', '  function PanelAgentRow('),
    between('  function AgentIdentity(', '  function SessionAvatarMenuItem('),
    between('  function BotSessionsSection(', '  function useSessionTreeLinks('),
    between('  const sessionRowTitle =', '  function SessionPolicySection('),
  ].join('\n'), scope)

  // 1. Partner child session WITHOUT tree link -> falls back to bot.main_session_id ('s-main')
  const partnerChildHeader = scope.AgentIdentity({ sessionId: 's-partner-child', sessions: sessionsApi })
  assert.equal(partnerChildHeader.props.className, 'kode-agent-identity is-child-nav')
  assert.equal(hasNestedButtons(partnerChildHeader), false)
  const crumb = collectNodes(partnerChildHeader, n => n.type === 'button' && n.props?.className === 'kode-parent-crumb')[0]
  assert.ok(crumb, 'partner child header renders clickable parent breadcrumb')
  assert.match(textOf(crumb), /←.*小奏-Kode/)
  const crumbAvatar = collectNodes(crumb, n => n.type === 'BotAvatar' || n.type === 'AgentAvatar')[0]
  assert.equal(crumbAvatar.type, 'BotAvatar')
  assert.equal(crumbAvatar.props.bot.avatar, 'gallery/立华奏')
  assert.equal(crumbAvatar.props.size, 16)
  crumb.props.onClick()
  assert.deepEqual(opened, ['s-main'])

  const selfGroup = collectNodes(partnerChildHeader, n => n.props?.className === 'kode-child-self')[0]
  assert.ok(selfGroup)
  const selfAvatar = collectNodes(selfGroup, n => n.type === 'AgentAvatar')[0]
  assert.equal(selfAvatar.props.profile.avatar.id, 'gallery/DeepSeek娘', 'child self wears its own DeepSeek娘 avatar')
  assert.equal(textOf(collectNodes(selfGroup, n => n.props?.className === 'kode-child-self-name')[0]), 'Fix-Wallpaper')
  assert.equal(textOf(collectNodes(selfGroup, n => n.props?.className === 'kode-child-model-pill')[0]), 'deepseek-v4.1-flash')

  // Profile card SessionParentSection for partner child no longer returns null!
  const partnerParentCard = scope.SessionParentSection({ sessionId: 's-partner-child', dismissOverlay: () => { dismissed += 1 } })
  assert.ok(partnerParentCard, 'SessionParentSection must render for partner child sessions')
  assert.equal(partnerParentCard.type, 'SessionPanelRow')
  assert.equal(partnerParentCard.props.label, '小奏-Kode')
  assert.equal(partnerParentCard.props.icon.type, 'AgentAvatar')
  assert.equal(partnerParentCard.props.icon.props.profile.avatar.id, 'gallery/立华奏')
  assert.equal(textOf(partnerParentCard.props.detail), '↩ 返回')
  partnerParentCard.props.onClick()
  assert.equal(dismissed, 1)
  assert.deepEqual(opened, ['s-main', 's-main'])

  // BotSessionsSection still lists sibling child sessions (excluding s-main and current s-partner-child)
  const siblingsList = scope.BotSessionsSection({ sessionId: 's-partner-child', dismissOverlay() {} })
  assert.ok(siblingsList)
  assert.deepEqual(Array.from(siblingsList.props.rows, r => r.id), ['s-partner-sibling'])

  // Partner main session has NO parent breadcrumb and NO SessionParentSection; childOnly returns null
  const mainHeader = scope.AgentIdentity({ sessionId: 's-main', sessions: sessionsApi })
  assert.equal(mainHeader.props.className, 'kode-agent-identity')
  assert.equal(scope.AgentIdentity({ sessionId: 's-main', sessions: sessionsApi, childOnly: true }), null)
  assert.equal(scope.SessionParentSection({ sessionId: 's-main' }), null)

  // 2. Partner child session WITH explicit sessionTreeStore link pointing to an intermediate parent -> tree link takes priority
  treeLinks = [
    ...treeLinks,
    { parent: 's-ord-parent', child: 's-partner-child', kind: 'helper', title: 'Fix-Wallpaper' },
  ]
  const linkedPartnerHeader = scope.AgentIdentity({ sessionId: 's-partner-child', sessions: sessionsApi })
  assert.match(textOf(collectNodes(linkedPartnerHeader, n => n.props?.className === 'kode-parent-crumb')[0]), /普通母会话/)

  // 3. Ordinary child session -> shows ordinary parent avatar (Opus娘) + name + own DeepSeek娘 + SessionParentSection
  const ordChildHeader = scope.AgentIdentity({ sessionId: 's-ord-child', sessions: sessionsApi })
  assert.equal(ordChildHeader.props.className, 'kode-agent-identity is-child-nav')
  const ordCrumb = collectNodes(ordChildHeader, n => n.props?.className === 'kode-parent-crumb')[0]
  assert.match(textOf(ordCrumb), /←.*普通母会话/)
  const ordCrumbAvatar = collectNodes(ordCrumb, n => n.type === 'AgentAvatar')[0]
  assert.equal(ordCrumbAvatar.props.profile.avatar.id, 'gallery/Opus娘')
  assert.equal(ordCrumbAvatar.props.size, 16)
  ordCrumb.props.onClick()
  assert.equal(opened.at(-1), 's-ord-parent')

  const ordParentCard = scope.SessionParentSection({ sessionId: 's-ord-child', dismissOverlay: () => { dismissed += 1 } })
  assert.ok(ordParentCard)
  assert.equal(ordParentCard.props.label, '普通母会话')
  assert.equal(ordParentCard.props.icon.props.profile.avatar.id, 'gallery/Opus娘')
  assert.equal(textOf(ordParentCard.props.detail), '↩ 返回')
  ordParentCard.props.onClick()
  assert.equal(dismissed, 2)
  assert.equal(opened.at(-1), 's-ord-parent')

  // childOnly mode renders for child session
  assert.equal(scope.AgentIdentity({ sessionId: 's-ord-child', sessions: sessionsApi, childOnly: true })?.props?.className, 'kode-agent-identity is-child-nav')
})

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'

test('headless Chrome: profile card chevron outranks peer link on click, hover has no blue underline or width shift, inline Style A card & Scheme A header hit-test cleanly', { skip: !existsSync(CHROME_PATH) }, async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-dsh-relay-chrome-'))
  const chrome = spawn(CHROME_PATH, [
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
        if (match) {
          clearTimeout(timeout)
          resolve(match[1])
        }
      })
      chrome.on('exit', code => {
        clearTimeout(timeout)
        reject(new Error(`Chrome exited early (${code}): ${stderr}`))
      })
    })

    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)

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

    const css = extractCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-layer-1: #1b1d22;
    --dsw-alias-bg-module-platform: #22252b;
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-secondary: #a9b1bd;
    --dsw-alias-label-tertiary: #727b88;
    --dsw-alias-border-l1: rgba(255,255,255,0.16);
    --dsw-alias-border-l2: rgba(255,255,255,0.09);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-radius-sm: 6px;
    --dsw-radius-lg: 10px;
  }
  body { margin: 0; padding: 16px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 13px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); display: grid; gap: 18px; }
  /* Simulate native DSH SessionPanelRow box */
  .panel-card { width: 296px; padding: 6px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); }
  [data-session-panel-row] { position: relative; display: flex; align-items: center; min-height: 28px; border-radius: 6px; }
  [data-session-panel-row] > [data-row-part=body] { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; padding: 4px 6px; box-sizing: border-box; }
  [data-session-panel-row] [data-row-part=icon] { flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; }
  [data-session-panel-row] [data-row-part=lines] { flex: 1; min-width: 0; }
  .ava { width: 16px; height: 16px; border-radius: 50%; background: #2563eb; color: #fff; font-size: 9px; display: inline-flex; align-items: center; justify-content: center; }
  .chat-col { width: 460px; display: grid; gap: 12px; }
  .header-narrow { width: 340px; display: flex; align-items: center; padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; overflow: hidden; }
  ${css}
</style>
</head>
<body>
  <div class="panel-card" id="panel">
    <div id="comm-row" data-session-panel-row="" data-kode-panel-row="" data-kode-compact="">
      <span data-row-part="body" class="kode-panel-split-body" id="comm-body">
        <span data-row-part="icon">✈</span>
        <span data-row-part="lines" id="comm-lines">
          <button type="button" class="kode-panel-split-toggle" id="comm-toggle" aria-expanded="false">
            <span data-row-part="content">Fix-Wallpaper</span>
          </button>
          <span data-row-part="detail">
            <span class="kode-relay-peer">
              <span class="kode-relay-dir">To</span>
              <button type="button" class="kode-relay-peer-link" id="panel-peer-link">
                <span class="kode-relay-peer-avatar"><span class="ava">D</span></span>
                <span class="kode-relay-peer-name" id="panel-peer-name">DeepSeek 协助助手</span>
              </button>
            </span>
          </span>
        </span>
      </span>
      <span data-row-part="trailing" data-split-chevron="" id="comm-trailing">
        <button type="button" class="kode-panel-split-chevron" id="comm-chevron" aria-expanded="false">
          <svg width="14" height="14" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" stroke="currentColor" fill="none"/></svg>
        </button>
      </span>
    </div>
  </div>

  <div class="chat-col">
    <section class="kode-relay" id="inline-card">
      <div class="kode-relay-toggle" id="inline-toggle">
        <span class="kode-relay-icon">✉</span>
        <span class="kode-relay-title" id="inline-title">汇报：Feat-Relay Child Nav</span>
        <time class="kode-relay-time">14:58</time>
        <button type="button" class="kode-relay-chevron-btn" id="inline-chevron" aria-expanded="false">
          <svg width="12" height="12" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" stroke="currentColor" fill="none"/></svg>
        </button>
        <span class="kode-relay-peer-line">
          <span class="kode-relay-peer-label">From</span>
          <button type="button" class="kode-relay-peer-link is-inline" id="inline-peer-link">
            <span class="kode-relay-peer-avatar"><span class="ava">D</span></span>
            <strong class="kode-relay-peer-name" id="inline-peer-name">Fix-Wallpaper Backend</strong>
            <span class="kode-relay-peer-ext" id="inline-peer-ext">↗</span>
          </button>
        </span>
      </div>
    </section>

    <div class="header-narrow" id="narrow-header">
      <span class="kode-agent-identity is-child-nav" id="child-nav">
        <button type="button" class="kode-parent-crumb" id="parent-crumb">
          <span class="kode-parent-crumb-arrow">←</span>
          <span class="kode-parent-crumb-avatar"><span class="ava">奏</span></span>
          <span class="kode-parent-crumb-name">小奏-Kode 主会话长标题测试</span>
        </button>
        <span class="kode-parent-crumb-sep">/</span>
        <span class="kode-child-self">
          <button type="button" class="kode-session-avatar-button" id="child-avatar-btn"><span class="ava">D</span></button>
          <span class="kode-child-self-name">Fix-Wallpaper 子会话长标题测试</span>
          <span class="kode-child-model-pill">deepseek-v4.1-flash</span>
        </span>
      </span>
    </div>
  </div>

  <script>
    window.__log = { panelToggle: 0, panelJump: 0, inlineToggle: 0, inlineJump: 0, parentBack: 0 };
    const setPanelExpanded = next => {
      document.getElementById('comm-toggle').setAttribute('aria-expanded', String(next));
      document.getElementById('comm-chevron').setAttribute('aria-expanded', String(next));
    };
    const togglePanel = () => {
      window.__log.panelToggle += 1;
      const cur = document.getElementById('comm-chevron').getAttribute('aria-expanded') === 'true';
      setPanelExpanded(!cur);
    };
    document.getElementById('comm-body').addEventListener('click', e => { if (!e.target.closest('button,a')) togglePanel(); });
    document.getElementById('comm-toggle').addEventListener('click', togglePanel);
    document.getElementById('comm-chevron').addEventListener('click', e => { e.stopPropagation(); togglePanel(); });
    document.getElementById('panel-peer-link').addEventListener('click', e => { e.stopPropagation(); window.__log.panelJump += 1; });

    const toggleInline = () => {
      window.__log.inlineToggle += 1;
      const card = document.getElementById('inline-card');
      const open = card.hasAttribute('data-open');
      if (open) card.removeAttribute('data-open'); else card.setAttribute('data-open', '');
      document.getElementById('inline-chevron').setAttribute('aria-expanded', String(!open));
    };
    document.getElementById('inline-toggle').addEventListener('click', e => { if (!e.target.closest('button,a')) toggleInline(); });
    document.getElementById('inline-chevron').addEventListener('click', e => { e.stopPropagation(); toggleInline(); });
    document.getElementById('inline-peer-link').addEventListener('click', e => { e.stopPropagation(); window.__log.inlineJump += 1; });
    document.getElementById('parent-crumb').addEventListener('click', () => { window.__log.parentBack += 1; });
  </script>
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

    // 1. Before hover: trailing chevron is hidden (opacity: 0, pointer-events: none) and zero nested buttons exist anywhere
    const beforeHover = await evalJs(`(() => {
      const trailing = document.getElementById('comm-trailing');
      const peer = document.getElementById('panel-peer-link');
      const row = document.getElementById('comm-row');
      return {
        nestedButtons: document.querySelectorAll('button button').length,
        trailingOpacity: getComputedStyle(trailing).opacity,
        trailingPointer: getComputedStyle(trailing).pointerEvents,
        rowWidth: row.getBoundingClientRect().width,
        peerRect: peer.getBoundingClientRect().toJSON(),
        chevRect: document.getElementById('comm-chevron').getBoundingClientRect().toJSON(),
      };
    })()`)
    assert.equal(beforeHover.nestedButtons, 0, 'zero nested buttons in DOM')
    assert.equal(beforeHover.trailingOpacity, '0', 'unhovered chevron remains hidden')
    assert.equal(beforeHover.trailingPointer, 'none', 'unhovered chevron does not block pointer')

    // 2. Hover over the peer link (middle/left of peer link, outside right 24px chevron zone): verify no blue color, no underline, no layout widening
    const peerMidX = beforeHover.peerRect.left + 26
    const peerMidY = beforeHover.peerRect.top + beforeHover.peerRect.height / 2
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerMidX, y: peerMidY })
    await new Promise(r => setTimeout(r, 180))

    const peerHover = await evalJs(`(() => {
      const trailing = document.getElementById('comm-trailing');
      const peer = document.getElementById('panel-peer-link');
      const peerName = document.getElementById('panel-peer-name');
      const row = document.getElementById('comm-row');
      const hitMid = document.elementFromPoint(${peerMidX}, ${peerMidY});
      const chev = document.getElementById('comm-chevron');
      const cr = chev.getBoundingClientRect();
      const hitChev = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      return {
        rowWidth: row.getBoundingClientRect().width,
        peerWidth: peer.getBoundingClientRect().width,
        trailingOpacity: getComputedStyle(trailing).opacity,
        trailingPointer: getComputedStyle(trailing).pointerEvents,
        peerColor: getComputedStyle(peer).color,
        peerBg: getComputedStyle(peer).backgroundColor,
        nameDecoration: getComputedStyle(peerName).textDecorationLine,
        midHitsPeer: Boolean(hitMid && (hitMid === peer || peer.contains(hitMid))),
        chevHitsChev: Boolean(hitChev && (hitChev === chev || chev.contains(hitChev))),
        chevCenter: { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 },
      };
    })()`)
    assert.equal(peerHover.rowWidth, beforeHover.rowWidth, 'hovering row never widens layout')
    assert.ok(Math.abs(peerHover.peerWidth - beforeHover.peerRect.width) <= 0.5, 'peer link width stays identical on hover')
    assert.equal(peerHover.trailingOpacity, '1', 'chevron reveals on row hover')
    assert.equal(peerHover.trailingPointer, 'auto', 'chevron becomes interactive on row hover')
    assert.notEqual(peerHover.peerColor, 'rgb(61, 111, 245)', 'peer link hover must NOT be #3d6ff5 blue')
    assert.equal(peerHover.nameDecoration, 'none', 'peer link hover must NOT have underline')
    assert.equal(peerHover.midHitsPeer, true, 'middle of peer link hits peer link')
    assert.equal(peerHover.chevHitsChev, true, 'right chevron region hits .kode-panel-split-chevron above peer link')

    // 3. Real click on right chevron area -> MUST expand row (panelToggle=1) and NOT jump (panelJump=0)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: peerHover.chevCenter.x, y: peerHover.chevCenter.y, button: 'left', clickCount: 1 })

    // 4. Real click on middle of peer link -> MUST jump (panelJump=1) and NOT toggle again (panelToggle stays 1)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: peerMidX, y: peerMidY })
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: peerMidX, y: peerMidY, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: peerMidX, y: peerMidY, button: 'left', clickCount: 1 })

    const afterPanelClicks = await evalJs('window.__log')
    assert.equal(afterPanelClicks.panelToggle, 1, 'clicking right chevron expands row')
    assert.equal(afterPanelClicks.panelJump, 1, 'clicking middle of peer link jumps to peer without triggering toggle')

    // 5. Inline RelayCard: hover Style A peer link -> no blue underline, ↗ becomes visible; click jumps without toggling; click title & chevron toggles
    const inlineCoords = await evalJs(`(() => {
      const peer = document.getElementById('inline-peer-link').getBoundingClientRect();
      const title = document.getElementById('inline-title').getBoundingClientRect();
      const chev = document.getElementById('inline-chevron').getBoundingClientRect();
      return {
        peer: { x: peer.left + peer.width / 2, y: peer.top + peer.height / 2 },
        title: { x: title.left + 20, y: title.top + title.height / 2 },
        chev: { x: chev.left + chev.width / 2, y: chev.top + chev.height / 2 },
      };
    })()`)
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: inlineCoords.peer.x, y: inlineCoords.peer.y })
    await new Promise(r => setTimeout(r, 180))
    const inlineHover = await evalJs(`(() => {
      const peer = document.getElementById('inline-peer-link');
      const name = document.getElementById('inline-peer-name');
      const ext = document.getElementById('inline-peer-ext');
      return {
        color: getComputedStyle(peer).color,
        decoration: getComputedStyle(name).textDecorationLine,
        extOpacity: getComputedStyle(ext).opacity,
      };
    })()`)
    assert.notEqual(inlineHover.color, 'rgb(61, 111, 245)')
    assert.equal(inlineHover.decoration, 'none')
    assert.equal(inlineHover.extOpacity, '1', 'inline Style A ↗ arrow fades in on hover')

    for (const pt of [inlineCoords.peer, inlineCoords.title, inlineCoords.chev]) {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt.x, y: pt.y })
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 })
    }
    const afterInlineClicks = await evalJs('window.__log')
    assert.equal(afterInlineClicks.inlineJump, 1, 'clicking inline peer capsule jumps once')
    assert.equal(afterInlineClicks.inlineToggle, 2, 'clicking inline title and chevron button each toggle once')

    // 6. Scheme A narrow header: breadcrumb + child self fit inside 340px header without overflow and pass elementFromPoint
    const headerCheck = await evalJs(`(() => {
      const box = document.getElementById('narrow-header').getBoundingClientRect();
      const nav = document.getElementById('child-nav').getBoundingClientRect();
      const crumb = document.getElementById('parent-crumb');
      const cr = crumb.getBoundingClientRect();
      const hitCrumb = document.elementFromPoint(cr.left + cr.width / 2, cr.top + cr.height / 2);
      const avaBtn = document.getElementById('child-avatar-btn');
      const ar = avaBtn.getBoundingClientRect();
      const hitAva = document.elementFromPoint(ar.left + ar.width / 2, ar.top + ar.height / 2);
      return {
        fits: nav.right <= box.right + 1,
        crumbHit: Boolean(hitCrumb && (hitCrumb === crumb || crumb.contains(hitCrumb))),
        avaHit: Boolean(hitAva && (hitAva === avaBtn || avaBtn.contains(hitAva))),
        crumbCenter: { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2 },
      };
    })()`)
    assert.equal(headerCheck.fits, true, 'Scheme A header truncates gracefully inside 340px narrow header')
    assert.equal(headerCheck.crumbHit, true, 'parent breadcrumb is directly clickable')
    assert.equal(headerCheck.avaHit, true, 'child self avatar button is directly clickable')
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: headerCheck.crumbCenter.x, y: headerCheck.crumbCenter.y, button: 'left', clickCount: 1 })
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: headerCheck.crumbCenter.x, y: headerCheck.crumbCenter.y, button: 'left', clickCount: 1 })
    assert.equal((await evalJs('window.__log')).parentBack, 1, 'clicking Scheme A breadcrumb invokes parent return')
  } finally {
    try { ws?.close() } catch {}
    chrome.kill('SIGKILL')
    await rm(userDataDir, { recursive: true, force: true })
  }
})
