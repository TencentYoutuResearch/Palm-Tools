import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const between = (from, to) => {
  const start = source.indexOf(from)
  assert.ok(start >= 0, `missing start marker: ${from}`)
  const end = to ? source.indexOf(to, start) : source.length
  assert.ok(end > start, `missing end marker: ${to}`)
  return source.slice(start, end)
}
const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v !== null && v !== undefined) })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key
const nodes = tree => {
  const out = []
  const visit = value => {
    if (!value || typeof value !== 'object') return
    out.push(value)
    for (const child of value.children ?? []) visit(child)
  }
  visit(tree)
  return out
}
const text = tree => !tree || typeof tree !== 'object'
  ? (typeof tree === 'string' || typeof tree === 'number' ? String(tree) : '')
  : tree.children.map(text).join('')

function createRulesScope(overrides = {}) {
  const states = []
  const memos = []
  const effects = []
  let stateCursor = 0
  let memoCursor = 0
  let effectCursor = 0
  const storage = new Map()
  const scope = {
    React: { Fragment: 'fragment' },
    h,
    kodeT,
    useState(initial) {
      const idx = stateCursor++
      if (!(idx in states)) states[idx] = typeof initial === 'function' ? initial() : initial
      return [states[idx], value => { states[idx] = typeof value === 'function' ? value(states[idx]) : value }]
    },
    useMemo(fn, deps) {
      const idx = memoCursor++
      const prev = memos[idx]
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        memos[idx] = { value: fn(), deps }
      }
      return memos[idx].value
    },
    useEffect(fn, deps) {
      const idx = effectCursor++
      const prev = effects[idx]
      if (!prev || !deps || deps.some((d, i) => !Object.is(d, prev.deps[i]))) {
        effects[idx] = { deps }
        fn()
      }
    },
    useRef: initial => ({ current: initial }),
    useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
    emptyAvatarSubscribe: () => () => {},
    useAvatarLibrary: () => ({
      loaded: true,
      avatars: [
        { id: 'gallery/opus', name: 'Opus Nebula', background: '/bg/opus.png' },
        { id: 'gallery/astra', name: 'Astra Comet' },
        { id: 'gallery/whale', name: 'DeepSeek Whale' },
      ],
      error: '',
    }),
    avatarSnapshot: {
      avatars: [
        { id: 'gallery/opus', name: 'Opus Nebula' },
        { id: 'gallery/astra', name: 'Astra Comet' },
        { id: 'gallery/whale', name: 'DeepSeek Whale' },
      ],
    },
    AgentAvatar: 'AgentAvatar',
    Button: 'Button',
    KodeSelect: 'KodeSelect',
    Failure: 'Failure',
    FastSwitch: 'FastSwitch',
    SettingsTitle: 'SettingsTitle',
    SettingsTag: 'SettingsTag',
    LoadingStatus: 'LoadingStatus',
    IconSparkleRegular: 'sparkle',
    IconPlusOutlineRegular: 'plus',
    IconChevronDownOutlineRegular: 'chevron',
    IconTrashOutlineRegular: 'trash',
    refreshWorkspaceDirectory: async () => {},
    stores: new Map(),
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, v),
    },
    call: async () => ({ avatarRules: [] }),
    openAvatarDialog: () => {},
    ...overrides,
  }
  const block = between('  const AVATAR_RULE_FAMILY_GROUPS =', '  function lifecycleCatalogId(')
  vm.runInNewContext(block + '\nglobalThis.__avatarRulesExports = { AVATAR_RULE_ALL_FAMILIES }', scope)
  Object.assign(scope, scope.__avatarRulesExports)
  return {
    scope,
    storage,
    resetCursors() { stateCursor = 0; memoCursor = 0; effectCursor = 0 },
  }
}

