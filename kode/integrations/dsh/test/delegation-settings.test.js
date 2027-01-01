import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const fragment = name => readFileSync(new URL('../src/agent-client/' + name + '.js', import.meta.url), 'utf8')
const settings = fragment('settings-page')
const roles = fragment('delegation-settings')
const createElement = (type, props, ...children) => ({ type, props: { ...props, children: children.length === 1 ? children[0] : children }, children })
const kodeT = (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key

test('Agent and role creation use the same native full-width outline control below their list', () => {
  assert.match(settings, /h\(SettingsAddButton,.*?'添加 Agent'\)/)
  assert.match(roles, /h\(SettingsAddButton,\s*\{[\s\S]*?['"]添加职责['"]\s*\)/)
  const scope = { h: createElement, Button: 'native-button', IconPlusOutlineRegular: 'native-plus' }
  vm.runInNewContext(settings.slice(settings.indexOf('  function SettingsAddButton'), settings.indexOf('  function AgentSettingsBody')), scope)
  const onClick = () => {}
  for (const children of ['添加 Agent', '添加职责']) {
    const btn = scope.SettingsAddButton({ children, onClick, disabled: true })
    assert.equal(btn.type, 'native-button')
    assert.equal(btn.props.className, 'kode-agent-add')
    assert.equal(btn.props.variant, 'outline')
    assert.equal(btn.props.onClick, onClick)
    assert.equal(btn.props.disabled, true)
    assert.equal(btn.children[0].type, 'native-plus')
    assert.equal(btn.children[0].props.size, 16)
    assert.equal(btn.children[1], children)
  }
})

test('Agent scans keep each fixed model’s capability result independent', async () => {
  const dir = fragment('agent-directory'), scope = {
    stores: new Map(), transport: { current: 'ssh' }, startupRetryDelays: [],
    API: '/api/kode/agents', parseHostJson: res => res.json(), calls: [],
  }
  scope.fetchHost = async (url, options, host) => {
    scope.calls.push({ url: new URL(url, 'https://example.test'), options, host })
    return { ok: true, json: async () => ({ models: [{ id: scope.calls.at(-1).url.searchParams.get('model_hint') }] }) }
  }
  // Slice through the whole directory factory, including the bounded-cache
  // pruning helper that the LRU stores now call. Anchoring on the following
  // declaration keeps the harness valid when the store's return changes.
  const start = dir.indexOf('  async function call('), end = dir.indexOf('  const catalogBlank')
  assert.ok(start >= 0 && end > start, 'agent-directory.js directory slice')
  vm.runInNewContext(dir.slice(start, end), scope)
  const a = scope.directory(undefined, 'local', true, 'custom-cli', 'model A'), b = scope.directory(undefined, 'local', true, 'custom-cli', 'model/B')
  assert.notEqual(a, b)
  assert.equal(a, scope.directory(undefined, 'local', true, 'custom-cli', 'model A'))
  await a.load()
  await b.load()
  assert.deepEqual(scope.calls.map(({ url, host }) => [url.searchParams.get('profile_id'), url.searchParams.get('model_hint'), host]), [
    ['custom-cli', 'model A', 'local'], ['custom-cli', 'model/B', 'local'],
  ])
  assert.equal(a.getSnapshot().data.models[0].id, 'model A')
  assert.equal(b.getSnapshot().data.models[0].id, 'model/B')
})

function harness() {
  const states = [], effects = []
  let cursor = 0, doc = { revision: 1, roles: [{ id: 'front', name: '前端', description: '开发界面', profileId: 'cli', enabled: true }] }
  const requests = [], models = new Map()
  const profiles = [{ id: 'cli', name: 'CodeBuddy' }, { id: 'custom', name: 'TCodex' }]
  const directory = (_session, host, _config, id, hint) => {
    assert.equal(host, 'local')
    const key = JSON.stringify([id, hint])
    if (!models.has(key)) {
      const data = { profiles, models: [{ id: 'a', reasoningEfforts: [{ id: 'high', label: '高' }] }, { id: 'b', reasoningEfforts: [] }] }
      models.set(key, { subscribe: () => () => {}, getSnapshot: () => ({ data }), load: async () => {} })
    }
    return models.get(key)
  }
  const scope = {
    kodeT, React: { Fragment: 'fragment' }, h: createElement, AbortController, crypto, directory,
    useState: value => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof value === 'function' ? value() : value
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef: value => { const i = cursor++; return states[i] ??= { current: value } },
    useEffect: (fn, deps) => {
      const i = cursor++, old = states[i]
      if (!old || deps.some((value, index) => value !== old[index])) { states[i] = deps; effects.push(fn) }
    },
    useSyncExternalStore: (_sub, get) => get(),
    parseHostJson: res => res.json(), fetchHost: async (path, options, host) => {
      assert.equal(path, '/api/kode/delegation-roles')
      assert.equal(host, 'local')
      requests.push(options)
      const input = options.method === 'POST' && JSON.parse(options.body)
      if (input && input.expectedRevision !== doc.revision) return Response.json({ error: 'revision conflict' }, { status: 409 })
      if (input) doc = { revision: doc.revision + 1, roles: input.roles }
      return Response.json(doc)
    },
  }
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'KodeSelect', 'Switch']) scope[type] = type
  vm.runInNewContext(roles, scope)
  const render = (fn = scope.DelegationSettingsBody, props = {}) => {
    cursor = 0
    const tree = fn(props)
    effects.splice(0).forEach(effect => effect())
    return tree
  }
  return { scope, requests, render, profiles, doc: () => doc, bump() { doc = { ...doc, revision: doc.revision + 1 } } }
}
function nodes(tree) {
  if (Array.isArray(tree)) return tree.flatMap(nodes)
  if (tree && typeof tree === 'object') return [tree, ...nodes(tree.children)]
  return []
}
const settle = () => new Promise(resolve => setImmediate(resolve))

test('role editor stays open during a toggle and save respects the newest switch and revision', async () => {
  const m = harness()
  m.render(); await settle()
  const edit = (tree, label) => nodes(tree).find(node => node.type === 'Button' && node.children.includes(label))
  const editor = tree => nodes(tree).find(node => node.type === m.scope.DelegationRoleEditor)
  edit(m.render(), '编辑').props.onClick()
  let tree = m.render()
  assert.ok(editor(tree))
  const toggle = nodes(tree).find(node => node.type === m.scope.DelegationRoleToggle)
  await toggle.props.onChange(false)
  tree = m.render()
  const open = editor(tree)
  assert.equal(open.props.role.enabled, false)
  await open.props.onSave({ ...open.props.role, enabled: true, name: 'UI' })
  assert.equal(m.doc().roles[0].enabled, false)
  assert.equal(m.doc().roles[0].name, 'UI')
  assert.equal(editor(m.render()), undefined)

  nodes(m.render()).find(n => n.type === 'SettingsAddButton').props.onClick()
  tree = m.render()
  const draft = editor(tree).props.role
  const switches = nodes(tree).filter(n => n.type === m.scope.DelegationRoleToggle)
  assert.equal(switches.length, 2)
  switches[1].props.onChange(false)
  assert.equal(editor(m.render()).props.role.enabled, false)
  await editor(m.render()).props.onSave({ ...draft, enabled: false, name: '新增', description: '集成测试' })
  assert.equal(m.doc().roles.length, 2)
  edit(m.render(), '编辑').props.onClick()
  await editor(m.render()).props.onRemove()
  assert.equal(m.doc().roles.length, 1)
  assert.deepEqual(m.requests.filter(req => req.method === 'POST').map(req => JSON.parse(req.body).expectedRevision), [1, 2, 3, 4])
})

test('a conflicting change stops writes until explicit reload', async () => {
  const m = harness()
  m.render(); await settle(); m.bump()
  const toggle = nodes(m.render()).find(n => n.type === m.scope.DelegationRoleToggle)
  await toggle.props.onChange(false)
  const blocked = nodes(m.render())
  assert.equal(blocked.find(n => n.type === m.scope.DelegationRoleToggle).props.disabled, true)
  assert.match(blocked.find(n => n.type === 'Failure').props.text, /重新加载/)
  blocked.find(n => n.type === 'Button' && n.children.includes('重新加载')).props.onClick()
  await settle()
  assert.equal(nodes(m.render()).find(n => n.type === m.scope.DelegationRoleToggle).props.disabled, false)
  assert.equal(m.requests.filter(req => req.method === 'POST').length, 1)
})

test('editor chooses only the selected Agent’s advertised model and effort and resets dependent values', () => {
  const m = harness(), writes = []
  const props = { profiles: m.profiles, role: { id: 'r', name: '前端', profileId: 'cli', description: '交互', enabled: true, model: 'a', reasoningEffort: 'high' }, onSave: role => writes.push(JSON.parse(JSON.stringify(role))) }
  const view = () => nodes(m.render(m.scope.DelegationRoleEditor, props))
  const trigger = label => view().find(n => n.type === 'button' && n.props['aria-label'] === label && n.props['aria-haspopup'] === 'listbox')
  const effortRadios = () => view().filter(n => n.type === 'button' && n.props.role === 'radio' && 'data-effort' in (n.props || {}))
  assert.equal(effortRadios().find(r => r.props['data-effort'] === 'high').props['aria-checked'], true)
  // Switch model via floating model popover -> model 'b' has no reasoningEfforts
  trigger('模型').props.onClick()
  const modelB = view().find(n => n.type === 'button' && n.props['data-model-id'] === 'b')
  assert.ok(modelB, 'floating model popover lists model b')
  modelB.props.onClick()
  assert.equal(effortRadios().find(r => r.props['data-effort'] === 'high'), undefined)
  assert.equal(effortRadios().find(r => r.props['data-effort'] === '').props.disabled, true)
  // Switch Agent via floating agent popover -> resets model to default
  trigger('Agent').props.onClick()
  const customAgent = view().find(n => n.type === 'button' && n.props['data-agent-id'] === 'custom')
  assert.ok(customAgent, 'floating agent popover lists custom')
  customAgent.props.onClick()
  assert.equal(trigger('模型').props['aria-expanded'], false)
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes, [{ id: 'r', enabled: true, targetKind: 'agent', profileId: 'custom', name: '前端', description: '交互' }])
  assert.equal('fallback' in writes[0], false)
})

test('delegation role rows render value-only tags for Agent, model, and effort without redundant field labels', async () => {
  const m = harness()
  m.render(); await settle()
  let tree = m.render()
  const valueLineTags = t => nodes(nodes(t).find(n => n.props?.className === 'kode-agent-version-line')).filter(n => n.type === 'SettingsTag')
  let tags = valueLineTags(tree)
  assert.deepEqual(tags.map(t => t.children[0]), ['CodeBuddy'])
  const titleTags = nodes(nodes(tree).find(n => n.props?.className === 'kode-delegation-title-group')).filter(n => n.type === 'SettingsTag')
  assert.deepEqual(titleTags.map(t => t.children[0]), ['模型直跑'])

  nodes(tree).find(n => n.type === 'Button' && n.children.includes('编辑')).props.onClick()
  tree = m.render()
  const editor = nodes(tree).find(n => n.type === m.scope.DelegationRoleEditor)
  await editor.props.onSave({ ...editor.props.role, targetKind: 'agent', profileId: 'custom', model: 'a', reasoningEffort: 'high' })
  tree = m.render()
  tags = valueLineTags(tree)
  assert.deepEqual(tags.map(t => t.children[0]), ['TCodex', 'a', 'high'])
  for (const tag of tags) assert.doesNotMatch(String(tag.children[0]), /CLI|模型|推理强度/)
})

test('delegation editor supports Cursor fastCapability, modelConfigOptions and legacy bracketed model ID normalization', async () => {
  const states = [], effects = []
  let cursor = 0
  const profiles = [{ id: 'cursor-cli', name: 'Cursor' }, { id: 'plain-cli', name: 'Codex' }]
  const cursorModels = [
    {
      id: 'grok-4.7',
      name: 'Grok 4.7',
      reasoningEfforts: [{ id: 'high', name: '高' }, { id: 'low', name: '低' }],
      fastCapability: { defaultEnabled: false },
      modelConfigOptions: [
        { id: 'context', name: '上下文窗口', defaultValue: '128k', options: [{ value: '128k', name: '128K' }, { value: '256k', name: '256K' }] },
      ],
    },
    { id: 'plain-model', name: 'Plain', reasoningEfforts: [] },
  ]
  const directory = (_session, _host, _config, id) => ({
    subscribe: () => () => {},
    getSnapshot: () => ({ data: { profiles, models: id === 'cursor-cli' ? cursorModels : [{ id: 'gpt-5', reasoningEfforts: [] }] } }),
    load: async () => {},
  })
  const scope = {
    kodeT, React: { Fragment: 'fragment' }, h: createElement, AbortController, crypto, directory,
    useState: value => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof value === 'function' ? value() : value
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef: value => { const i = cursor++; return states[i] ??= { current: value } },
    useEffect: (fn, deps) => {
      const i = cursor++, old = states[i]
      if (!old || deps.some((value, index) => value !== old[index])) { states[i] = deps; effects.push(fn) }
    },
    useSyncExternalStore: (_sub, get) => get(),
    parseHostJson: res => res.json(),
    fetchHost: async () => Response.json({
      revision: 1,
      roles: [{ id: 'c1', name: '快速审查', description: '检查代码', profileId: 'cursor-cli', enabled: true, model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]' }],
    }),
  }
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'KodeSelect', 'Switch', 'FastSwitch']) scope[type] = type
  vm.runInNewContext(roles, scope)
  const render = (fn, props = {}) => { cursor = 0; const tree = fn(props); effects.splice(0).forEach(effect => effect()); return tree }

  // 1. Legacy bracketed model ID normalizes cleanly in row tags without false warning
  render(scope.DelegationSettingsBody); await settle()
  const listTree = render(scope.DelegationSettingsBody)
  const rowTags = nodes(listTree).filter(n => n.type === 'SettingsTag').map(t => t.children[0])
  assert.ok(rowTags.includes('grok-4.7'))
  assert.ok(rowTags.includes('high'))
  assert.ok(rowTags.includes('Fast'))
  assert.ok(rowTags.includes('256K'))
  assert.ok(!rowTags.includes('需修复'), 'normalized legacy bracketed model ID does not trigger false 需修复 warning')

  // 2. Editor renders segmented reasoningEffort + FastSwitch + modelConfig SelectField, submits them, and resets on model switch
  states.length = 0
  const writes = []
  const props = {
    profiles,
    role: { id: 'c1', name: '快速审查', description: '检查代码', profileId: 'cursor-cli', enabled: true, model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]' },
    onSave: role => writes.push(JSON.parse(JSON.stringify(role))),
  }
  const view = () => nodes(render(scope.DelegationRoleEditor, props))
  const select = label => view().find(n => n.type === 'SelectField' && n.props.label === label)
  const trigger = label => view().find(n => n.type === 'button' && n.props['aria-label'] === label && n.props['aria-haspopup'] === 'listbox')
  const effortRadios = () => view().filter(n => n.type === 'button' && n.props.role === 'radio' && 'data-effort' in (n.props || {}))
  assert.equal(effortRadios().find(r => r.props['data-effort'] === 'high').props['aria-checked'], true)
  assert.equal(select('上下文窗口').props.value, '256k')
  const fastSwitch = view().find(n => n.type === 'FastSwitch')
  assert.ok(fastSwitch)
  assert.equal(fastSwitch.props.checked, true)
  assert.equal(fastSwitch.props.disabled, false)
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[0], {
    id: 'c1', enabled: true, targetKind: 'agent', profileId: 'cursor-cli', name: '快速审查', description: '检查代码',
    model: 'grok-4.7', reasoningEffort: 'high', fast: true, modelConfig: { context: '256k' },
  })
  // Switching to a model without fast/modelConfig clears dependent values via floating model popover
  trigger('模型').props.onClick()
  view().find(n => n.type === 'button' && n.props['data-model-id'] === 'plain-model').props.onClick()
  assert.equal(view().find(n => n.type === 'FastSwitch').props.disabled, true)
  assert.equal(select('上下文窗口'), undefined)
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[1], {
    id: 'c1', enabled: true, targetKind: 'agent', profileId: 'cursor-cli', name: '快速审查', description: '检查代码',
    model: 'plain-model',
  })
})

