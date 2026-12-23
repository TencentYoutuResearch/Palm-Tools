/** Inline chat cards (A1 BotProposalCard + B1 DelegationCreateCard) unit & headless Chrome layout tests. */
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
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
  const isBtn = node.type === 'button' || node.type === 'Button'
  if (insideButton && isBtn) return true
  return hasNestedButtons(node.children, insideButton || isBtn)
}

function expand(node) {
  if (!node || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  if (typeof node.type === 'function') return expand(node.type(node.props))
  return { ...node, children: expand(node.children) }
}

function extractCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0)
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

function createStateHooks() {
  const slots = []
  let cursor = 0
  return {
    reset() { cursor = 0 },
    useState(initial) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof initial === 'function' ? initial() : initial
      return [slots[idx], next => { slots[idx] = typeof next === 'function' ? next(slots[idx]) : next }]
    },
    useEffect() {},
    useMemo: fn => fn(),
  }
}

test('A1 BotProposalCard CSS: 100% full width without max-width:380px, @container <=520px grid collapse, distinct chip surface tokens', () => {
  assert.doesNotMatch(stylesSource, /\.kode-bot-proposal\{[^}]*max-width:\s*380px/, '.kode-bot-proposal must not hardcode max-width: 380px')
  assert.match(stylesSource, /\.kode-bot-proposal\{[^}]*width:100%;max-width:100%;[^}]*box-sizing:border-box;[^}]*container-type:inline-size/)
  assert.match(stylesSource, /\.kode-bp-topband\{height:3px;width:100%;background:linear-gradient\(/)
  assert.match(stylesSource, /@container\s*\(max-width:\s*520px\)\{\.kode-bp-grid\{grid-template-columns:minmax\(0,1fr\)\}\}/)
  assert.match(stylesSource, /\.kode-bot-proposal \.kode-bot-skill-chip[^{]*\{[^}]*background:var\(--dsw-alias-bg-surface-l1[^}]*border:\.5px solid var\(--dsw-alias-border-l2\)/)
})

test('B1 DelegationCreateCard CSS: 100% full width, container-type:inline-size, 3px semantic left rail (blue/purple/green/red)', () => {
  assert.match(stylesSource, /\.kode-delegation-card\{[^}]*width:100%;max-width:100%;[^}]*box-sizing:border-box;[^}]*border-left:3px solid var\(--kode-card-accent\);[^}]*container-type:inline-size/)
  assert.match(stylesSource, /\.kode-delegation-card\.is-bot\{border-left-color:var\(--kode-card-bot\)\}/)
  assert.match(stylesSource, /\.kode-delegation-card\.is-done\{border-left-color:var\(--kode-card-ok\)\}/)
  assert.match(stylesSource, /\.kode-delegation-card\.is-error\{border-left-color:var\(--kode-card-err\)/)
})

