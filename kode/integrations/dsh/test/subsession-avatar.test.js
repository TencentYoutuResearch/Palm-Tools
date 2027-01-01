/** Profile-card child rows: the Agent's avatar leads, exactly one tag trails. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
// Values built inside the vm context have another realm's prototypes; compare their plain shape.
const plain = value => JSON.parse(JSON.stringify(value))
const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

const panelSlice = source.slice(source.indexOf('  // ── Profile-card child rows'), source.indexOf('  function useSlotEntry('))
/** One context per row: the helpers read their hooks from the context they were evaluated in. */
function panelScope({ directory = { hosts: [] }, roster, statuses = new Map() } = {}) {
  const scope = {
    sessionIntentTitle: value => value,
    h, kodeT, SettingsTag: 'SettingsTag', AgentAvatar: 'AgentAvatar', SessionPanelRow: 'SessionPanelRow',
    useWorkspaceDirectory: () => directory, useBotsData: () => roster, useSessionStatuses: () => statuses,
  }
  vm.runInNewContext(panelSlice, scope)
  return scope
}
const renderRow = (scope, props) => scope.PanelAgentRow(props)
const avatarOf = element => element.props.icon
const tagText = element => { const tag = element.props.detail; return { tone: tag.props.tone, text: tag.children[0] } }

test('a pending prompt outranks running, which outranks the row status; an unread completion is done', () => {
  const { panelAvatarState } = panelScope()
  assert.equal(panelAvatarState('busy', { pending: { kind: 'approval' } }), 'awaiting')
  assert.equal(panelAvatarState('failed', { running: true }), 'running')
  assert.equal(panelAvatarState('failed', { unread: true }), 'failed')
  assert.equal(panelAvatarState('waiting', { unread: true }), 'awaiting')
  assert.equal(panelAvatarState('busy', { unread: true }), 'running')
  assert.equal(panelAvatarState('delegating', { unread: true }), 'delegating')
  assert.equal(panelAvatarState('error'), 'failed')
  assert.equal(panelAvatarState(undefined, { unread: true }), 'done')
  assert.equal(panelAvatarState('completed'), 'done')
  assert.equal(panelAvatarState('cancelled'), 'idle')
  assert.equal(panelAvatarState('unknown-status'), 'idle')
})

test('the Agent type resolves server row, then directory, then roster, then the name, then a monogram', () => {
  const { panelAgentProfile } = panelScope()
  // 1. the server row wins over every other source
  assert.equal(panelAgentProfile({ agent: 'Codex', agent_type: 'antigravity' }, { directoryRow: { agent: { type: 'cursor' } } }).type, 'antigravity')
  // 2. this Host's directory answers when the row has no type
  assert.equal(panelAgentProfile({ agent: '内网排障 Agent' }, { directoryRow: { agent: { type: 'codex' } } }).type, 'codex')
  // 3. the roster matches by profile id, backend key or name
  const agents = [{ profile_id: 'p1', name: 'Team Buddy', type: 'codebuddy', backend_key: 'codebuddy' }]
  assert.equal(panelAgentProfile({ agent_id: 'p1' }, { agents }).type, 'codebuddy')
  assert.equal(panelAgentProfile({ agent: 'Team Buddy' }, { agents }).type, 'codebuddy')
  assert.equal(panelAgentProfile({ agent_id: 'stale', agent: 'Team Buddy' }, { agents }).type, 'codebuddy')
  // 4. a known name token still resolves without any structured source
  for (const [name, type] of [['Codex', 'codex'], ['Claude Code', 'claude'], ['CodeBuddy', 'codebuddy'], ['Cursor', 'cursor'], ['Antigravity', 'antigravity'], ['DeepSeek Harness', 'dsh']]) {
    assert.equal(panelAgentProfile({ agent: name }).type, type, name)
  }
  // 5. an unknown custom Agent wears a two-letter monogram instead of a 404
  const unknown = panelAgentProfile({ agent: '内网排障 Agent' })
  assert.equal(unknown.type, null)
  assert.deepEqual(plain(unknown.profile), { type: 'custom', monogram: '内网' })
  assert.equal(panelAgentProfile({ agent: 'ops-bot' }).profile.monogram, 'OP')
  // A gallery avatar on the directory row rides along with the resolved type.
  assert.deepEqual(plain(panelAgentProfile({}, { directoryRow: { agent: { type: 'codex', avatar: { id: 'gallery/person' } } } }).profile), { avatar: { id: 'gallery/person' }, type: 'codex' })
})