test('delegation role rows and editor header render 32px AgentAvatar matched by global avatarRules with native fallback', async () => {
  const states = [], effects = []
  let cursor = 0
  const profiles = [
    { id: 'claude', name: 'Claude Code', type: 'claude' },
    { id: 'tcodex', name: 'TCodex', type: 'codex' },
  ]
  const avatarRules = [
    { id: 'r-opus', enabled: true, agents: ['*'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/opus-nebula' },
  ]
  const avatars = [{ id: 'gallery/opus-nebula', name: 'Opus Nebula', url: '/avatars/opus.png' }]
  const directory = () => ({
    subscribe: () => () => {},
    getSnapshot: () => ({ data: { profiles, models: [{ id: 'tclaude-opus-4.6[1m]', reasoningEfforts: [] }, { id: 'gpt-5.4-sol', reasoningEfforts: [] }] } }),
    load: async () => {},
  })
  const scope = {
    kodeT, React: { Fragment: 'fragment' }, h: createElement, AbortController, crypto, directory,
    useState: value => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof value === 'function' ? value() : value
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef: value => { const i = cursor++; return states[i] ??= { current: value } },
    useEffect: (fn, deps) => {
      const i = cursor++, old = states[i]
      if (!old || deps.some((value, index) => value !== old[index])) { states[i] = deps; effects.push(fn) }
    },
    useSyncExternalStore: (_sub, get) => get(),
    useAvatarRules: () => ({ rules: avatarRules, loaded: true }),
    useAvatarLibrary: () => ({ loaded: true, avatars }),
    useBotsData: () => ({ bots: [], agents: [] }),
    resolveProfileWithAvatarRules: ({ profile, model, rules, avatars: lib }) => {
      const hit = (rules || []).find(r => r.enabled && String(model || '').includes('opus'))
      return { ...profile, avatar: hit ? lib.find(a => a.id === hit.avatarId) : null }
    },
    AgentAvatar: 'AgentAvatar',
    parseHostJson: res => res.json(),
    fetchHost: async () => Response.json({
      revision: 1,
      roles: [
        { id: 'r1', name: '架构评审', description: '深度分析', profileId: 'claude', model: 'tclaude-opus-4.6[1m]', enabled: true },
        { id: 'r2', name: '构建脚本', description: '执行构建', profileId: 'tcodex', model: 'gpt-5.4-sol', enabled: true },
      ],
    }),
  }
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'KodeSelect', 'Switch', 'FastSwitch']) scope[type] = type
  vm.runInNewContext(roles, scope)
  const render = (fn, props = {}) => { cursor = 0; const tree = fn(props); effects.splice(0).forEach(effect => effect()); return tree }

  render(scope.DelegationSettingsBody); await settle()
  const listTree = render(scope.DelegationSettingsBody)
  const rowHeads = nodes(listTree).filter(n => n.props?.className?.includes('kode-delegation-header-row'))
  assert.equal(rowHeads.length, 2)
  const titleGroups = nodes(listTree).filter(n => n.props?.className === 'kode-delegation-title-group')
  assert.equal(titleGroups.length, 2)
  assert.ok(titleGroups[0].children[0].props.className.includes('kode-delegation-avatar--inline'), 'inline avatar sits in title row left of role name')
  assert.equal(titleGroups[0].children[1].props.className, 'kode-agent-name')
  assert.equal(titleGroups[0].children[2].props.className, 'kode-delegation-avatar-pill')
  assert.equal(titleGroups[0].children[2].children[0], 'Opus Nebula')
  assert.equal(titleGroups[1].children.filter(n => n?.props?.className === 'kode-delegation-avatar-pill').length, 0, 'unmatched role omits matched avatar pill')
  assert.equal(titleGroups[1].children.find(n => n?.type === 'SettingsTag')?.children[0], '模型直跑')
  const identities = nodes(listTree).filter(n => n.props?.className?.includes('kode-delegation-identity'))
  assert.equal(identities.length, 2)
  assert.equal(nodes(identities[0]).find(n => n.type === 'AgentAvatar'), undefined, 'full-width identity block stays clean below header')
  const rowAvatars = nodes(listTree).filter(n => n.type === 'AgentAvatar')
  assert.equal(rowAvatars.length, 2)
  assert.equal(rowAvatars[0].props.size, 24)
  assert.equal(rowAvatars[0].props.profile.avatar.id, 'gallery/opus-nebula', 'role matching opus rule shows gallery avatar')
  assert.equal(rowAvatars[1].props.size, 24)
  assert.equal(rowAvatars[1].props.profile.avatar, null, 'unmatched role falls back to native CLI avatar')
  assert.equal(rowAvatars[1].props.profile.type, 'codex')

  states.length = 0
  const editorTree = render(scope.DelegationRoleEditor, {
    profiles,
    role: { id: 'r1', name: '架构评审', description: '深度分析', profileId: 'claude', model: 'tclaude-opus-4.6[1m]', enabled: true },
    onSave: () => {},
  })
  const preview = nodes(editorTree).find(n => n.props?.className === 'kode-delegation-editor-preview')
  assert.ok(preview, 'editor header shows live avatar preview')
  const previewAvatar = nodes(preview).find(n => n.type === 'AgentAvatar')
  assert.equal(previewAvatar.props.size, 32)
  assert.equal(previewAvatar.props.profile.avatar.id, 'gallery/opus-nebula')
})