test('A1 BotProposalCard covers all 6 states, persona expand/collapse, workspaces + legacy default_cwd preview, botHome default_cwd:null, and zero nested buttons', async () => {
  const hooks = createStateHooks()
  const openedChats = []
  const openedPages = []
  const dispatchedEvents = []
  let failConnector = false
  let releaseCreate

  const agents = [
    { backend_key: 'claude', name: 'Claude Code', type: 'claude' },
    { backend_key: 'codex', name: 'Codex', type: 'codex' },
  ]
  const routinesCatalog = [
    { id: 'morning', name: '每日晨间巡检', cron: '30 9 * * 1-5', instructions: '巡检主干' },
  ]
  const scope = {
    h, kodeT, ...hooks,
    React: { Fragment: 'fragment' },
    window: { dispatchEvent: evt => dispatchedEvents.push(evt.type) },
    CustomEvent: class CustomEvent { constructor(type) { this.type = type } },
    BOT_CEILINGS: [
      { value: 'plan', label: '只做计划' },
      { value: 'default', label: '改动前询问' },
      { value: 'acceptEdits', label: '可以改文件' },
      { value: 'bypassPermissions', label: '完全访问' },
    ],
    BOT_BANNER_PRESETS: [{ id: 'preset:aurora', css: 'linear-gradient(120deg,#5865f2,#a855f7)' }],
    toneMeta: id => ({ id: id || 'colleague', label: id === 'direct' ? '干练直接' : '靠谱同事' }),
    ceilingLabel: value => ({ acceptEdits: '可以改文件', default: '改动前询问' })[value] ?? value,
    cronLabel: expr => (expr === '30 9 * * 1-5' ? '每个工作日 09:30' : expr),
    botProfile: bot => ({ type: bot.agent_type || 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    AgentAvatar: 'AgentAvatar',
    BotSkillChips: 'BotSkillChips',
    BotConnectorChips: 'BotConnectorChips',
    Button: 'Button',
    Failure: 'Failure',
    IconLoadingOutlineRegular: 'IconLoading',
    botsSnapshot: { data: { bots: [] } },
    useBots: () => ({ data: { agents, routines: routinesCatalog } }),
    useAvatarLibrary: () => ({ avatars: [] }),
    openBotChat: id => openedChats.push(id),
    openBotsPage: () => openedPages.push(true),
    publishBots() {},
    publishWatches() {},
    watchSpec: draft => draft,
    routineDraft: (r, extra) => ({ ...r, ...extra }),
    watchesCall: async () => ({ watches: [] }),
    botsCall: async body => {
      if (body.action === 'upsert') {
        await new Promise(resolve => { releaseCreate = resolve })
        return { saved_id: 'bot_xiaozou', bots: [{ id: 'bot_xiaozou', name: body.bot.name }] }
      }
      if (body.action === 'connector_upsert' && failConnector) throw new Error('未配置企微凭证')
      if (body.action === 'greet') return { sessionId: 'sess_greet_99' }
      return { bots: [{ id: 'bot_xiaozou', name: '小奏' }] }
    },
  }
  vm.runInNewContext(between('  const BOT_SLUG =', '  // Profile card body shared by'), scope)

  const renderCard = props => { hooks.reset(); return scope.BotProposalCard(props) }

  // 1) Streaming skeleton state
  const streamingCard = renderCard({ code: '{"name":"小奏', streaming: true })
  assert.equal(streamingCard.props.role, 'status')
  assert.match(streamingCard.props.className, /kode-bot-proposal is-loading/)
  assert.ok(collectNodes(streamingCard, n => String(n.props?.className ?? '').includes('kode-bp-skel')).length >= 3, 'streaming renders full-width skeleton bars')
  assert.equal(hasNestedButtons(streamingCard), false)

  // 2) Validation error state
  const invalidCard = renderCard({ code: '{"persona":"missing name"}', streaming: false })
  assert.equal(invalidCard.props.role, 'alert')
  assert.match(invalidCard.props.className, /kode-bot-proposal is-error/)
  assert.ok(collectNodes(invalidCard, n => n.type === 'Failure').length === 1)
  assert.match(textOf(invalidCard), /伙伴预览校验未通过/)

  // 3) Ready state with legacy default_cwd (displayed in workspace cell while bot.default_cwd stays null), persona toggle, agentMissing warning
  const legacyJson = JSON.stringify({
    name: '小奏 · 发布值守',
    tagline: '负责 PR 巡检与发布播报',
    persona: '你是发布值守伙伴小奏。每天检查构建状态并给出精准根因与修复建议，对外消息先起草确认。',
    backend_key: 'missing-remote-agent',
    model: 'claude-opus-4-6',
    tone: 'colleague',
    permission_ceiling: 'acceptEdits',
    outbound: 'draft',
    default_cwd: '/Users/dev/work/kode',
    skills: [{ slug: 'smart-code-review', name: 'smart-code-review' }],
    connectors: [{ type: 'wecom', name: '企业微信 · 研发群' }],
    routines: [{ id: 'morning', wecom_chat_id: '研发群' }],
  })
  const parsedLegacy = scope.botProposal(legacyJson, agents, routinesCatalog)
  assert.equal(parsedLegacy.bot.default_cwd, null, 'botHome contract: bot.default_cwd always stays null')
  assert.deepEqual([...parsedLegacy.workspaces], ['/Users/dev/work/kode'], 'legacy default_cwd is still surfaced for A1 workspace preview')
  assert.equal(parsedLegacy.agentMissing, true)

  let readyCard = renderCard({ code: legacyJson, streaming: false })
  assert.equal(hasNestedButtons(readyCard), false)
  assert.match(textOf(readyCard), /小奏 · 发布值守/)
  assert.match(textOf(readyCard), /~\/work\/kode/, 'legacy default_cwd renders compactly in workspace spec cell')
  assert.match(textOf(readyCard), /日常节奏（1）/)
  assert.match(textOf(readyCard), /对话里选的 Agent 在这台电脑不可用，改用 Claude Code/)

  // Persona starts clamped and toggles expand/collapse
  const personaTextBefore = collectNodes(readyCard, n => String(n.props?.className ?? '').includes('kode-bp-persona-text'))[0]
  assert.match(personaTextBefore.props.className, /is-clamped/)
  const personaToggle = collectNodes(readyCard, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0]
  assert.equal(personaToggle.props['aria-expanded'], false)
  personaToggle.props.onClick()

  readyCard = renderCard({ code: legacyJson, streaming: false })
  const personaTextAfter = collectNodes(readyCard, n => String(n.props?.className ?? '').includes('kode-bp-persona-text'))[0]
  assert.doesNotMatch(personaTextAfter.props.className, /is-clamped/)
  const personaToggleAfter = collectNodes(readyCard, n => n.type === 'button' && n.props?.className === 'kode-bp-text-toggle')[0]
  assert.equal(personaToggleAfter.props['aria-expanded'], true)

  // 4) Working -> Done (full success)
  const readyCode = JSON.stringify({
    name: '小奏',
    backend_key: 'claude',
    workspaces: ['/Users/dev/work/kode'],
    skills: [{ slug: 'review', name: 'Review' }],
  })
  const hooks2 = createStateHooks()
  Object.assign(scope, hooks2)
  const render2 = () => { hooks2.reset(); return scope.BotProposalCard({ code: readyCode, streaming: false }) }
  let card2 = render2()
  const createBtn = collectNodes(card2, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  createBtn.props.onClick()

  card2 = render2()
  assert.match(card2.props.className, /is-working/)
  assert.ok(collectNodes(card2, n => n.props?.className === 'kode-bp-progress').length === 1, 'working state shows progress bar')
  assert.equal(collectNodes(card2, n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.disabled, true)

  releaseCreate()
  await new Promise(r => setTimeout(r, 15))
  card2 = render2()
  assert.match(card2.props.className, /is-done/)
  const openBtn = collectNodes(card2, n => n.type === 'Button' && n.props?.variant === 'primary')[0]
  assert.equal(textOf(openBtn), '已创建 · 打开对话')
  openBtn.props.onClick()
  assert.ok(openedChats.includes('sess_greet_99'))

  // 5) Partial failure state
  failConnector = true
  const partialCode = JSON.stringify({
    name: '小奏告警',
    backend_key: 'claude',
    connectors: [{ type: 'wecom', name: '企微值班' }],
  })
  const hooks3 = createStateHooks()
  Object.assign(scope, hooks3)
  const render3 = () => { hooks3.reset(); return scope.BotProposalCard({ code: partialCode, streaming: false }) }
  collectNodes(render3(), n => n.type === 'Button' && n.props?.variant === 'primary')[0].props.onClick()
  releaseCreate()
  await new Promise(r => setTimeout(r, 15))
  const partialCard = render3()
  assert.match(partialCard.props.className, /is-warn/)
  assert.match(textOf(partialCard), /已创建 · 部分失败/)
  const partialFailureNode = collectNodes(partialCard, n => n.type === 'Failure')[0]
  assert.ok(partialFailureNode && /企微值班/.test(partialFailureNode.props.text))
  const settingsBtn = collectNodes(partialCard, n => n.type === 'Button' && textOf(n) === '伙伴设置')[0]
  assert.ok(settingsBtn)
  settingsBtn.props.onClick()
  assert.equal(openedPages.length, 1)
  assert.ok(dispatchedEvents.includes('kode-bot-profile'))
})

test('B1 MessagingTool kode_sessions_create: role vs bot (child/main), task expand/collapse, receipt, ERR_BOT_UNAVAILABLE, openPeerSession, and zero nested buttons', () => {
  const opened = []
  let expanded = false
  const roster = {
    bots: [
      { id: 'bot-xiaozou', name: '小奏 · 发布值守', avatar: 'gallery/kanade', main_session_id: 's-bot-main', sessions: [{ id: 's-bot-main', kind: 'main' }, { id: 's-bot-child', kind: 'subtask' }] },
    ],
    agents: [],
  }
  const statuses = new Map([
    ['s-role-1', { running: true }],
  ])
  const directory = {
    nodeId: 'local',
    sessions: [
      { address: { node_id: 'local', session_id: 's-role-1' }, title: 'Review-Auth Middleware', agent: 'Claude Code', agent_type: 'claude', model: 'claude-opus-4-6' },
      { address: { node_id: 'local', session_id: 's-bot-child' }, title: 'Design-Inline Cards' },
      { address: { node_id: 'local', session_id: 's-bot-main' }, title: '小奏 · 发布值守' },
    ],
    error: '',
  }
  const local = { byId: { 's-self': { title: '主会话' }, 's-role-1': { title: 'Review-Auth Middleware', running: true } } }
  const scope = {
    h, kodeT, React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useEffect() {},
    useMemo: fn => fn(),
    useState: v => [v, () => {}],
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [{ id: 'local', sessions: [] }] }),
    useBotsData: () => roster,
    useSessionStatuses: () => statuses,
    useSessionCatalog: () => local.byId,
    botOfSession: (r, sid) => r?.bots?.find(b => b.main_session_id === sid || b.sessions?.some(s => s.id === sid)),
    botProfile: bot => ({ type: 'custom', name: bot.name, avatar: bot.avatar ? { id: bot.avatar } : null }),
    useAvatarRules: () => ({ rules: [], loaded: true }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true }),
    AgentAvatar: 'AgentAvatar', BotAvatar: 'BotAvatar', Failure: 'Failure', SessionImages: 'SessionImages',
    MarkdownText: 'MarkdownText', markdownLabels: {}, PanelMarkdown: 'PanelMarkdown', RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane', IconMailReadOutlineRegular: 'mail-read', IconChevronDownOutlineRegular: 'chevron',
    textContent: v => (typeof v === 'string' ? v : ''),
    workspaceDirectoryStore: { getSnapshot: () => ({ current: 'local', hosts: [] }) },
    avatarContext: new Map([['uiWorkspace', { openSession: id => opened.push(id) }]]),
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

  const sessionsApi = { list: { subscribe() {}, getSnapshot: () => local } }
  const makeArgs = map => ({ text: k => (typeof map[k] === 'string' ? map[k] : undefined), value: k => map[k] })
  const makeDisclosure = () => ({ expanded, setExpanded: next => { expanded = next } })

  // 1) Model / Role direct execution (blue rail, running, worktree + host + task toggle + open session)
  const roleBlock = {
    args: makeArgs({
      title: 'Review-Auth Middleware',
      role_id: 'code-review',
      host: 'dev-mac-studio',
      permission_mode: 'plan',
      worktree: { branch: 'feat/auth-audit' },
      task: '审查跨节点鉴权边界并输出按严重程度分级的问题清单。',
    }),
    content: JSON.stringify({
      address: { node_id: 'local', session_id: 's-role-1' },
      title: 'Review-Auth Middleware',
      role_id: 'code-review',
      agent: 'Claude Code',
      model: 'claude-opus-4-6',
      reasoning_effort: 'high',
      workspace: { id: 'ws1', name: 'kode', path: '/work/kode' },
      worktree: { branch: 'feat/auth-audit' },
      status: 'assigned',
      assignment: { id: 'asg-1', status: 'accepted', created_at: Date.now() },
    }),
  }
  let roleCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(roleCard), false, 'B1 role card must have zero nested buttons')
  assert.equal(roleCard.props['data-target-kind'], 'role')
  assert.equal(roleCard.props['data-state'], 'running')
  assert.match(roleCard.props.className, /kode-delegation-card is-role/)
  assert.match(textOf(roleCard), /职责 · code-review/)
  assert.match(textOf(roleCard), /Claude Code · claude-opus-4-6 · high/)
  assert.match(textOf(roleCard), /feat\/auth-audit/)
  assert.match(textOf(roleCard), /dev-mac-studio/)
  assert.match(textOf(roleCard), /只读审查/)

  // Task summary toggle
  const taskParaBefore = collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-dg-task-text'))[0]
  assert.match(taskParaBefore.props.className, /is-clamped/)
  const taskToggle = collectNodes(roleCard, n => n.type === 'button' && n.props?.className === 'kode-dg-text-toggle')[0]
  assert.equal(taskToggle.props['aria-expanded'], false)
  taskToggle.props.onClick()
  roleCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: roleBlock,
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.doesNotMatch(collectNodes(roleCard, n => String(n.props?.className ?? '').includes('kode-dg-task-text'))[0].props.className, /is-clamped/)

  // Direct open button
  const roleOpenBtn = collectNodes(roleCard, n => n.type === 'button' && n.props?.className === 'kode-dg-open-btn')[0]
  assert.ok(roleOpenBtn)
  roleOpenBtn.props.onClick()
  assert.deepEqual(opened, ['s-role-1'])

  // 2) Partner delegation (child mode, completed with receipt from relays)
  expanded = false
  const botChildCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: 'Design-Inline Cards',
        bot_id: 'bot-xiaozou',
        bot_session_mode: 'child',
        task: '完成 A1/B1 内联卡片实现并回归验证。',
      }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-bot-child' },
        title: 'Design-Inline Cards',
        target_kind: 'bot',
        bot_id: 'bot-xiaozou',
        bot_name: '小奏 · 发布值守',
        bot_session_mode: 'child',
        status: 'assigned',
        assignment: { id: 'asg-bot-1', status: 'accepted' },
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
    useProjection: (_name, select) => select({
      relays: [
        { id: 'asg-bot-1', direction: 'sent', answered: true, status: 'accepted' },
        { id: 'rep-bot-1', direction: 'received', replyTo: 'asg-bot-1', content: '状态：完成 — 所有测试通过。' },
      ],
    }),
  }))
  assert.equal(hasNestedButtons(botChildCard), false)
  assert.equal(botChildCard.props['data-target-kind'], 'bot')
  assert.equal(botChildCard.props['data-bot-mode'], 'child')
  assert.equal(botChildCard.props['data-state'], 'done')
  assert.match(botChildCard.props.className, /kode-delegation-card is-done/)
  assert.match(textOf(botChildCard), /伙伴 · 小奏 · 发布值守/)
  assert.match(textOf(botChildCard), /独立子会话/)
  assert.match(textOf(botChildCard), /回执摘要/)
  assert.match(textOf(botChildCard), /状态：完成 — 所有测试通过/)
  const botAvatar = collectNodes(botChildCard, n => n.type === 'AgentAvatar')[0]
  assert.ok(botAvatar && botAvatar.props.profile.avatar.id === 'gallery/kanade')
  assert.equal(botAvatar.props.status, 'done')

  // 3) Partner delegation (main mode, dispatched/queued -> purple rail)
  const botMainCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      args: makeArgs({
        title: '同步发布值班清单',
        bot_id: 'bot-xiaozou',
        bot_session_mode: 'main',
        task: '写入主会话值班记录。',
      }),
      content: JSON.stringify({
        address: { node_id: 'local', session_id: 's-bot-main' },
        title: '同步发布值班清单',
        target_kind: 'bot',
        bot_id: 'bot-xiaozou',
        bot_name: '小奏 · 发布值守',
        bot_session_mode: 'main',
        delivered_to_main: true,
        status: 'delivered',
      }),
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(botMainCard.props['data-target-kind'], 'bot')
  assert.equal(botMainCard.props['data-bot-mode'], 'main')
  assert.match(botMainCard.props.className, /kode-delegation-card is-bot/)
  assert.match(textOf(botMainCard), /主会话排队/)
  assert.match(textOf(botMainCard), /打开主会话/)

  // 4) ERR_BOT_UNAVAILABLE error state (red rail, explicit non-silent-fallback warning)
  const errCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: {
      isError: true,
      args: makeArgs({ title: '设计走查', bot_id: 'bot_deleted', bot_session_mode: 'child', task: '执行设计走查' }),
      content: 'target partner bot_deleted is deleted or unavailable (ERR_BOT_UNAVAILABLE)',
    },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(errCard), false)
  assert.equal(errCard.props['data-state'], 'error')
  assert.match(errCard.props.className, /kode-delegation-card is-error/)
  const alertBox = collectNodes(errCard, n => n.props?.role === 'alert')[0]
  assert.ok(alertBox, 'ERR_BOT_UNAVAILABLE renders role=alert error banner')
  assert.match(textOf(alertBox), /ERR_BOT_UNAVAILABLE/)
  assert.match(textOf(alertBox), /不做静默降级/)

  // 5) Legacy history record missing new fields degrades cleanly without crashing
  const legacyCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_create',
    block: { args: makeArgs({ title: '旧版协作任务' }), content: '{}' },
    phase: 'result',
    useDisclosure: makeDisclosure,
    sessions: sessionsApi,
    sessionId: 's-self',
  }))
  assert.equal(hasNestedButtons(legacyCard), false)
  assert.match(textOf(legacyCard), /旧版协作任务/)
})