test('normalizeModelForAvatarRules handles tclaude/tcodex wrappers, brackets, dates and all 20 versionless families', () => {
  const { scope } = createRulesScope()
  const expectedFamilies = [
    'claude', 'claude-opus', 'claude-sonnet', 'claude-haiku',
    'gpt', 'gpt-astra', 'gpt-sol', 'gpt-codex',
    'deepseek', 'deepseek-flash',
    'gemini', 'gemini-neon', 'gemini-hydrogen',
    'glm', 'grok', 'kimi', 'minimax', 'qwen', 'hunyuan', 'doubao',
  ]
  assert.deepEqual(Array.from(scope.AVATAR_RULE_ALL_FAMILIES), expectedFamilies)

  const cases = [
    ['tclaude-opus-4.6[1m]', ['claude', 'claude-opus']],
    ['tclaude-claude-opus-4-6-20251101', ['claude', 'claude-opus']],
    ['us.anthropic.claude-sonnet-4-5(high)', ['claude', 'claude-sonnet']],
    ['anthropic/claude-3.5-haiku-20241022', ['claude', 'claude-haiku']],
    ['tcodex/gpt-6.3-astra[272k]', ['gpt', 'gpt-astra']],
    ['openai/gpt-5.4-sol[reasoning=xhigh]', ['gpt', 'gpt-sol']],
    ['tcodex-codex-mini-latest', ['gpt', 'gpt-codex']],
    ['deepseek/deepseek-v4.2-flash-20260301', ['deepseek', 'deepseek-flash']],
    ['google/gemini-4.5-neon(high)', ['gemini', 'gemini-neon']],
    ['vertex/gemini-3-hydrogen-preview-03-01', ['gemini', 'gemini-hydrogen']],
    ['zhipu/glm-4.7-air', ['glm']],
    ['xai/grok-3-mini', ['grok']],
    ['moonshot/kimi-k2-thinking', ['kimi']],
    ['minimax/minimax-m2.5', ['minimax']],
    ['qwen3-coder-plus', ['qwen']],
    ['tencent/hunyuan-turbos-20250601', ['hunyuan']],
    ['volcengine/doubao-1.5-pro-256k', ['doubao']],
  ]
  for (const [input, required] of cases) {
    const norm = scope.normalizeModelForAvatarRules(input)
    for (const fam of required) {
      assert.ok(norm.families.includes(fam), `${input} should derive ${fam} (got ${JSON.stringify(norm.families)})`)
    }
  }
})