test('the model tag keeps only what tells two models apart; the full id stays in the tooltip', () => {
  const { shortModelLabel } = panelScope()
  assert.equal(shortModelLabel('gpt-5.4'), 'gpt-5.4')
  assert.equal(shortModelLabel('claude-opus-4-6'), 'opus-4.6')
  assert.equal(shortModelLabel('claude-sonnet-4-6-20260514'), 'sonnet-4.6')
  assert.equal(shortModelLabel('claude-4.6-opus[thinking=true]'), 'opus-4.6')
  assert.equal(shortModelLabel('gemini-2.5-pro-preview-06-05'), 'gemini-2.5-pro')
  assert.equal(shortModelLabel('deepseek-reasoner'), 'deepseek-r1')
  assert.equal(shortModelLabel(''), '')
})

test('a profile-card row leads with a compact 18px avatar and carries exactly one tag', () => {
  const scope = panelScope({
    directory: { current: 'local', hosts: [
      { id: 'remote', sessions: [{ id: 's1', agent: { type: 'antigravity' } }] },
      { id: 'local', sessions: [{ id: 's1', agent: { name: 'Codex', type: 'codex' }, running: true }] },
    ] },
  })
  const row = renderRow(scope, { row: { id: 's1', kind: 'subtask', model: 'gpt-5.4', updated_at: Date.now() - 120000 }, title: '修复归档过滤', kind: '子任务' })
  const avatar = avatarOf(row)
  assert.equal(avatar.type, 'AgentAvatar')
  assert.equal(avatar.props.size, 18)
  assert.equal(avatar.props.compact, true)
  assert.equal(avatar.props.status, 'running')
  assert.deepEqual(plain(avatar.props.profile), { type: 'codex' })
  assert.deepEqual(tagText(row), { tone: 'version', text: 'gpt-5.4' })
  // The row never renders an Agent capsule beside the model.
  assert.equal(row.props.detail.children.length, 1)
  assert.equal(row.props.compact, true)
})

test('awaiting and failed swap the model tag for one status tag; idle and done keep the model', () => {
  const base = { id: 's1', kind: 'subtask', model: 'claude-opus-4-6' }
  const awaiting = renderRow(panelScope({ statuses: new Map([['s1', { pendingInteraction: { kind: 'approval' } }]]) }), { row: base, title: 't', kind: '子任务' })
  assert.equal(avatarOf(awaiting).props.status, 'awaiting')
  assert.deepEqual(tagText(awaiting), { tone: 'warning', text: '待确认' })

  const failed = renderRow(panelScope(), { row: { ...base, status: 'failed' }, title: 't', kind: '子任务' })
  assert.equal(avatarOf(failed).props.status, 'failed')
  assert.deepEqual(tagText(failed), { tone: 'error', text: '报错' })

  const done = renderRow(panelScope({ statuses: new Map([['s1', { completionUnread: true }]]) }), { row: base, title: 't', kind: '子任务' })
  assert.equal(avatarOf(done).props.status, 'done')
  assert.deepEqual(tagText(done), { tone: 'version', text: 'opus-4.6' })

  // Without a model the kind is the one tag, never an empty capsule.
  const idle = renderRow(panelScope(), { row: { id: 's1', kind: 'watch' }, title: 't', kind: '关注' })
  assert.equal(avatarOf(idle).props.status, 'idle')
  assert.deepEqual(tagText(idle), { tone: 'kind', text: '关注' })
})

test('the hover tooltip carries the full title, Agent full name with the full model id, kind, state and relative time', () => {
  const scope = panelScope({ directory: { hosts: [{ id: 'local', sessions: [{ id: 's1', agent: { type: 'claudecode' } }] }] } })
  const now = Date.now()
  const row = renderRow(scope, { row: { id: 's1', kind: 'subtask', agent: 'Claude Code', model: 'claude-sonnet-4-6-20260514', updated_at: now - 3 * 3600000 }, title: '每日构建体积与单测巡检', kind: '子任务' })
  assert.deepEqual(plain(row.props.preview), ['每日构建体积与单测巡检', 'Claude Code · claude-sonnet-4-6-20260514', '子任务 · 空闲 · 3 小时前'])
  // The row still uses the native SessionPanelRow tooltip; no second component was added.
  assert.equal(row.type, 'SessionPanelRow')
  assert.equal(scope.panelRelativeTime(now - 30000, now), '刚刚')
  assert.equal(scope.panelRelativeTime(now - 5 * 60000, now), '5 分钟前')
  assert.equal(scope.panelRelativeTime(now - 2 * 86400000, now), '2 天前')
  assert.equal(scope.panelRelativeTime(0, now), '')
})