function textOf(node) {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node && typeof node === 'object') return (node.children ?? []).map(textOf).join('')
  return ''
}

function buildBotUiHarness({ profiles, modelsByProfile, bots, botsLoaded = true, currentBotId = null } = {}) {
  const states = []
  const effects = []
  const cleanups = []
  const docListeners = new Map()
  let cursor = 0
  const profileList = profiles ?? [
    { id: 'builtin-codex', name: 'Codex', type: 'codex', defaultModel: 'gpt-5.3-codex' },
    { id: 'builtin-claude', name: 'Claude Code', type: 'claude', defaultModel: 'claude-sonnet-4-6' },
  ]
  const defaultModels = {
    'builtin-codex': [
      { id: 'gpt-5.3-codex', name: 'gpt-5.3-codex', contextWindow: 400000, reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'medium', name: 'medium' }, { id: 'high', name: 'high' }], fastCapability: { defaultEnabled: false } },
    ],
    'builtin-claude': [
      { id: 'claude-sonnet-4-6', name: 'claude-sonnet-4-6', contextWindow: 200000, reasoningEfforts: [{ id: 'low', name: 'low' }, { id: 'high', name: 'high' }], fastCapability: { defaultEnabled: true } },
    ],
  }
  const directory = (_session, _host, _config, profileId) => ({
    subscribe: () => () => {},
    getSnapshot: () => ({
      data: {
        profiles: profileList,
        models: (modelsByProfile ?? defaultModels)[profileId] ?? [],
      },
    }),
    load: async () => {},
  })
  const document = {
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, new Set())
      docListeners.get(name).add(fn)
    },
    removeEventListener(name, fn) {
      docListeners.get(name)?.delete(fn)
    },
    dispatch(name, event) {
      for (const fn of [...(docListeners.get(name) ?? [])]) fn(event)
    },
  }
  const scope = {
    kodeT,
    React: { Fragment: 'fragment' },
    h: createElement,
    AbortController,
    crypto,
    directory,
    document,
    useBotsData: () => (botsLoaded ? { bots: bots ?? [] } : null),
    useState: value => {
      const i = cursor++
      if (!(i in states)) states[i] = typeof value === 'function' ? value() : value
      return [states[i], next => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useRef: value => { const i = cursor++; return states[i] ??= { current: value } },
    useEffect: (fn, deps) => {
      const i = cursor++
      const old = states[i]
      if (!old || deps.some((value, index) => value !== old[index])) {
        states[i] = deps
        effects.push(() => {
          cleanups[i]?.()
          cleanups[i] = fn() || undefined
        })
      }
    },
    useSyncExternalStore: (_sub, get) => get(),
    parseHostJson: res => res.json(),
    fetchHost: async () => Response.json({ revision: 1, roles: [] }),
    AgentAvatar: 'AgentAvatar',
    BotAvatar: 'BotAvatar',
    FastSwitch: 'FastSwitch',
  }
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'KodeSelect', 'Switch']) scope[type] = type
  vm.runInNewContext(roles, scope)
  const render = (fn, props = {}) => {
    cursor = 0
    const tree = fn(props)
    effects.splice(0).forEach(effect => effect())
    return tree
  }
  return { scope, render, document, profiles: profileList, currentBotId }
}