test('headless Chrome: A1 & B1 inline cards align 100% right edge with 0px overflow across 880/720/460px in both dark and light themes', async t => {
  const chromePath = resolveChrome()
  if (!chromePath) {
    t.skip('No local Chromium/Chrome binary available')
    return
  }

  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-inline-cards-chrome-'))
  const chrome = spawn(chromePath, [
    ...headlessArgs,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1024,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] })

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
    const pageTarget = targets.find(item => item.type === 'page') ?? targets[0]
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
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 900, deviceScaleFactor: 2, mobile: false })

    const css = extractCss(stylesSource)
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-surface-l1: #ffffff;
    --dsw-alias-bg-module-platform: #f3f6fb;
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.05);
    --dsw-alias-label-primary: #141926;
    --dsw-alias-label-secondary: #4c576e;
    --dsw-alias-label-tertiary: #76829b;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.17);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.105);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.06);
    --dsw-alias-state-business-primary: #3b71e8;
    --dsw-alias-state-success-primary: #1a7f37;
    --dsw-alias-state-warning-primary: #9a6700;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 12px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #131722;
    --dsw-alias-bg-surface-l1: #1f2739;
    --dsw-alias-bg-module-platform: #181e2c;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.06);
    --dsw-alias-label-primary: #eef2f9;
    --dsw-alias-label-secondary: #9ea8be;
    --dsw-alias-label-tertiary: #6e7891;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.16);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.10);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.055);
    --dsw-alias-state-business-primary: #5596ff;
    --dsw-alias-state-success-primary: #3fb950;
    --dsw-alias-state-warning-primary: #e3a830;
    --dsw-alias-state-error-primary: #f85149;
  }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 16px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: -apple-system, BlinkMacSystemFont, sans-serif; font-size: 13px; }
  .chat-col { width: 720px; margin: 0 auto; padding: 0; display: flex; flex-direction: column; gap: 10px; }
  ${css}