test('both child sections use the same avatar row, keep their navigation, and fold after three rows', async () => {
  const local = { current: 'local', hosts: [] }
  const child = { id: 'child', kind: 'subtask', status: 'waiting', title: 'Linked session', agent: 'Team Buddy', agent_type: 'codebuddy', model: 'fixture-model', adopted: true }
  const roster = { bots: [{ id: 'owner', main_session_id: 'partner', sessions: [{ id: 'partner' }, child] }] }
  const links = [
    { ...child, child: 'child', parent: 'ordinary' },
    { child: 'grandchild', parent: 'child', kind: 'helper', title: 'Descendant', agent: 'Codex' },
    { child: 'archived', parent: 'ordinary', kind: 'watch', archived: true },
  ]
  const opened = [], releases = [], updated = []
  let dismissed = 0
  const scope = panelScope({ directory: local, roster })
  Object.assign(scope, {
    PanelList: 'PanelList', cardKey: id => id, useSessionCatalog: () => ({ child: { title: 'Catalog title' } }),
    useSessionTreeLinks: () => links,
    botOfSession: (data, id) => data.bots.find(bot => bot.main_session_id === id || bot.sessions.some(row => row.id === id)),
    openPeerSession: id => opened.push(id),
    botsCall: async request => { releases.push(request); return roster },
    publishBots: value => updated.push(value),
  })
  vm.runInNewContext(source.slice(source.indexOf('  function sessionTreeChildLinks('), source.indexOf('  function useLinkedSessions(')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  function useSessionTreeLinks(')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  const sessionRowTitle ='), source.indexOf('  function SessionParentSection(')), scope)
  const props = { dismissOverlay: () => dismissed++ }
  const partner = scope.BotSessionsSection({ ...props, sessionId: 'partner' })
  const ordinary = scope.SessionChildSessionsSection({ ...props, sessionId: 'ordinary' })
  assert.equal(partner.props.visibleLimit, 3)
  assert.equal(ordinary.props.visibleLimit, 3)
  assert.equal(scope.SessionChildSessionsSection({ ...props, sessionId: 'partner' }), null)
  assert.deepEqual(Array.from(ordinary.props.rows, row => row.child), ['child', 'grandchild'])
  const partnerRow = partner.props.renderRow(child)
  const ordinaryRow = ordinary.props.renderRow(ordinary.props.rows[0])
  assert.equal(partnerRow.type, scope.PanelAgentRow)
  assert.equal(ordinaryRow.type, scope.PanelAgentRow)
  const partnerUi = partnerRow.type(partnerRow.props), ordinaryUi = ordinaryRow.type(ordinaryRow.props)
  assert.deepEqual(plain(avatarOf(partnerUi)), plain(avatarOf(ordinaryUi)))
  assert.deepEqual(tagText(ordinaryUi), { tone: 'warning', text: '待确认' })
  assert.equal(ordinaryUi.props.label, 'Catalog title')
  assert.equal(ordinaryUi.props.remove, undefined)
  partnerUi.props.onClick(); ordinaryUi.props.onClick()
  assert.deepEqual(opened, ['child', 'child'])
  assert.equal(dismissed, 2)
  partnerUi.props.remove.onRemove()
  await Promise.resolve()
  assert.deepEqual(plain(releases), [{ action: 'adopt', session: 'child', id: null }])
  assert.equal(updated[0]?.data, roster)
  const nativeRows = source.slice(source.indexOf('  function NativeSubagentRows('), source.indexOf('  function relayKind('))
  assert.match(nativeRows, /icon: childStateDot\(child\)/)
  assert.doesNotMatch(nativeRows, /PanelAgentRow/)
})

test('AgentAvatar marks failed, sizes compact rows in CSS and falls back to a monogram', () => {
  const scope = {
    transport: null, useState: value => [value, () => {}], useEffect() {}, React: { useRef: value => ({ current: value }) },
    useAvatarLibrary: () => ({ avatars: [] }), h, IconAgentPresetOutlineRegular: 'agent-preset', FishLogo: 'fish',
  }
  vm.runInNewContext(source.slice(source.indexOf('  const emptyAvatarStatuses'), source.indexOf('  async function stageAvatarPrompt')), scope)
  for (const status of ['running', 'awaiting', 'done', 'failed', 'delegating']) {
    const avatar = scope.AgentAvatar({ profile: { avatar: { id: 'person' } }, status })
    assert.equal(avatar.props['data-avatar-state'], status)
    assert.equal(avatar.children[1].props.className, 'kode-agent-avatar-face', `${status} rings the face`)
    assert.equal(avatar.children[2].props.className, 'kode-agent-avatar-dot', `${status} carries a corner badge`)
  }
  assert.equal(scope.AgentAvatar({ profile: { avatar: { id: 'person' } }, status: 'idle' }).children[2], false, 'idle stays a plain avatar')
  // Compact rows let CSS own the badge size per state.
  const compact = scope.AgentAvatar({ profile: { type: 'codex' }, status: 'failed', size: 18, compact: true })
  assert.equal(compact.props['data-avatar-compact'], '')
  assert.equal(compact.props.style['--kode-avatar-dot'], undefined)
  assert.equal(scope.AgentAvatar({ profile: { type: 'codex' }, status: 'idle', size: 18 }).props.style['--kode-avatar-dot'], '7px')
  // An unknown Agent renders its monogram on the face instead of a preset glyph.
  const monogram = scope.AgentAvatar({ profile: { type: 'custom', monogram: 'OP' }, status: 'idle', size: 18 })
  assert.equal(monogram.props['data-avatar-artwork'], 'monogram')
  assert.equal(monogram.children[0].children[0].props.className, 'kode-agent-avatar-monogram')
  assert.deepEqual(monogram.children[0].children[0].children, ['OP'])
})