test('delegation editor enforces finalized field order, zero fallback, and 0px floating popover CSS/behavior', () => {
  const styles = readSection('styles.js')
  assert.match(styles, /\.kode-del-floating-popover\{[^}]*position:absolute;[^}]*z-index:65/)
  assert.match(styles, /\.kode-del-list-card,[^}]*\.kode-del-editor\{overflow:visible\}/)
  assert.doesNotMatch(roles, /out\.fallback|draft\.fallback|回退降级/, 'delegation-settings.js must not configure or emit fallback')

  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6', workspaces: ['/srv/kode'], skills: ['ui-audit', 'playwright'] },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex', skills: ['smart-code-review'] },
  ]
  const h = buildBotUiHarness({ bots })
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    role: { id: 'design-review', name: 'UI 交互设计与走查', description: '输出交互稿', targetKind: 'bot', botId: 'bot_design', botSessionMode: 'child', enabled: true },
    onSave: () => {},
    onCancel: () => {},
  }
  const tree = h.render(h.scope.DelegationRoleEditor, props)
  const form = nodes(tree).find(n => n.type === 'form')
  const sections = form.children.filter(Boolean)
  // Exact order: 0 preview -> 1 name -> 2 description -> 3 targetKind switch -> 4 mutually exclusive panel -> 5 collapsible governance -> 6 footer
  assert.equal(sections[0].props.className, 'kode-delegation-editor-preview')
  assert.ok(textOf(sections[1]).includes('职责名称'))
  assert.ok(textOf(sections[2]).includes('职责描述'))
  assert.ok(textOf(sections[3]).includes('执行目标'))
  assert.equal(sections[4].props['data-panel'], 'bot')
  assert.equal(sections[5].type, 'details')
  assert.ok(textOf(sections[5]).includes('权限与嵌套上限（高级治理 · 可选）'))
  assert.equal(sections[6].props.className, 'kode-settings-footer')
  assert.ok(!textOf(tree).toLowerCase().includes('fallback'))

  // Floating partner popover: opens on click, filters via search, closes on Escape & outside mousedown & selection
  const findTrigger = (t, label) => nodes(t).find(n => n.type === 'button' && n.props['aria-label'] === label && n.props['aria-haspopup'] === 'listbox')
  assert.equal(findTrigger(tree, '选择伙伴').props['aria-expanded'], false)
  findTrigger(tree, '选择伙伴').props.onClick()
  let openTree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(findTrigger(openTree, '选择伙伴').props['aria-expanded'], true)
  const botPopover = nodes(openTree).find(n => n.props?.['data-popover-panel'] === 'bot')
  assert.ok(botPopover && botPopover.props.className.includes('kode-del-floating-popover'))
  // Search filters partners
  const searchInput = nodes(botPopover).find(n => n.type === 'input' && n.props['aria-label'] === '搜索伙伴')
  searchInput.props.onChange({ target: { value: '深思' } })
  openTree = h.render(h.scope.DelegationRoleEditor, props)
  const opts = nodes(openTree).filter(n => n.type === 'button' && n.props.role === 'option')
  assert.deepEqual(opts.map(o => o.props['data-bot-id']), ['bot_review'])
  // Escape closes popover
  h.document.dispatch('keydown', { key: 'Escape', stopPropagation() {} })
  let closedTree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(findTrigger(closedTree, '选择伙伴').props['aria-expanded'], false)
  assert.equal(nodes(closedTree).find(n => n.props?.['data-popover-panel'] === 'bot'), undefined)

  // Reopen and close via outside mousedown
  findTrigger(closedTree, '选择伙伴').props.onClick()
  openTree = h.render(h.scope.DelegationRoleEditor, props)
  const anchorNode = nodes(openTree).find(n => n.props?.['data-popover-root'] === 'bot')
  anchorNode.props.ref.current = { contains: () => false }
  h.document.dispatch('mousedown', { target: {} })
  closedTree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(findTrigger(closedTree, '选择伙伴').props['aria-expanded'], false)
})

