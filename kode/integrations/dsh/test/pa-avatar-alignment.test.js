/** PA avatar alignment: drawer AgentIdentity, session avatar resolution, sidebar hint, and BotAvatar all follow PA config. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

function extractSlice(startMarker, endMarker) {
  const start = source.indexOf(startMarker)
  assert.ok(start >= 0, `missing start marker: ${startMarker}`)
  const end = source.indexOf(endMarker, start)
  assert.ok(end > start, `missing end marker: ${endMarker}`)
  return source.slice(start, end)
}

const paBridgeSlice = extractSlice('  function normalizePaSessionId(', '  function buildPaMessageRequest(')
const paIdentitySlice = extractSlice('  function resolvePaIdentity(', '  function buildPaIdentityUpdate(')
const paPartnerSlice = extractSlice('  let pendingPaCommand = null', '  function openPaBoard(')
const resolveAvatarSlice = extractSlice('  function resolveSessionAvatarState(', '  const createGlassBackdrop =')
const agentIdentitySlice = extractSlice('  function AgentIdentity(', '  function SessionIdentitySection(')
const botProfileSlice = extractSlice('  function botProfile(', '  function useBotAvatarStatus(')
const botAvatarSlice = extractSlice('  function BotAvatar(', '  /** The session currently shown')
const sidebarHintSlice = extractSlice('  function resolveSidebarSessionAvatarHint(', '  function seedSidebarSessionWallpaperHint(')

function buildScope({
  paSummary = { state: null, config: null, loaded: true, unavailable: false },
  directory = { current: 'local', hosts: [{ id: 'local', sessions: [] }] },
  roster = { bots: [] },
  data = { currentProfile: { id: 'antigravity', name: 'Antigravity', type: 'antigravity' }, types: { antigravity: { name: 'Antigravity' } } },
  avatarRules = { rules: [{ id: 'r1', agentType: 'antigravity', avatarId: 'gallery/orange' }], loaded: true },
  avatars = [
    { id: 'gallery/fox', name: 'Fox', url: '/api/kode/avatars/media?avatar=gallery%2Ffox&state=idle' },
    { id: 'gallery/night-cat', name: 'Night Cat', url: '/api/kode/avatars/media?avatar=gallery%2Fnight-cat&state=idle' },
    { id: 'gallery/orange', name: 'Orange', url: '/api/kode/avatars/media?avatar=gallery%2Forange&state=idle' },
  ],
  treeLinks = [],
} = {}) {
  let currentPaSummary = paSummary
  const scope = {
    DEFAULT_PA_NAME: 'Kira',
    DEFAULT_PA_AVATAR: null,
    h,
    kodeT,
    React: { Fragment: 'Fragment' },
    AgentAvatar: 'AgentAvatar',
    PaAvatar: function PaAvatarStub() {},
    SessionIdentitySection: 'SessionIdentitySection',
    HandoffAction: 'HandoffAction',
    Tooltip: 'Tooltip',
    Button: 'Button',
    IconEditOutlineRegular: 'IconEdit',
    IconSettingsOutlineRegular: 'IconSettings',
    LoadingStatus: 'LoadingStatus',
    SkeletonBar: 'SkeletonBar',
    avatarSnapshot: { avatars, loaded: true, error: '' },
    transport: { current: 'local' },
    get paSummarySnap() { return currentPaSummary },
    setPaSummary(next) { currentPaSummary = next },
    usePaSummary: () => currentPaSummary,
    useDirectory: () => ({ data }),
    useAvatarStatus: () => 'idle',
    useWorkspaceDirectory: () => directory,
    useBotsData: () => roster,
    useBotAvatarStatus: () => 'idle',
    useAvatarRules: () => avatarRules,
    useAvatarLibrary: () => ({ avatars, loaded: true, error: '' }),
    useSessionTreeLinks: () => treeLinks,
    botOfSession: (r, sid) => r?.bots?.find(b => String(b.main_session_id) === String(sid) || b.sessions?.some(s => String(s.id) === String(sid))),
    catalogBlank: () => false,
    sessionIntentTitle: v => v,
    nonEmptyAvatarId: v => (typeof v === 'string' && v.trim() ? v.trim() : null),
    findAvatarArtwork: (list, id) => list?.find(item => item.id === id),
    avatarObjectForId: (list, id) => list?.find(item => item.id === id) ?? { id },
    resolveProfileWithAvatarRules: ({ profile, agentType, rules, avatars: lib, explicitAvatar }) => {
      if (explicitAvatar) return { ...profile, avatar: explicitAvatar }
      const hit = (rules ?? []).find(r => r.agentType === agentType)
      if (!hit) return profile
      const art = (lib ?? []).find(a => a.id === hit.avatarId) ?? { id: hit.avatarId }
      return { ...profile, avatar: art }
    },
    resolveSessionAvatarId: params => scope.resolveSessionAvatarState(params).avatarId,
    openBotSettings: () => {},
    openAvatarDialog: () => {},
    openPaPage: () => {},
  }
  const keys = Object.keys(scope)
  const code = [
    paBridgeSlice,
    paIdentitySlice,
    paPartnerSlice,
    botProfileSlice,
    botAvatarSlice,
    resolveAvatarSlice,
    agentIdentitySlice,
    sidebarHintSlice,
    'return { resolvePaSessionSubject, resolveSessionAvatarState, AgentIdentity, BotAvatar, resolveSidebarSessionAvatarHint }',
  ].join('\n')
  const fn = new Function('__scope', `with (__scope) {\n${code}\n}`)
  const exported = fn(scope)
  return Object.assign(scope, exported)
}

function findNode(tree, predicate) {
  if (!tree || typeof tree !== 'object') return null
  if (predicate(tree)) return tree
  for (const child of tree.children ?? []) {
    const found = findNode(child, predicate)
    if (found) return found
  }
  return null
}

test('resolvePaSessionSubject matches PA by flag, active runtime id, active_session_id, or kode-pa workspace/cwd, and excludes partners/subagents', () => {
  const scope = buildScope({
    paSummary: {
      state: { name: 'Kira', avatar: 'gallery/fox', pa_state: { active_runtime_session_id: 'rt-pa-1', active_session_id: '42' } },
      config: null,
      loaded: true,
      unavailable: false,
    },
    roster: { bots: [{ id: 'b1', name: 'GameMaster', main_session_id: 'rt-bot-1', avatar: 'gallery/orange' }] },
  })

  assert.equal(scope.resolvePaSessionSubject('rt-pa-1')?.avatar, 'gallery/fox')
  assert.equal(scope.resolvePaSessionSubject('42')?.name, 'Kira')
  assert.equal(scope.resolvePaSessionSubject('s-flag', { catalogById: { 's-flag': { pa_main: true } } })?.avatar, 'gallery/fox')
  assert.equal(scope.resolvePaSessionSubject('s-cwd', { row: { id: 's-cwd', cwd: '/Users/alice/.kode/pa' } })?.avatar, 'gallery/fox')
  assert.equal(scope.resolvePaSessionSubject('s-ws', { row: { id: 's-ws', workspace: 'kode-pa' } })?.avatar, 'gallery/fox')

  // Partner-owned sessions and subagents must never be misclassified as PA
  assert.equal(scope.resolvePaSessionSubject('rt-bot-1', { roster: { bots: [{ id: 'b1', main_session_id: 'rt-bot-1' }] } }), null)
  assert.equal(scope.resolvePaSessionSubject('s-sub', {
    catalogById: { 's-sub': { origin: 'subagent', workspace: 'kode-pa' } },
    row: { id: 's-sub', cwd: '/Users/alice/.kode/pa' },
  }), null)
  assert.equal(scope.resolvePaSessionSubject('s-child', {
    row: { id: 's-child', cwd: '/Users/alice/.kode/pa' },
    treeLinks: [{ parent: 'rt-pa-1', child: 's-child' }],
  }), null)
})

test('resolveSessionAvatarState prioritizes PA avatar over avatarRules and stale session overrides, and respects default null avatar', () => {
  const scope = buildScope()
  const paCustom = { id: 'pa', kind: 'pa', name: 'Kira', avatar: 'gallery/fox' }
  const resCustom = scope.resolveSessionAvatarState({
    sessionId: 'rt-pa-1',
    host: 'local',
    row: { id: 'rt-pa-1', avatar_id: 'gallery/orange', agent: { type: 'antigravity' } },
    data: { currentProfile: { id: 'antigravity', type: 'antigravity' }, sessionAvatarId: 'gallery/orange' },
    pa: paCustom,
    avatarRules: [{ agentType: 'antigravity', avatarId: 'gallery/orange' }],
  })
  assert.equal(resCustom.avatarId, 'gallery/fox')
  assert.equal(resCustom.source, 'pa')
  assert.equal(resCustom.authoritative, true)

  const paDefault = { id: 'pa', kind: 'pa', name: 'Kira', avatar: null }
  const resDefault = scope.resolveSessionAvatarState({
    sessionId: 'rt-pa-1',
    host: 'local',
    row: { id: 'rt-pa-1', agent: { type: 'antigravity' } },
    data: { currentProfile: { id: 'antigravity', type: 'antigravity' } },
    pa: paDefault,
    avatarRules: [{ agentType: 'antigravity', avatarId: 'gallery/orange' }],
  })
  assert.equal(resDefault.avatarId, null)
  assert.equal(resDefault.source, 'pa')
})

test('AgentIdentity drawer header uses PA avatar and name instead of rule avatar, and updates live when PA config changes', () => {
  const scope = buildScope({
    paSummary: {
      state: { name: 'Kira', avatar: 'gallery/fox', pa_state: { active_runtime_session_id: 'rt-pa-1' } },
      config: { name: 'Kira', avatar: 'gallery/fox' },
      loaded: true,
      unavailable: false,
    },
    directory: {
      current: 'local',
      hosts: [{ id: 'local', sessions: [{ id: 'rt-pa-1', title: 'PA Main', cwd: '/Users/alice/.kode/pa', workspace: 'kode-pa', agent: { id: 'antigravity', name: 'Antigravity', type: 'antigravity' } }] }],
    },
  })
  const sessions = { list: { getSnapshot: () => ({ byId: { 'rt-pa-1': { id: 'rt-pa-1', pa_main: true, title: 'PA Main' } } }) } }

  const tree1 = scope.AgentIdentity({ sessionId: 'rt-pa-1', sessions, panel: true })
  const avatar1 = findNode(tree1, n => n.type === 'AgentAvatar')
  assert.ok(avatar1, 'should render AgentAvatar for custom PA avatar')
  assert.equal(avatar1.props.profile.avatar.id, 'gallery/fox')
  assert.equal(avatar1.props.profile.name, 'Kira')
  const titleNode1 = findNode(tree1, n => n.type === 'strong')
  assert.equal(titleNode1.children[0], 'Kira')

  // Live update in PA settings -> new avatar reflected immediately without reload
  scope.setPaSummary({
    state: { name: 'Kira Prime', avatar: 'gallery/night-cat', pa_state: { active_runtime_session_id: 'rt-pa-1' } },
    config: { name: 'Kira Prime', avatar: 'gallery/night-cat' },
    loaded: true,
    unavailable: false,
  })
  const tree2 = scope.AgentIdentity({ sessionId: 'rt-pa-1', sessions, panel: true })
  const avatar2 = findNode(tree2, n => n.type === 'AgentAvatar')
  assert.equal(avatar2.props.profile.avatar.id, 'gallery/night-cat')
  assert.equal(findNode(tree2, n => n.type === 'strong').children[0], 'Kira Prime')

  // Clearing PA avatar falls back to PaAvatar default star orb, never to antigravity rule avatar
  scope.setPaSummary({
    state: { name: 'Kira', avatar: null, pa_state: { active_runtime_session_id: 'rt-pa-1' } },
    config: { name: 'Kira', avatar: null },
    loaded: true,
    unavailable: false,
  })
  const tree3 = scope.AgentIdentity({ sessionId: 'rt-pa-1', sessions, panel: true })
  const paOrb = findNode(tree3, n => n.type === scope.PaAvatar)
  assert.ok(paOrb, 'should render PaAvatar orb when PA uses default avatar')
  assert.equal(findNode(tree3, n => n.type === 'AgentAvatar'), null)
})

test('BotAvatar renders PaAvatar for PA with default avatar, and resolveSidebarSessionAvatarHint uses PA avatar', () => {
  const scope = buildScope({
    paSummary: {
      state: { name: 'Kira', avatar: 'gallery/fox', pa_state: { active_runtime_session_id: 'rt-pa-1' } },
      config: null,
      loaded: true,
      unavailable: false,
    },
  })

  const defaultBotAvatar = scope.BotAvatar({ bot: { id: 'pa', kind: 'pa', name: 'Kira', avatar: null }, size: 24, showStatus: false })
  assert.equal(defaultBotAvatar.type, scope.PaAvatar)

  const customBotAvatar = scope.BotAvatar({ bot: { id: 'pa', kind: 'pa', name: 'Kira', avatar: 'gallery/fox' }, size: 24, showStatus: false })
  assert.equal(customBotAvatar.type, 'AgentAvatar')
  assert.equal(customBotAvatar.props.profile.avatar.id, 'gallery/fox')

  const hint = scope.resolveSidebarSessionAvatarHint({
    hostId: 'local',
    sessionId: 'rt-pa-1',
    row: { id: 'rt-pa-1', cwd: '/Users/alice/.kode/pa', agent: { type: 'antigravity' } },
    avatarRules: [{ agentType: 'antigravity', avatarId: 'gallery/orange' }],
  })
  assert.equal(hint.avatarId, 'gallery/fox')
  assert.equal(hint.source, 'pa')
})