</style>
</head>
<body data-ds-dark-theme="true">
  <div class="chat-col" id="chat-col">
    <div class="kode-bot-proposal" id="a1-ready">
      <div class="kode-bp-topband"></div>
      <div class="kode-bp-head">
        <div class="kode-bp-id">
          <span class="kode-bp-avatar-fallback">奏</span>
          <div class="kode-bp-titles">
            <div class="kode-bp-name-row">
              <h3 class="kode-bp-name">小奏 · 发布值守</h3>
              <span class="kode-bp-badge is-bot">待确认</span>
            </div>
            <p class="kode-bp-tagline">负责每日 PR 审查、构建异常巡检与企微值班播报</p>
          </div>
        </div>
        <div class="kode-bp-head-right">
          <span class="kode-bp-tag is-accent">Claude Code</span>
          <span class="kode-bp-tag is-mono">claude-opus-4-6</span>
        </div>
      </div>
      <div class="kode-bp-body">
        <div class="kode-bp-persona-box">
          <div class="kode-bp-persona-head">
            <span class="kode-bp-sec-label">职责与人设</span>
            <button type="button" class="kode-bp-text-toggle" aria-expanded="false">展开完整人设 ▾</button>
          </div>
          <p class="kode-bp-persona-text is-clamped">你是 Kode 仓库的发布值守伙伴小奏。每天检查主干构建与高优先级 PR，遇到失败先定位根因再给出可执行修复建议。</p>
        </div>
        <div class="kode-bp-grid" id="a1-grid">
          <div class="kode-bp-spec-cell">
            <span class="kode-bp-sec-label">工作区与能力</span>
            <div class="kode-bp-kv-row"><span class="kode-bp-kv-icon">📁</span><span class="kode-bp-kv-path">~/data/coding/app/kode</span></div>
            <span class="kode-bot-skill-chips">
              <span class="kode-bot-skill-chip" id="a1-chip">✦ smart-code-review</span>
              <span class="kode-bot-skill-chip">✦ release-checklist</span>
            </span>
          </div>
          <div class="kode-bp-spec-cell">
            <span class="kode-bp-sec-label">日常节奏（1）</span>
            <ul class="kode-bp-routine-list"><li class="kode-bp-routine-item"><div class="kode-bp-routine-main"><strong class="kode-bp-routine-name">每日晨间巡检</strong><span class="kode-bp-routine-meta">工作日 09:30</span></div><span class="kode-bp-tag">启用</span></li></ul>
          </div>
        </div>
      </div>
      <div class="kode-bp-footer kode-bot-proposal-actions">
        <span class="kode-bp-footer-note">想改哪里直接告诉我。</span>
        <div class="kode-bp-footer-actions"><button type="button">创建伙伴并打招呼</button></div>
      </div>
    </div>

    <div class="kode-bot-proposal is-loading" id="a1-loading" role="status">
      <div class="kode-bp-topband"></div>
      <div class="kode-bp-head"><div class="kode-bp-id"><span class="kode-bp-avatar-fallback is-loading">✦</span><div class="kode-bp-titles"><span class="kode-bp-name">正在生成伙伴预览…</span><div class="kode-bp-skel" style="width:68%"></div></div></div></div>
      <div class="kode-bp-body"><div class="kode-bp-skel is-block" style="width:92%"></div></div>
    </div>

    <section class="kode-delegation-card is-role" id="b1-role">
      <div class="kode-dg-head">
        <div class="kode-dg-head-left">
          <span class="kode-dg-avatar-fallback is-role"><span class="kode-dg-avatar-ring is-running"></span>C</span>
          <div class="kode-dg-title-col">
            <div class="kode-dg-title-line"><span class="kode-dg-title">Review-Auth Middleware</span></div>
            <div class="kode-dg-sub-line"><span class="kode-dg-tag is-accent">职责 · code-review</span><span class="kode-dg-tag is-mono">Claude Code · claude-opus-4-6</span></div>
          </div>
        </div>
        <div class="kode-dg-head-right"><span class="kode-dg-badge is-accent">执行中</span><button type="button" class="kode-dg-open-btn">打开会话 ↗</button></div>
      </div>
      <div class="kode-dg-body">
        <div class="kode-dg-meta-strip"><span class="kode-dg-tag">📁 kode</span><span class="kode-dg-tag is-mono">⎇ feat/auth-audit</span><span class="kode-dg-tag">🖥 dev-mac-studio</span></div>
        <div class="kode-dg-task-box"><div class="kode-dg-task-head"><span class="kode-dg-sec-label">委派任务</span><button type="button" class="kode-dg-text-toggle" aria-expanded="false">展开全文 ▾</button></div><p class="kode-dg-task-text is-clamped">审查跨节点鉴权边界并输出按严重程度分级的问题清单。</p></div>
      </div>
    </section>

    <section class="kode-delegation-card is-bot" id="b1-bot">
      <div class="kode-dg-head">
        <div class="kode-dg-head-left">
          <span class="kode-dg-avatar-fallback is-bot"><span class="kode-dg-avatar-ring is-running is-bot"></span>奏</span>
          <div class="kode-dg-title-col">
            <div class="kode-dg-title-line"><span class="kode-dg-title">Design-Inline Cards</span></div>
            <div class="kode-dg-sub-line"><span class="kode-dg-tag is-bot">伙伴 · 小奏</span><span class="kode-dg-tag is-bot">独立子会话</span></div>
          </div>
        </div>
        <div class="kode-dg-head-right"><span class="kode-dg-badge is-bot">执行中</span><button type="button" class="kode-dg-open-btn">打开子会话 ↗</button></div>
      </div>
    </section>

    <section class="kode-delegation-card is-done" id="b1-done">
      <div class="kode-dg-head"><div class="kode-dg-head-left"><span class="kode-dg-title">Completed Task</span></div><div class="kode-dg-head-right"><span class="kode-dg-badge is-ok">✓ 已完成</span></div></div>
      <div class="kode-dg-receipt"><div class="kode-dg-receipt-main"><strong>回执摘要</strong>全部检查通过。</div></div>
    </section>

    <section class="kode-delegation-card is-error" id="b1-error">
      <div class="kode-dg-head"><div class="kode-dg-head-left"><span class="kode-dg-title">Unavailable Partner Task</span></div><div class="kode-dg-head-right"><span class="kode-dg-badge is-err">✕ 伙伴不可用</span></div></div>
      <div class="kode-dg-alert" role="alert"><div class="kode-dg-alert-main"><strong>ERR_BOT_UNAVAILABLE：</strong>原绑定伙伴不可用，派发已中止且不做静默降级。</div></div>
    </section>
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
    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await loaded

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text)
      return res.result.value
    }

    for (const theme of ['dark', 'light']) {
      await evalJs(`(() => {
        if (${JSON.stringify(theme)} === 'dark') document.body.setAttribute('data-ds-dark-theme', 'true');
        else document.body.removeAttribute('data-ds-dark-theme');
      })()`)

      for (const width of [880, 720, 460]) {
        const snap = await evalJs(`(() => {
          const col = document.getElementById('chat-col');
          col.style.width = '${width}px';
          col.offsetHeight;
          const colRect = col.getBoundingClientRect();
          const ids = ['a1-ready', 'a1-loading', 'b1-role', 'b1-bot', 'b1-done', 'b1-error'];
          const cards = ids.map(id => {
            const el = document.getElementById(id);
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              id,
              width: Math.round(r.width * 10) / 10,
              rightDelta: Math.round(Math.abs(r.right - colRect.right) * 10) / 10,
              overflow: Math.max(0, el.scrollWidth - el.clientWidth),
              borderLeftWidth: cs.borderLeftWidth,
              borderLeftColor: cs.borderLeftColor,
              bg: cs.backgroundColor,
            };
          });
          const grid = document.getElementById('a1-grid');
          const gridCols = getComputedStyle(grid).gridTemplateColumns.trim().split(/\\s+/).length;
          const chipBg = getComputedStyle(document.getElementById('a1-chip')).backgroundColor;
          return {
            colWidth: Math.round(colRect.width * 10) / 10,
            docOverflow: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
            nestedButtons: document.querySelectorAll('button button').length,
            gridCols,
            chipBg,
            cards,
          };
        })()`)

        assert.equal(snap.nestedButtons, 0, `${theme}@${width}px: zero nested buttons`)
        assert.equal(snap.docOverflow, 0, `${theme}@${width}px: zero document horizontal overflow`)
        assert.equal(snap.gridCols, width <= 520 ? 1 : 2, `${theme}@${width}px: @container grid columns match breakpoint`)

        const byId = Object.fromEntries(snap.cards.map(c => [c.id, c]))
        for (const card of snap.cards) {
          assert.ok(card.rightDelta <= 1, `${theme}@${width}px ${card.id}: right edge aligns 100% (delta=${card.rightDelta})`)
          assert.ok(Math.abs(card.width - width) <= 1, `${theme}@${width}px ${card.id}: full width (${card.width} vs ${width})`)
          assert.equal(card.overflow, 0, `${theme}@${width}px ${card.id}: zero internal horizontal overflow`)
        }

        // Chip background contrasts with A1 card background
        assert.notEqual(snap.chipBg, byId['a1-ready'].bg, `${theme}@${width}px: skill chip background differs from card background`)

        // B1 3px semantic left rail colors are distinct across role (blue), bot (purple), done (green), error (red)
        for (const id of ['b1-role', 'b1-bot', 'b1-done', 'b1-error']) {
          assert.equal(byId[id].borderLeftWidth, '3px', `${theme}@${width}px ${id}: 3px left rail`)
        }
        const railColors = new Set(['b1-role', 'b1-bot', 'b1-done', 'b1-error'].map(id => byId[id].borderLeftColor))
        assert.equal(railColors.size, 4, `${theme}@${width}px: 4 distinct semantic left rail colors`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    chrome.kill('SIGKILL')
    await rm(userDataDir, { recursive: true, force: true })
  }
})