test('targetKind=bot saves clean payload without fallback or model overrides, and missing targetKind defaults to agent', () => {
  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6', workspaces: ['/srv/kode'], skills: ['ui-audit'] },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
  ]
  const h = buildBotUiHarness({ bots })
  const writes = []
  // Start from legacy role lacking targetKind (treated as agent) with model overrides
  const legacyRole = {
    id: 'r-legacy',
    name: '安全审查',
    description: '审查代码',
    profileId: 'builtin-codex',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'high',
    fast: true,
    enabled: true,
  }
  const props = { profiles: h.profiles, bots, botsLoaded: true, role: legacyRole, onSave: role => writes.push(JSON.parse(JSON.stringify(role))), onCancel: () => {} }
  let tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(tree.props['data-target-kind'], 'agent')

  // Switch to Partner tab, pick bot_review, choose main session mode, set governance cap, and save
  const botTabBtn = nodes(tree).find(n => n.type === 'button' && n.props['data-kind'] === 'bot')
  botTabBtn.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(tree.props['data-target-kind'], 'bot')

  const trigger = nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === '选择伙伴')
  trigger.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  nodes(tree).find(n => n.type === 'button' && n.props['data-bot-id'] === 'bot_review').props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)

  const mainModeBtn = nodes(tree).find(n => n.type === 'button' && n.props['data-mode'] === 'main')
  mainModeBtn.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)

  const depthInput = nodes(tree).find(n => n.type === 'input' && n.props['aria-label'] === '最大嵌套深度')
  depthInput.props.onChange({ target: { value: '2' } })
  tree = h.render(h.scope.DelegationRoleEditor, props)

  nodes(tree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes, [{
    id: 'r-legacy',
    enabled: true,
    name: '安全审查',
    description: '审查代码',
    targetKind: 'bot',
    botId: 'bot_review',
    botSessionMode: 'main',
    maxDepth: 2,
  }])
  for (const forbidden of ['fallback', 'profileId', 'model', 'reasoningEffort', 'fast', 'modelConfig']) {
    assert.equal(forbidden in writes[0], false, `bot payload must not leak ${forbidden}`)
  }
})