test('compact and failed avatar states are styled: unified 8px dot, fixed face notch, done drops outer ring', () => {
  const css = source.slice(source.indexOf('.kode-agent-avatar-art{position:absolute'), source.indexOf('.kode-status-avatar-body::after'))
  // failed: red ring over a notch, and a red badge whose ! is drawn inside it
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=failed\]\{--kode-avatar-ring:var\(--dsw-alias-state-error-primary,#dc2626\)\}/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=failed\]>\.kode-agent-avatar-face\{[^}]*border-color:var\(--kode-avatar-ring\)/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=failed\]>\.kode-agent-avatar-art\{[^}]*mask:var\(--kode-avatar-notch\)/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=failed\]>\.kode-agent-avatar-dot\{display:grid;place-items:center\}/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=failed\]>\.kode-agent-avatar-dot::after\{[^}]*linear-gradient\(to bottom,#fff/)
  // compact: unified 8px dot at -2.5px, 1.5px/2px art notch, and fixed -2.25px face notch center
  assert.match(css, /\.kode-agent-avatar\[data-avatar-compact\]>\.kode-agent-avatar-face\{inset:-2\.25px\}/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-compact\]\{--kode-avatar-dot:8px;--kode-avatar-dot-off:-2\.5px\}/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-compact\]:not\(\[data-avatar-state=idle\]\)>\.kode-agent-avatar-art\{[^}]*\+ 1\.5px\),#000 calc\(var\(--kode-avatar-dot\) \/ 2 \+ 2px\)/)
  assert.match(css, /\.kode-agent-avatar\[data-avatar-compact\]:is\(\[data-avatar-state=running\],\[data-avatar-state=awaiting\],\[data-avatar-state=failed\]\)>\.kode-agent-avatar-face\{[^}]*- 2\.25px\) calc\(100% - var\(--kode-avatar-dot\) \/ 2 - var\(--kode-avatar-dot-off\) - 2\.25px\)/)
  assert.doesNotMatch(css, /\.kode-agent-avatar\[data-avatar-compact\]\[data-avatar-state=(?:awaiting|failed|done)\]\{--kode-avatar-dot:/)
  // done drops only the outer ring while keeping the unified 8px corner dot
  assert.match(css, /\.kode-agent-avatar\[data-avatar-compact\]\[data-avatar-state=done\]>\.kode-agent-avatar-face\{display:none\}/)
  // awaiting still differs by stroke, not only by colour
  assert.match(css, /\.kode-agent-avatar\[data-avatar-state=awaiting\]>\.kode-agent-avatar-face\{border-style:dashed\}/)
  assert.match(css, /\.kode-agent-avatar-monogram\{[^}]*font-size:7px/)
})

test('AgentAvatar falls back from broken avatar.url to built-in CLI type icon before monogram/preset', () => {
  let stage = 0
  const scope = {
    React: { useRef: () => ({ current: null }) },
    h: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => typeof initial === 'number' && initial === 0 ? [stage, v => { stage = typeof v === 'function' ? v(stage) : v }] : [initial, () => {}],
    useEffect: () => {},
    useSyncExternalStore: (_sub, get) => get(),
    useAvatarLibrary: () => ({ avatars: [] }),
    transport: { path: p => p },
    FishLogo: 'FishLogo',
    IconAgentPresetOutlineRegular: 'PresetIcon',
    avatarContext: null,
  }
  vm.runInNewContext(source.slice(source.indexOf('  const emptyAvatarStatuses'), source.indexOf('  async function stageAvatarPrompt')), scope)
  const profile = { type: 'codebuddy', avatar: { id: 'missing-id', url: '/api/kode/avatars/media?id=missing-id' } }
  const first = scope.AgentAvatar({ profile, status: 'idle', size: 20 })
  assert.equal(first.children[0].children[0].type, 'img')
  assert.equal(first.children[0].children[0].props.src, '/api/kode/avatars/media?id=missing-id')
  // Trigger first onError -> should fall back to built-in type icon instead of PresetIcon
  first.children[0].children[0].props.onError()
  const second = scope.AgentAvatar({ profile, status: 'idle', size: 20 })
  assert.equal(second.children[0].children[0].type, 'img')
  assert.equal(second.children[0].children[0].props.src, '/api/kode/avatars/media?type=codebuddy&state=idle')
  assert.equal(second.props['data-avatar-artwork'], 'icon')
  // Trigger second onError -> should degrade to PresetIcon
  second.children[0].children[0].props.onError()
  const third = scope.AgentAvatar({ profile, status: 'idle', size: 20 })
  assert.equal(third.children[0].children[0].type, 'PresetIcon')
  // Session panel profile only attaches avatar when avatar.id is present
  assert.match(source, /directoryRow\?\.agent\?\.avatar\?\.id \? \{ avatar: directoryRow\.agent\.avatar \} : \{\}/)
})