test('resolveAvatarRules enforces top-down priority, strict Agent scope, versionless families, and custom modes', () => {
  const { scope } = createRulesScope()
  const rules = scope.serializeAvatarRules([
    { id: 'r1', enabled: false, agents: ['*'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/disabled' },
    { id: 'r2', enabled: true, agents: ['tcodex'], models: { families: ['gpt-astra'], custom: [] }, avatarId: 'gallery/astra' },
    { id: 'r3', enabled: true, agents: ['*'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/opus' },
    { id: 'r4', enabled: true, agents: ['cursor'], models: { families: [], custom: [{ mode: 'prefix', value: 'kimi-k2' }, 'my-custom'] }, avatarId: 'gallery/kimi' },
    { id: 'r5', enabled: true, agents: ['*'], models: { families: [], custom: [{ mode: 'exact', value: 'exact-only-v1' }] }, avatarId: 'gallery/exact' },
  ])

  const opusHit = scope.resolveAvatarRules(rules, 'tclaude', 'tclaude-opus-4.6[1m]')
  assert.equal(opusHit.winner?.rule.id, 'r3')
  assert.equal(opusHit.winner?.index, 2, 'disabled rule #1 is skipped')

  const tcodexHit = scope.resolveAvatarRules(rules, 'tcodex', 'tcodex/gpt-6.3-astra[272k]')
  assert.equal(tcodexHit.winner?.rule.id, 'r2')
  assert.equal(scope.resolveAvatarRules(rules, 'codex', 'tcodex/gpt-6.3-astra[272k]').winner, null, 'strict agent id mismatch does not hit tcodex-only rule')

  const prefixHit = scope.resolveAvatarRules(rules, 'cursor', 'kimi-k2-thinking')
  assert.equal(prefixHit.winner?.rule.id, 'r4')
  const shorthandHit = scope.resolveAvatarRules(rules, 'cursor', 'org/my-custom-2026')
  assert.equal(shorthandHit.winner?.rule.id, 'r4')

  assert.equal(scope.resolveAvatarRules(rules, 'dsh', 'exact-only-v1').winner?.rule.id, 'r5')
  assert.equal(scope.resolveAvatarRules(rules, 'dsh', 'exact-only-v1-extra').winner, null)
})

test('AvatarDialog ruleMode invokes onPick without writing agent-avatar or session-avatar', async () => {
  let listener
  let stateValue = null
  const apiCalls = []
  const picked = []
  const scope = {
    h,
    useState: initial => [stateValue ?? initial, value => { stateValue = value }],
    useEffect: fn => fn(),
    window: {
      addEventListener: (event, cb) => { if (event === 'kode-avatar-dialog') listener = cb },
      removeEventListener() {},
    },
    Modal: 'Modal',
    AvatarChoices: 'AvatarChoices',
    call: async body => { apiCalls.push(body) },
    projectCall: async body => { apiCalls.push(body) },
    refreshWorkspaceDirectory: async () => {},
    stores: new Map(),
  }
  vm.runInNewContext(between('  function openAvatarDialog(', '  function EditableAgentAvatar('), scope)
  scope.AvatarDialog()
  assert.equal(typeof listener, 'function')

  listener({ detail: { ruleMode: true, ruleId: 'r1', avatarId: 'gallery/opus', onPick: async id => { picked.push(id) } } })
  const modal = scope.AvatarDialog()
  assert.equal(modal.props.open, true)
  assert.equal(modal.props.title, '选择规则头像与背景')
  const choices = nodes(modal).find(n => n.type === 'AvatarChoices')
  assert.equal(choices.props.profile.avatar.id, 'gallery/opus')
  assert.equal(choices.props.sessionId, undefined)
  await choices.props.onChoose('gallery/astra')
  assert.deepEqual(picked, ['gallery/astra'])
  assert.deepEqual(apiCalls, [], 'ruleMode must never call agent-avatar or session-avatar')
  assert.equal(stateValue, null, 'dialog closes after picking')
})

test('AvatarRulesSettings implements Interaction 1: add, expand, dual-dim edit, reorder, reset, live sandbox and API calls', async () => {
  const apiCalls = []
  const dialogOpens = []
  let serverRules = [
    { id: 'r1', enabled: true, agents: ['all'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/opus' },
    { id: 'r2', enabled: true, agents: ['codex'], models: { families: ['gpt-astra'], custom: [] }, avatarId: 'gallery/astra' },
  ]
  const { scope, resetCursors } = createRulesScope({
    call: async (body, _sid, _refresh, host) => {
      apiCalls.push({ body, host })
      if (body.action === 'avatar-rules-get') return { rules: serverRules, avatarRulesVersion: 1 }
      if (body.action === 'avatar-rules-save') { serverRules = body.rules; return { ok: true, rules: serverRules } }
      if (body.action === 'avatar-rules-reset') {
        serverRules = [{ id: 'reset-1', enabled: true, agents: ['all'], models: { families: ['deepseek'], custom: [] }, avatarId: 'gallery/whale' }]
        return { ok: true, rules: serverRules }
      }
      throw new Error('unexpected')
    },
    openAvatarDialog: target => dialogOpens.push(target),
  })
  const profiles = [
    { id: 'claude', name: 'Claude Code', type: 'claude', origin: 'builtin' },
    { id: 'codex', name: 'Codex', type: 'codex', origin: 'builtin' },
    { id: 'tclaude', name: 'TClaude', type: 'custom', origin: 'custom' },
  ]
  const render = () => { resetCursors(); return scope.AvatarRulesSettings({ host: 'local', profiles }) }

  render()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(structuredClone(apiCalls[0]), { body: { action: 'avatar-rules-get' }, host: 'local' })

  const collapsed = render()
  const rows = nodes(collapsed).filter(n => n.props?.className?.includes?.('kode-avatar-rule-row'))
  assert.equal(rows.length, 2)
  assert.equal(nodes(collapsed).filter(n => n.props?.className === 'kode-avatar-rule-drawer').length, 0, 'rules start collapsed')
  // Default sandbox input is tclaude-opus-4.6[1m], which hits r1
  assert.match(rows[0].props.className, /is-hit/)
  assert.match(text(collapsed), /命中第 #1 条规则/)
  assert.doesNotMatch(text(collapsed), /\ball\b/, 'agents: ["all"] renders as 全部 CLI without stray "all" pill')

  // Expand rule #1 inline to verify "all" does not create a synthetic custom "all" agent chip
  const expandButtons = nodes(collapsed).filter(n => n.props?.className === 'kode-avatar-rule-summary')
  expandButtons[0].props.onClick()
  const firstExpanded = render()
  const firstAgentChips = nodes(firstExpanded).filter(n => n.props?.className?.includes?.('kode-rule-pick-chip is-agent'))
  assert.equal(firstAgentChips.some(chip => /\ball\b/i.test(text(chip))), false, 'no synthetic custom "all" agent option')

  // Expand rule #2 inline
  expandButtons[1].props.onClick()
  const expandedTree = render()
  const drawers = nodes(expandedTree).filter(n => n.props?.className === 'kode-avatar-rule-drawer')
  assert.equal(drawers.length, 1, 'accordion opens one inline drawer')

  // Verify all 20 model family chips exist inside the inline drawer
  const familyChips = nodes(drawers[0]).filter(n => n.props?.className?.includes?.('kode-rule-pick-chip is-model'))
  assert.equal(familyChips.length, 20)

  // Click avatar picker button -> triggers ruleMode AvatarDialog
  const pickAvatarBtn = nodes(drawers[0]).find(n => n.type === 'Button' && text(n) === '选择头像与背景')
  pickAvatarBtn.props.onClick()
  assert.equal(dialogOpens.length, 1)
  assert.equal(dialogOpens[0].ruleMode, true)
  assert.equal(dialogOpens[0].avatarId, 'gallery/astra')
  await dialogOpens[0].onPick('gallery/whale')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(apiCalls.at(-1).body.action, 'avatar-rules-save')
  assert.equal(apiCalls.at(-1).body.rules[1].avatarId, 'gallery/whale')

  // Toggle Agent chip (add TClaude to rule #2)
  const tclaudeChip = nodes(render()).find(n => n.props?.className?.includes?.('kode-rule-pick-chip is-agent') && text(n).includes('TClaude'))
  tclaudeChip.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(structuredClone(apiCalls.at(-1).body.rules[1].agents), ['codex', 'tclaude'])

  // Add custom model condition
  const customInput = nodes(render()).find(n => n.props?.['aria-label'] === '自定义模型关键字或 ID')
  customInput.props.onChange({ target: { value: 'kimi-k2' } })
  const addCustomBtn = nodes(render()).find(n => n.type === 'Button' && text(n) === '添加')
  addCustomBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(structuredClone(apiCalls.at(-1).body.rules[1].models.custom), [{ mode: 'contains', value: 'kimi-k2' }])

  // Move rule #2 up to #1
  const moveUpBtns = nodes(render()).filter(n => n.props?.['aria-label'] === '上移规则')
  moveUpBtns[1].props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(apiCalls.at(-1).body.rules[0].id, 'r2')

  // Add a new rule
  const addRuleBtn = nodes(render()).find(n => n.type === 'Button' && text(n).includes('新增规则'))
  addRuleBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(apiCalls.at(-1).body.rules.length, 3)
  assert.deepEqual(structuredClone(apiCalls.at(-1).body.rules[0].agents), ['all'])
  assert.deepEqual(structuredClone(apiCalls.at(-1).body.rules[0].models.families), ['all'])

  // Reset to recommended defaults
  const resetBtn = nodes(render()).find(n => n.type === 'Button' && text(n) === '恢复默认（按模型推荐）')
  resetBtn.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(apiCalls.at(-1).body.action, 'avatar-rules-reset')
  assert.equal(nodes(render()).filter(n => n.props?.className?.includes?.('kode-avatar-rule-row')).length, 1)
})

test('AvatarRulesSettings degrades gracefully to local preview sandbox when host rejects avatar-rules-get', async () => {
  const { scope, storage, resetCursors } = createRulesScope({
    call: async () => { throw new Error('unknown Agent operation') },
  })
  const render = () => { resetCursors(); return scope.AvatarRulesSettings({ host: 'local' }) }
  render()
  await new Promise(resolve => setImmediate(resolve))

  const tree = render()
  assert.match(text(tree), /当前主机服务暂不支持同步头像规则，已切换至本地预览模式/)
  const rows = nodes(tree).filter(n => n.props?.className?.includes?.('kode-avatar-rule-row'))
  assert.ok(rows.length >= 4, 'fallback seeds recommended preview rules')

  // Adding a rule in fallback mode persists locally without throwing
  nodes(tree).find(n => n.type === 'Button' && text(n).includes('新增规则')).props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(storage.has('kode.avatar-rules-preview.v1'))
})

test('PersonalizationSettings preserves global session background display preference controls', () => {
  const updates = []
  const scope = {
    h,
    useState: initial => [initial, () => {}],
    useEffect() {},
    useSyncExternalStore: (_sub, read) => read(),
    useWorkspaceDirectory: () => ({ current: 'local', hosts: [] }),
    useBackgroundPreference: () => ['still', value => updates.push(value)],
    directory: () => ({ subscribe: () => () => {}, getSnapshot: () => ({ data: null, error: '' }), load: async () => {} }),
    AvatarChoices: 'AvatarChoices',
    AvatarChoicesPlaceholder: 'AvatarChoicesPlaceholder',
    Failure: 'Failure',
    saveAvatarChoice: async () => {},
  }
  vm.runInNewContext(between('  function PersonalizationSettings(', '  function AgentIdentity('), scope)
  const tree = scope.PersonalizationSettings({
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    close: () => {},
  })
  const prefGroup = nodes(tree).find(n => n.props?.['aria-label'] === '会话背景展示偏好')
  assert.ok(prefGroup, 'global background preference control is rendered')
  const buttons = nodes(prefGroup).filter(n => n.type === 'button')
  assert.deepEqual(buttons.map(text), ['关闭', '静态', '动态'])
  assert.equal(buttons[1].props['aria-pressed'], true)
  buttons[2].props.onClick()
  assert.deepEqual(updates, ['motion'])
})

test('resolveProfileWithAvatarRules matches builtin-* profiles against agentType without conflating distinct agents', () => {
  const { scope } = createRulesScope()
  const rules = [
    { id: 'r-cursor', enabled: true, agents: ['cursor'], models: { families: ['grok'], custom: [] }, avatarId: 'gallery/Grok娘' },
    { id: 'r-agy', enabled: true, agents: ['antigravity'], models: { families: ['gemini'], custom: [] }, avatarId: 'gallery/Gemini娘' },
    { id: 'r-codex', enabled: true, agents: ['tcodex'], models: { families: ['gpt-astra'], custom: [] }, avatarId: 'gallery/GPT娘' },
  ]
  const avatars = [
    { id: 'gallery/Grok娘', name: 'Grok娘' },
    { id: 'gallery/Gemini娘', name: 'Gemini娘' },
    { id: 'gallery/GPT娘', name: 'GPT娘' },
  ]

  const cursorHit = scope.resolveProfileWithAvatarRules({
    profile: { id: 'builtin-cursor', type: 'cursor', avatar: null },
    agentId: 'builtin-cursor',
    agentType: 'cursor',
    model: 'grok-4.7',
    rules,
    avatars,
  })
  assert.equal(cursorHit.avatar?.id, 'gallery/Grok娘')

  const agyHit = scope.resolveProfileWithAvatarRules({
    profile: { id: 'builtin-antigravity', type: 'antigravity', avatar: null },
    agentId: 'builtin-antigravity',
    agentType: 'antigravity',
    model: 'gemini-4-neon',
    rules,
    avatars,
  })
  assert.equal(agyHit.avatar?.id, 'gallery/Gemini娘')

  const strictMismatch = scope.resolveProfileWithAvatarRules({
    profile: { id: 'codex', type: 'codex', avatar: null },
    agentId: 'codex',
    agentType: 'codex',
    model: 'gpt-6.3-astra[context=272k,reasoning=high,fast=false]',
    rules,
    avatars,
  })
  assert.equal(strictMismatch.avatar, null, 'codex stays distinct from tcodex-only rules')
})