test('partner context disables self-selection in floating popover and blocks self-delegation save', () => {
  const bots = [
    { id: 'bot_self', name: '主架构师', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
    { id: 'bot_other', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
  ]
  const h = buildBotUiHarness({ bots, currentBotId: 'bot_self' })
  const writes = []
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    currentBotId: 'bot_self',
    role: { id: 'r-self', name: '架构任务', description: '排查问题', targetKind: 'bot', botId: 'bot_self', botSessionMode: 'child', enabled: true },
    onSave: role => writes.push(role),
    onCancel: () => {},
  }
  let tree = h.render(h.scope.DelegationRoleEditor, props)
  // Self-loop warning shown and save disabled
  assert.ok(textOf(tree).includes('ERR_SELF_DELEGATION'))
  const saveBtn = nodes(tree).find(n => n.type === 'Button' && n.props.type === 'submit')
  assert.equal(saveBtn.props.disabled, true)

  // Open partner popover: self option is disabled and marked 当前伙伴 · 防自环
  nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === '选择伙伴').props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  const selfOpt = nodes(tree).find(n => n.type === 'button' && n.props['data-bot-id'] === 'bot_self')
  const otherOpt = nodes(tree).find(n => n.type === 'button' && n.props['data-bot-id'] === 'bot_other')
  assert.equal(selfOpt.props.disabled, true)
  assert.ok(textOf(selfOpt).includes('当前伙伴 · 防自环'))
  assert.equal(otherOpt.props.disabled, false)

  // Selecting non-self partner clears block and enables save
  otherOpt.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(nodes(tree).find(n => n.type === 'Button' && n.props.type === 'submit').props.disabled, false)
  nodes(tree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].botId, 'bot_other')
})

test('deleted or archived partner displays ERR_BOT_UNAVAILABLE with reselect and switch-to-agent actions', () => {
  const bots = [
    { id: 'bot_active', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
    { id: 'bot_archived', name: '旧版安全官', backend_key: 'codex', archived: true },
  ]
  const h = buildBotUiHarness({ bots })
  const writes = []
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    role: { id: 'r-del', name: '安全合规审计', description: '合规检查', targetKind: 'bot', botId: 'bot_archived', botSessionMode: 'child', enabled: true },
    onSave: role => writes.push(role),
    onCancel: () => {},
  }
  let tree = h.render(h.scope.DelegationRoleEditor, props)
  const alert = nodes(tree).find(n => n.props?.role === 'alert')
  assert.ok(alert && textOf(alert).includes('ERR_BOT_UNAVAILABLE'))
  assert.equal(nodes(tree).find(n => n.type === 'Button' && n.props.type === 'submit').props.disabled, true, 'cannot save unavailable partner without explicit recovery')

  // Clicking 重选伙伴 opens the floating partner picker (archived bot is not selectable)
  const reselectBtn = nodes(alert).find(n => n.type === 'Button' && textOf(n) === '重选伙伴')
  assert.ok(reselectBtn)
  reselectBtn.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.ok(nodes(tree).find(n => n.props?.['data-popover-panel'] === 'bot'))
  assert.equal(nodes(tree).find(n => n.props?.['data-bot-id'] === 'bot_archived'), undefined)

  // Clicking 改用 Agent / 模型 switches to Agent tab and restores saveability
  const switchAgentBtn = nodes(tree).find(n => n.type === 'Button' && textOf(n) === '改用 Agent / 模型')
  assert.ok(switchAgentBtn)
  switchAgentBtn.props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(tree.props['data-target-kind'], 'agent')
  assert.equal(nodes(tree).find(n => n.type === 'Button' && n.props.type === 'submit').props.disabled, false)
})

test('DelegationRolesEditorList distinguishes badges and filters by 全部 / 伙伴 / 模型 / 异常待修复', () => {
  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
  ]
  const h = buildBotUiHarness({ bots })
  const roleList = [
    { id: 'r-agent', name: '高难度架构实现', description: '重构', profileId: 'builtin-codex', model: 'gpt-5.3-codex', enabled: true },
    { id: 'r-bot-child', name: 'UI 交互设计与走查', description: '走查', targetKind: 'bot', botId: 'bot_design', botSessionMode: 'child', enabled: true },
    { id: 'r-bot-main', name: '代码安全与 PR 审查', description: '审查', targetKind: 'bot', botId: 'bot_review', botSessionMode: 'main', enabled: true },
    { id: 'r-bot-gone', name: '安全合规审计', description: '审计', targetKind: 'bot', botId: 'bot_deleted_01', botName: '旧版安全官', botSessionMode: 'child', enabled: true },
  ]
  const props = { roles: roleList, profiles: h.profiles, profilesLoaded: true, bots, botsLoaded: true, onChange: () => {} }
  let tree = h.render(h.scope.DelegationRolesEditorList, props)

  // All 4 rows rendered with distinct semantic badges
  const rowItems = t => nodes(t).filter(n => n.type === 'li' && n.props?.className === 'kode-agent-row')
  assert.equal(rowItems(tree).length, 4)
  assert.ok(textOf(rowItems(tree)[0]).includes('模型直跑'))
  assert.ok(textOf(rowItems(tree)[1]).includes('伙伴承接'))
  assert.ok(textOf(rowItems(tree)[1]).includes('@小艺（设计）'))
  assert.ok(textOf(rowItems(tree)[1]).includes('开新子会话'))
  assert.ok(textOf(rowItems(tree)[2]).includes('发到伙伴主会话'))
  assert.ok(textOf(rowItems(tree)[3]).includes('伙伴已删除 · 需重选'))
  assert.ok(textOf(rowItems(tree)[3]).includes('重选伙伴'))

  // Filter chips: 全部 / 伙伴 / 模型 / 异常待修复 (expand DelegationRoleFilterBar child component)
  const filterBar = t => {
    const el = nodes(t).find(n => n.type === h.scope.DelegationRoleFilterBar)
    assert.ok(el, 'DelegationRoleFilterBar is rendered')
    return nodes(el.type(el.props))
  }
  const chip = (t, id) => filterBar(t).find(n => n.type === 'button' && n.props['data-filter'] === id)
  assert.ok(chip(tree, 'all') && chip(tree, 'bot') && chip(tree, 'agent') && chip(tree, 'issue'))

  chip(tree, 'bot').props.onClick()
  tree = h.render(h.scope.DelegationRolesEditorList, props)
  assert.deepEqual(rowItems(tree).map(li => li.props.key), ['r-bot-child', 'r-bot-main', 'r-bot-gone'])

  chip(tree, 'agent').props.onClick()
  tree = h.render(h.scope.DelegationRolesEditorList, props)
  assert.deepEqual(rowItems(tree).map(li => li.props.key), ['r-agent'])

  chip(tree, 'issue').props.onClick()
  tree = h.render(h.scope.DelegationRolesEditorList, props)
  assert.deepEqual(rowItems(tree).map(li => li.props.key), ['r-bot-gone'])

  chip(tree, 'all').props.onClick()
  tree = h.render(h.scope.DelegationRolesEditorList, props)
  assert.equal(rowItems(tree).length, 4)
})