test('BotSessionsSection, SessionChildSessionsSection and NativeSubagentRows prioritize awaiting -> queue_stalled failed -> running/delegating -> done -> idle & historical failed while preserving in-bucket order', () => {
  const stalledPayload = { since: 100, attempts: 2, error: 'backend timeout' }
  const directory = {
    current: 'local',
    hosts: [{
      id: 'local',
      sessions: [
        { id: 'b-run-dir', running: true },
        { id: 'c-run-dir', running: true },
      ],
    }],
  }
  const statuses = new Map([
    ['b-stale-busy', { running: false, completionUnread: false }],
    ['b-unread-done', { running: false, completionUnread: true }],
    ['b-await-live', { pendingInteraction: { kind: 'approval' } }],
    ['c-unread-done', { completionUnread: true }],
    ['c-await-live', { pendingInteraction: { kind: 'question' } }],
  ])
  const catalog = {
    'b-run-cat': { running: true },
    'c-run-cat': { running: true },
  }
  // Newer idle rows + historical parked/cold failed rows (without queue_stalled) must stay unpinned in updated_at order,
  // while awaiting, actionable queue_stalled failed, running/delegating and unread-done rows sort to the top.
  const botSessions = [
    { id: 'partner', kind: 'main' },
    { id: 'b-idle-1', kind: 'subtask', status: 'idle', title: 'Idle 1', updated_at: 900 },
    { id: 'b-idle-2', kind: 'subtask', status: 'cancelled', title: 'Idle 2', updated_at: 890 },
    { id: 'b-idle-3', kind: 'subtask', status: 'planned', title: 'Idle 3', updated_at: 880 },
    { id: 'b-stale-busy', kind: 'subtask', status: 'busy', title: 'Stale Busy', updated_at: 870 },
    { id: 'b-unread-done', kind: 'subtask', status: 'idle', title: 'Unread Done', updated_at: 760 },
    { id: 'b-completed', kind: 'subtask', status: 'completed', title: 'Completed', updated_at: 750 },
    { id: 'b-delegating', kind: 'subtask', status: 'delegating', title: 'Delegating', updated_at: 660 },
    { id: 'b-run-dir', kind: 'subtask', status: 'idle', title: 'Run Dir', updated_at: 650 },
    { id: 'b-run-cat', kind: 'subtask', status: 'idle', title: 'Run Cat', updated_at: 640 },
    { id: 'b-stalled-1', kind: 'subtask', status: 'failed', queue_stalled: stalledPayload, title: 'Stalled 1', updated_at: 580 },
    { id: 'b-stalled-tree', kind: 'subtask', status: 'idle', title: 'Stalled Via Tree', updated_at: 570 },
    { id: 'b-failed-1', kind: 'subtask', status: 'failed', title: 'Historical Failed 1', updated_at: 550 },
    { id: 'b-failed-2', kind: 'subtask', status: 'error', title: 'Historical Failed 2', updated_at: 540 },
    { id: 'b-failed-3', kind: 'subtask', status: 'failed', title: 'Historical Failed 3', updated_at: 530 },
    { id: 'b-failed-4', kind: 'subtask', status: 'failed', title: 'Historical Failed 4', updated_at: 520 },
    { id: 'b-await-1', kind: 'subtask', status: 'waiting', title: 'Await 1', updated_at: 450 },
    { id: 'b-await-live', kind: 'subtask', status: 'idle', title: 'Await Live', updated_at: 440 },
  ]
  const roster = { bots: [{ id: 'owner', main_session_id: 'partner', sessions: botSessions }] }

  // Nearest 3 direct children are idle; deeper siblings and grandchildren carry active, queue_stalled, historical failed and done states.
  const links = [
    { parent: 'partner', child: 'b-stalled-tree', kind: 'subtask', status: 'failed', queue_stalled: stalledPayload, title: 'Stalled Via Tree' },
    { parent: 'ordinary', child: 'c-idle-1', kind: 'helper', status: 'idle', title: 'Child Idle 1' },
    { parent: 'ordinary', child: 'c-idle-2', kind: 'helper', status: 'idle', title: 'Child Idle 2' },
    { parent: 'ordinary', child: 'c-idle-3', kind: 'helper', status: 'cancelled', title: 'Child Idle 3' },
    { parent: 'ordinary', child: 'c-run-cat', kind: 'helper', status: 'idle', title: 'Child Run Cat' },
    { parent: 'ordinary', child: 'c-done-1', kind: 'helper', status: 'done', title: 'Child Done 1' },
    { parent: 'c-idle-1', child: 'c-delegating', kind: 'helper', status: 'delegating', title: 'Grandchild Delegating' },
    { parent: 'c-idle-1', child: 'c-run-dir', kind: 'helper', status: 'idle', title: 'Grandchild Run Dir' },
    { parent: 'c-idle-2', child: 'c-unread-done', kind: 'helper', status: 'idle', title: 'Grandchild Unread Done' },
    { parent: 'c-idle-2', child: 'c-stalled-1', kind: 'helper', status: 'failed', queue_stalled: stalledPayload, title: 'Grandchild Stalled 1' },
    { parent: 'c-idle-2', child: 'c-stalled-2', kind: 'helper', status: 'idle', queue_stalled: stalledPayload, title: 'Grandchild Stalled 2' },
    { parent: 'c-idle-2', child: 'c-failed-1', kind: 'helper', status: 'failed', title: 'Grandchild Failed 1' },
    { parent: 'c-idle-3', child: 'c-failed-2', kind: 'helper', status: 'error', title: 'Grandchild Failed 2' },
    { parent: 'c-idle-3', child: 'c-failed-3', kind: 'helper', status: 'failed', title: 'Grandchild Failed 3' },
    { parent: 'c-idle-3', child: 'c-failed-4', kind: 'helper', status: 'failed', title: 'Grandchild Failed 4' },
    { parent: 'c-idle-3', child: 'c-await-live', kind: 'helper', status: 'idle', title: 'Grandchild Await Live' },
    { parent: 'c-idle-3', child: 'c-await-2', kind: 'helper', status: 'needs_user', title: 'Grandchild Await 2' },
    { parent: 'c-idle-3', child: 'c-idle-grand', kind: 'helper', status: 'idle', title: 'Grandchild Idle' },
  ]

  const scope = panelScope({ directory, roster, statuses })
  Object.assign(scope, {
    transport: null,
    React: { Fragment: 'fragment' },
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    cardKey: id => id,
    sessionTreeStore: { links },
    useSessionCatalog: () => catalog,
    useSessionTreeLinks: () => links,
    botOfSession: (data, id) => data?.bots?.find(bot => bot.main_session_id === id || bot.sessions.some(row => row.id === id)),
    avatarContext: { get: () => ({ openSession() {} }) },
    IconChevronDownOutlineRegular: 'chevron',
    StateDot: 'StateDot',
    PanelMarkdown: 'PanelMarkdown',
  })
  vm.runInNewContext(source.slice(source.indexOf('  const childStatusLabels ='), source.indexOf('  const deliveryStatusLabels =')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  function PanelList('), source.indexOf('  function relayKind(')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  function sessionTreeChildLinks('), source.indexOf('  function useLinkedSessions(')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  function useSessionTreeLinks(')), scope)
  vm.runInNewContext(source.slice(source.indexOf('  const sessionRowTitle ='), source.indexOf('  function SessionParentSection(')), scope)

  // 1. BotSessionsSection: full priority order + in-bucket updated_at stability + only 7 actionable/active rows uncollapsed while historical failed & done/idle stay folded
  const botSection = scope.BotSessionsSection({ sessionId: 'partner', renderFactorySlot: () => 'fold' })
  assert.equal(botSection.props.visibleLimit, 7)
  assert.deepEqual(Array.from(botSection.props.rows, row => row.id), [
    'b-await-1', 'b-await-live',
    'b-stalled-1', 'b-stalled-tree',
    'b-delegating', 'b-run-dir', 'b-run-cat',
    'b-unread-done', 'b-completed',
    'b-idle-1', 'b-idle-2', 'b-idle-3', 'b-stale-busy',
    'b-failed-1', 'b-failed-2', 'b-failed-3', 'b-failed-4',
  ])
  const collapsedBotList = botSection.type(botSection.props)
  const visibleBotIds = Array.from(collapsedBotList.children[0], el => el.props.key)
  assert.deepEqual(visibleBotIds, [
    'b-await-1', 'b-await-live',
    'b-stalled-1', 'b-stalled-tree',
    'b-delegating', 'b-run-dir', 'b-run-cat',
  ])

  // Even a single unread-done subtask jumps ahead of 3 newer idle subtasks and old historical failed subtasks into the collapsed top-3 view.
  const singleDoneRoster = {
    bots: [{
      id: 'owner',
      main_session_id: 'partner',
      sessions: [
        { id: 'partner', kind: 'main' },
        { id: 'b-idle-1', kind: 'subtask', status: 'idle', updated_at: 900 },
        { id: 'b-idle-2', kind: 'subtask', status: 'idle', updated_at: 890 },
        { id: 'b-idle-3', kind: 'subtask', status: 'idle', updated_at: 880 },
        { id: 'b-old-failed', kind: 'subtask', status: 'failed', updated_at: 200 },
        { id: 'b-unread-done', kind: 'subtask', status: 'idle', updated_at: 100 },
      ],
    }],
  }
  const singleDoneScope = { ...scope, useBotsData: () => singleDoneRoster }
  vm.runInNewContext(source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  function useSessionTreeLinks(')), singleDoneScope)
  const singleDoneList = singleDoneScope.BotSessionsSection({ sessionId: 'partner', renderFactorySlot: () => 'fold' })
  assert.equal(singleDoneList.props.visibleLimit, 3)
  assert.deepEqual(Array.from(singleDoneList.props.rows.slice(0, singleDoneList.props.visibleLimit), row => row.id), ['b-unread-done', 'b-idle-1', 'b-idle-2'])

  // 2. SessionChildSessionsSection: full priority order + nearest-first tree stability + only 7 actionable/active rows uncollapsed while historical failed & done/idle stay folded
  const childSection = scope.SessionChildSessionsSection({ sessionId: 'ordinary', renderFactorySlot: () => 'fold' })
  assert.equal(childSection.props.visibleLimit, 7)
  assert.deepEqual(Array.from(childSection.props.rows, row => row.child), [
    'c-await-live', 'c-await-2',
    'c-stalled-1', 'c-stalled-2',
    'c-run-cat', 'c-delegating', 'c-run-dir',
    'c-done-1', 'c-unread-done',
    'c-idle-1', 'c-idle-2', 'c-idle-3',
    'c-failed-1', 'c-failed-2', 'c-failed-3', 'c-failed-4', 'c-idle-grand',
  ])
  const collapsedChildList = childSection.type(childSection.props)
  const visibleChildIds = Array.from(collapsedChildList.children[0], el => el.props.key)
  assert.deepEqual(visibleChildIds, [
    'c-await-live', 'c-await-2',
    'c-stalled-1', 'c-stalled-2',
    'c-run-cat', 'c-delegating', 'c-run-dir',
  ])

  // Remote host does not leak local statuses/catalog/sessionTreeStore into sortPanelSessionRows.
  const remoteSorted = scope.sortPanelSessionRows(
    [{ id: 'b-idle-1', status: 'idle' }, { id: 'b-stalled-tree', status: 'failed' }, { id: 'b-await-live', status: 'idle' }, { id: 'r-run', status: 'idle' }],
    { directory: { current: 'ssh/remote', hosts: [{ id: 'ssh/remote', sessions: [{ id: 'r-run', running: true }] }] }, statuses, byId: catalog },
  )
  assert.deepEqual(Array.from(remoteSorted, row => row.id), ['r-run', 'b-idle-1', 'b-stalled-tree', 'b-await-live'])

  // Minimal VM slice without useWorkspaceDirectory / useSessionStatuses / useSessionCatalog / panelAvatarState stays safe.
  const minimalScope = {
    h, kodeT, PanelList: 'PanelList', PanelAgentRow: 'PanelAgentRow', panelKindLabels: { subtask: '子任务' },
    cardKey: id => id, useBotsData: () => singleDoneRoster,
    botOfSession: (data, id) => data?.bots?.find(b => b.main_session_id === id),
  }
  vm.runInNewContext(source.slice(source.indexOf('  function BotSessionsSection('), source.indexOf('  function useSessionTreeLinks(')), minimalScope)
  assert.equal(minimalScope.BotSessionsSection({ sessionId: 'partner' }).props.rows.length, 5)

  // 3. NativeSubagentRows: awaiting (0) -> failed (1) -> running (2) -> completed (3) -> others (4), keeping newest-first order per bucket
  const nativeState = {
    'n-await-older': { id: 'n-await-older', name: 'Await Older', status: 'awaiting' },
    'n-fail-older': { id: 'n-fail-older', name: 'Fail Older', status: 'failed' },
    'n-run-older': { id: 'n-run-older', name: 'Run Older', status: 'running' },
    'n-done-older': { id: 'n-done-older', name: 'Done Older', status: 'completed' },
    'n-done-newer': { id: 'n-done-newer', name: 'Done Newer', status: 'completed' },
    'n-run-newer': { id: 'n-run-newer', name: 'Run Newer', status: 'running' },
    'n-fail-newer': { id: 'n-fail-newer', name: 'Fail Newer', status: 'failed' },
    'n-await-newer': { id: 'n-await-newer', name: 'Await Newer', status: 'awaiting' },
    'n-cancelled': { id: 'n-cancelled', name: 'Cancelled', status: 'cancelled' },
    'n-unknown': { id: 'n-unknown', name: 'Unknown', status: 'unknown' },
    'n-idle-newest': { id: 'n-idle-newest', name: 'Idle Newest', status: 'idle' },
  }
  const nativeSection = scope.NativeSubagentRows({
    sessionId: 'ordinary',
    useProjection: key => (key === 'kodeNativeSubagents' ? nativeState : null),
    renderFactorySlot: () => 'fold',
  })
  assert.deepEqual(Array.from(nativeSection.props.rows, row => row.id), [
    'n-await-newer', 'n-await-older',
    'n-fail-newer', 'n-fail-older',
    'n-run-newer', 'n-run-older',
    'n-done-newer', 'n-done-older',
    'n-idle-newest', 'n-unknown', 'n-cancelled',
  ])
  const disclosureTree = nativeSection.type(nativeSection.props)
  const collapsedNativeList = disclosureTree.type(disclosureTree.props)
  assert.deepEqual(Array.from(collapsedNativeList.children[0], el => el.props.key), ['n-await-newer', 'n-await-older', 'n-fail-newer'])
})

test('historical parked/cold failed rows do not pin ahead of running/delegating or blow past 3 rows, while queue_stalled failed pins below awaiting and expands visibleLimit', () => {
  const scope = panelScope()
  const stalled = { since: 200, attempts: 3, error: 'rate limited' }

  // 1. Multiple historical ordinary failed rows + running/delegating:
  //    running/delegating sort ahead of historical failed, visibleLimit stays capped at 3,
  //    and any historical failed row naturally within the first 3 rows still renders the 报错 tag.
  const historyPlusActive = [
    { id: 'hist-fail-1', kind: 'subtask', status: 'failed', model: 'gpt-5.4' },
    { id: 'hist-fail-2', kind: 'subtask', status: 'error', model: 'gpt-5.4' },
    { id: 'hist-fail-3', kind: 'subtask', status: 'failed', model: 'gpt-5.4' },
    { id: 'hist-fail-4', kind: 'subtask', status: 'failed', model: 'gpt-5.4' },
    { id: 'hist-fail-5', kind: 'subtask', status: 'failed', model: 'gpt-5.4' },
    { id: 'live-run', kind: 'subtask', status: 'busy', model: 'gpt-5.4' },
    { id: 'live-delegating', kind: 'subtask', status: 'delegating', model: 'gpt-5.4' },
  ]
  const sorted1 = scope.sortPanelSessionRows(historyPlusActive)
  assert.deepEqual(Array.from(sorted1, row => row.id), [
    'live-run', 'live-delegating',
    'hist-fail-1', 'hist-fail-2', 'hist-fail-3', 'hist-fail-4', 'hist-fail-5',
  ])
  assert.equal(scope.panelSessionVisibleLimit(sorted1), 3, '5 historical failed rows must not breach default visibleLimit=3')
  const thirdVisibleRow = renderRow(scope, { row: sorted1[2], title: 'Recent Failed', kind: '子任务' })
  assert.equal(avatarOf(thirdVisibleRow).props.status, 'failed')
  assert.deepEqual(tagText(thirdVisibleRow), { tone: 'error', text: '报错' })

  // 2. Actionable failed rows carrying queue_stalled still pin ahead of running/delegating and expand visibleLimit > 3.
  const withStalled = [
    ...historyPlusActive,
    { id: 'stalled-row', kind: 'subtask', status: 'failed', queue_stalled: stalled },
    { id: 'stalled-cat', kind: 'subtask', status: 'idle' },
  ]
  const byId = { 'stalled-cat': { queue_stalled: stalled } }
  const sorted2 = scope.sortPanelSessionRows(withStalled, { byId })
  assert.deepEqual(Array.from(sorted2.slice(0, 4), row => row.id), [
    'stalled-row', 'stalled-cat', 'live-run', 'live-delegating',
  ])
  assert.equal(scope.panelSessionVisibleLimit(sorted2, { byId }), 4, '2 queue_stalled + 2 running/delegating expand visibleLimit to 4 while 5 historical failed stay folded')

  // 3. awaiting always takes top priority (rank 0), ahead of queue_stalled failed, running/delegating, done, and historical failed.
  const withAwaiting = [
    ...withStalled,
    { id: 'done-row', kind: 'subtask', status: 'completed' },
    { id: 'await-row', kind: 'subtask', status: 'waiting' },
    { id: 'await-stalled', kind: 'subtask', status: 'failed', queue_stalled: stalled },
  ]
  const statuses = new Map([['await-stalled', { pendingInteraction: { kind: 'approval' } }]])
  const sorted3 = scope.sortPanelSessionRows(withAwaiting, { byId, statuses })
  assert.deepEqual(Array.from(sorted3, row => row.id), [
    'await-row', 'await-stalled',
    'stalled-row', 'stalled-cat',
    'live-run', 'live-delegating',
    'done-row',
    'hist-fail-1', 'hist-fail-2', 'hist-fail-3', 'hist-fail-4', 'hist-fail-5',
  ])
  assert.equal(scope.panelSessionVisibleLimit(sorted3, { byId, statuses }), 6)
})
