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
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField']) scope[type] = type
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
  const select = label => view().find(n => n.type === 'SelectField' && n.props.label === label)
  assert.equal(select('推理强度').props.value, 'high')
  select('模型').props.onChange('b')
  assert.equal(select('推理强度'), undefined)
  select('Agent').props.onChange('custom')
  assert.equal(select('模型').props.value, '')
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes, [{ id: 'r', enabled: true, profileId: 'custom', name: '前端', description: '交互' }])
})

test('delegation role rows render value-only tags for Agent, model, and effort without redundant field labels', async () => {
  const m = harness()
  m.render(); await settle()
  let tree = m.render()
  let tags = nodes(tree).filter(n => n.type === 'SettingsTag')
  assert.deepEqual(tags.map(t => t.children[0]), ['CodeBuddy'])

  nodes(tree).find(n => n.type === 'Button' && n.children.includes('编辑')).props.onClick()
  tree = m.render()
  const editor = nodes(tree).find(n => n.type === m.scope.DelegationRoleEditor)
  await editor.props.onSave({ ...editor.props.role, profileId: 'custom', model: 'a', reasoningEffort: 'high' })
  tree = m.render()
  tags = nodes(tree).filter(n => n.type === 'SettingsTag')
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
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'FastSwitch']) scope[type] = type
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

  // 2. Editor renders FastSwitch + modelConfig SelectField, submits them, and resets on model switch
  states.length = 0
  const writes = []
  const props = {
    profiles,
    role: { id: 'c1', name: '快速审查', description: '检查代码', profileId: 'cursor-cli', enabled: true, model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]' },
    onSave: role => writes.push(JSON.parse(JSON.stringify(role))),
  }
  const view = () => nodes(render(scope.DelegationRoleEditor, props))
  const select = label => view().find(n => n.type === 'SelectField' && n.props.label === label)
  assert.equal(select('模型').props.value, 'grok-4.7')
  assert.equal(select('推理强度').props.value, 'high')
  assert.equal(select('上下文窗口').props.value, '256k')
  const fastSwitch = view().find(n => n.type === 'FastSwitch')
  assert.ok(fastSwitch)
  assert.equal(fastSwitch.props.checked, true)
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[0], {
    id: 'c1', enabled: true, profileId: 'cursor-cli', name: '快速审查', description: '检查代码',
    model: 'grok-4.7', reasoningEffort: 'high', fast: true, modelConfig: { context: '256k' },
  })
  // Switching to a model without fast/modelConfig clears dependent values
  select('模型').props.onChange('plain-model')
  assert.equal(view().find(n => n.type === 'FastSwitch'), undefined)
  assert.equal(select('上下文窗口'), undefined)
  view().find(n => n.type === 'form').props.onSubmit({ preventDefault() {} })
  assert.deepEqual(writes[1], {
    id: 'c1', enabled: true, profileId: 'cursor-cli', name: '快速审查', description: '检查代码',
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
  for (const type of ['Button', 'SettingsAddButton', 'SettingsTitle', 'IconAgentPresetOutlineRegular', 'IconChecklistOutlineRegular', 'IconHubOutlineRegular', 'SettingsTag', 'Failure', 'LoadingStatus', 'SkeletonRows', 'SelectField', 'FastSwitch']) scope[type] = type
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
  assert.equal(titleGroups[1].children.filter(Boolean).length, 2, 'unmatched role omits matched avatar pill')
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