test('main botSessionMode disables maxChildren with clear annotation and omits maxChildren on save', () => {
  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
  ]
  const h = buildBotUiHarness({ bots })
  const writes = []
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    role: {
      id: 'r-main-cap',
      name: '设计同步',
      description: '同步设计规范',
      targetKind: 'bot',
      botId: 'bot_design',
      botSessionMode: 'child',
      maxDepth: 2,
      maxChildren: 5,
      enabled: true,
    },
    onSave: role => writes.push(JSON.parse(JSON.stringify(role))),
    onCancel: () => {},
  }
  let tree = h.render(h.scope.DelegationRoleEditor, props)
  const maxChildrenInput = t => nodes(t).find(n => n.type === 'input' && n.props['aria-label'] === '活跃子会话上限')
  assert.equal(maxChildrenInput(tree).props.disabled, false)
  assert.equal(maxChildrenInput(tree).props.value, 5)
  assert.ok(textOf(tree).includes('maxChildren=5'))

  // Switch to main mode -> maxChildren disabled, annotated, hidden from gov summary, omitted on save
  nodes(tree).find(n => n.type === 'button' && n.props['data-mode'] === 'main').props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(maxChildrenInput(tree).props.disabled, true)
  assert.ok(textOf(tree).includes('仅开新子会话（child）生效'))
  assert.ok(!textOf(tree).includes('maxChildren=5'))

  nodes(tree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].botSessionMode, 'main')
  assert.equal(writes[0].maxDepth, 2)
  assert.equal('maxChildren' in writes[0], false, 'main mode must not save meaningless maxChildren')
})

test('floating popover flips upward when bottom space in scroll ancestor is tight while preserving 0px push', () => {
  const styles = readSection('styles.js')
  assert.match(styles, /\.kode-del-floating-popover\.is-flipped\{top:auto;bottom:calc\(100% \+ 6px\)/)
  assert.match(styles, /\.kode-del-floating-popover\{[^}]*position:absolute;[^}]*z-index:65/)

  const bots = [
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
  ]
  const h = buildBotUiHarness({ bots })
  const scrollAncestor = {
    classList: { contains: cls => cls === 'kode-settings-main' },
    getBoundingClientRect: () => ({ top: 40, bottom: 540, height: 500 }),
    addEventListener() {},
    removeEventListener() {},
  }
  const nearBottomAnchor = {
    parentElement: scrollAncestor,
    getBoundingClientRect: () => ({ top: 460, bottom: 500, height: 40 }),
  }
  const nearTopAnchor = {
    parentElement: scrollAncestor,
    getBoundingClientRect: () => ({ top: 80, bottom: 120, height: 40 }),
  }

  // Pure placement helper verification
  const flipped = h.scope.computeDelegationPopoverPlacement(nearBottomAnchor, { hasSearch: true })
  assert.equal(flipped.placement, 'top')
  assert.ok(flipped.listMaxHeight >= 112 && flipped.listMaxHeight <= 232)

  const downward = h.scope.computeDelegationPopoverPlacement(nearTopAnchor, { hasSearch: true })
  assert.equal(downward.placement, 'bottom')
  assert.equal(downward.listMaxHeight, 232)

  // Live DelegationRoleEditor applies is-flipped and bounded maxHeight when anchor is near scroll bottom
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    role: { id: 'flip-role', name: '底部职责', description: '测试翻转', targetKind: 'bot', botId: 'bot_design', botSessionMode: 'child', enabled: true },
    onSave: () => {},
    onCancel: () => {},
  }
  let tree = h.render(h.scope.DelegationRoleEditor, props)
  const anchorNode = nodes(tree).find(n => n.props?.['data-popover-root'] === 'bot')
  anchorNode.props.ref.current = nearBottomAnchor

  nodes(tree).find(n => n.type === 'button' && n.props['aria-label'] === '选择伙伴').props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  tree = h.render(h.scope.DelegationRoleEditor, props)
  const panel = nodes(tree).find(n => n.props?.['data-popover-panel'] === 'bot')
  assert.ok(panel.props.className.includes('is-flipped'), 'popover adds is-flipped when bottom space is tight')
  assert.equal(panel.props['data-placement'], 'top')
  const list = nodes(panel).find(n => n.props?.role === 'listbox')
  assert.match(String(list.props.style.maxHeight), /^\d+px$/)
})

test('floating popovers support full keyboard navigation, auto-focus search, ARIA attributes, and focus return on Escape', () => {
  const bots = [
    { id: 'bot_self', name: '当前伙伴', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
    { id: 'bot_design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
    { id: 'bot_review', name: '深思（审查）', backend_key: 'codex', agent: 'Codex', model: 'gpt-5.3-codex' },
    { id: 'bot_qa', name: '质检伙伴', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' },
  ]
  const h = buildBotUiHarness({ bots, currentBotId: 'bot_self' })
  const writes = []
  const props = {
    profiles: h.profiles,
    bots,
    botsLoaded: true,
    currentBotId: 'bot_self',
    role: { id: 'kb-role', name: '键盘测试', description: '可访问性', targetKind: 'bot', botId: 'bot_design', botSessionMode: 'child', enabled: true },
    onSave: role => writes.push(role),
    onCancel: () => {},
  }
  const focusLog = []
  const makeEl = name => ({ focus() { focusLog.push(name) }, contains: () => true })

  let tree = h.render(h.scope.DelegationRoleEditor, props)
  const botTrigger = t => nodes(t).find(n => n.type === 'button' && n.props['aria-label'] === '选择伙伴')
  const searchInput = t => nodes(t).find(n => n.type === 'input' && n.props['aria-label'] === '搜索伙伴')
  const listbox = t => nodes(t).find(n => n.props?.role === 'listbox' && n.props['aria-label'] === '选择目标伙伴')

  botTrigger(tree).props.ref.current = makeEl('bot-trigger')
  assert.equal(botTrigger(tree).props['aria-controls'], 'kode-del-kb-role-bot-listbox')

  // Open via ArrowDown on trigger -> auto-focus search input
  botTrigger(tree).props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  searchInput(tree).props.ref.current = makeEl('bot-search')
  // Trigger effect check on a fresh open cycle to confirm focus() is invoked on search input
  h.document.dispatch('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(focusLog.at(-1), 'bot-trigger', 'Escape returns focus to trigger button')

  // Reopen with search ref pre-bound
  botTrigger(tree).props.onClick()
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(focusLog.at(-1), 'bot-search', 'opening searchable popover auto-focuses search input')
  assert.equal(listbox(tree).props.id, botTrigger(tree).props['aria-controls'])
  // Initial active option is selected bot_design (index 1, skipping disabled index 0 bot_self)
  assert.equal(searchInput(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-1')
  assert.equal(listbox(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-1')

  // ArrowDown -> index 2 (bot_review)
  searchInput(tree).props.onKeyDown({ key: 'ArrowDown', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(searchInput(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-2')

  // End -> index 3 (bot_qa)
  searchInput(tree).props.onKeyDown({ key: 'End', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(searchInput(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-3')

  // Home -> index 1 (skips disabled self option at index 0!)
  searchInput(tree).props.onKeyDown({ key: 'Home', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(searchInput(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-1')

  // ArrowUp wraps around past disabled index 0 to index 3 (bot_qa)
  searchInput(tree).props.onKeyDown({ key: 'ArrowUp', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(searchInput(tree).props['aria-activedescendant'], 'kode-del-kb-role-bot-opt-3')

  // Enter selects bot_qa, closes popover, and returns focus to trigger
  searchInput(tree).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  tree = h.render(h.scope.DelegationRoleEditor, props)
  assert.equal(botTrigger(tree).props['aria-expanded'], false)
  assert.equal(focusLog.at(-1), 'bot-trigger', 'Enter selection returns focus to trigger')
  nodes(tree).find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.equal(writes[0].botId, 'bot_qa')
})

test('roles the Host audit found unusable are marked with its reason, for the owner and for their own partner only', () => {
  const h = buildBotUiHarness({ bots: [] })
  const roles = [
    { id: 'r-ok', name: '架构实现', description: '重构', profileId: 'builtin-codex', model: 'gpt-5.3-codex', enabled: true },
    { id: 'r-stale', name: '常规修复', description: '修复问题', profileId: 'builtin-codex', model: 'gpt-5.3-codex', reasoningEffort: 'high', enabled: true },
  ]
  // The editor's own scan still advertises "high"; only the Host knows the CLI stopped doing so.
  const message = '此模型未公布该推理强度，请重新选择。'
  const audit = [
    { source: 'global', role_id: 'r-stale', problem: 'effort_unpublished', message },
    { source: 'bot', role_id: 'r-stale', bot_id: 'bot_other', problem: 'effort_unpublished', message },
  ]
  const rowItems = t => nodes(t).filter(n => n.type === 'li' && n.props?.className === 'kode-agent-row')
  const issueChip = t => {
    const el = nodes(t).find(n => n.type === h.scope.DelegationRoleFilterBar)
    return nodes(el.type(el.props)).find(n => n.type === 'button' && n.props['data-filter'] === 'issue')
  }

  // No audit: nothing is marked beyond what the editor can see itself.
  let tree = h.render(h.scope.DelegationRolesEditorList, { roles, profiles: h.profiles, onChange: () => {} })
  assert.equal(rowItems(tree).some(li => textOf(li).includes('异常待修复')), false)

  // The owner's list marks the role the Host reported for the owner.
  tree = h.render(h.scope.DelegationRolesEditorList, { roles, profiles: h.profiles, audit, onChange: () => {} })
  const marked = rowItems(tree).find(li => li.props.key === 'r-stale')
  assert.ok(textOf(marked).includes('异常待修复'))
  assert.ok(textOf(marked).includes('需修复'))
  assert.ok(textOf(marked).includes(message), 'the row shows why the route cannot start')
  assert.equal(textOf(rowItems(tree).find(li => li.props.key === 'r-ok')).includes('异常待修复'), false)
  assert.equal(issueChip(tree).props.children[1].props.children, '1')
  issueChip(tree).props.onClick()
  tree = h.render(h.scope.DelegationRolesEditorList, { roles, profiles: h.profiles, audit, onChange: () => {} })
  assert.deepEqual(rowItems(tree).map(li => li.props.key), ['r-stale'])

  // A partner's editor only marks findings about that partner.
  const partnerProps = { roles, profiles: h.profiles, audit: audit.slice(1), onChange: () => {} }
  tree = h.render(h.scope.DelegationRolesEditorList, { ...partnerProps, currentBotId: 'bot_mine' })
  assert.equal(textOf(rowItems(tree).find(li => li.props.key === 'r-stale')).includes('异常待修复'), false)
  tree = h.render(h.scope.DelegationRolesEditorList, { ...partnerProps, currentBotId: 'bot_other' })
  assert.ok(textOf(rowItems(tree).find(li => li.props.key === 'r-stale')).includes(message))
})

test('the settings page asks the Host to re-check after a save so a repaired route loses its mark', () => {
  assert.match(roles, /fetchHost\('\/api\/kode\/delegation-roles\/audit', \{ method: 'POST'/)
  assert.match(roles, /void audit\.reload\(\)\s*\n\s*return true/)
  assert.match(fragment('bot-profile'), /audit: audit\.issues,\s*\n\s*profiles,/)
})
