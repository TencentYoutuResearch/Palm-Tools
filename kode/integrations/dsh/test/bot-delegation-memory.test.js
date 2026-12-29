import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { delegationTriggerInput, delegationTriggerPolicy, shouldReadDelegationTrigger } from '../src/delegation-trigger.js'
import { AgentRuntimeAdapter, resolveEffectiveMemoryConfig } from '../src/agent-runtime.js'
import { installSessionCreator } from '../src/session-create.js'
import { storedBot } from '../src/bots-api.js'
import { createTestSession } from './session-fixture.js'

const fragment = name => readFileSync(new URL(`../src/agent-client/${name}.js`, import.meta.url), 'utf8')
const botStatusSource = fragment('bot-status')
const botProfileSource = fragment('bot-profile')
const botsPageSource = fragment('bots-page')
const memoryPageSource = fragment('memory-page')
const delegationSettingsSource = fragment('delegation-settings')

function createRenderer() {
  const h = (type, props, ...children) => ({
    type,
    props: { ...(props ?? {}), children: children.length === 1 ? children[0] : children },
    children,
  })
  const hosts = new Map()
  let current = null
  const getHost = key => {
    if (!hosts.has(key)) hosts.set(key, { states: [], cursor: 0, effects: [] })
    return hosts.get(key)
  }
  const hooks = {
    useState: initial => {
      const i = current.cursor++
      if (!(i in current.states)) current.states[i] = typeof initial === 'function' ? initial() : initial
      const host = current
      return [host.states[i], next => { host.states[i] = typeof next === 'function' ? next(host.states[i]) : next }]
    },
    useRef: initial => {
      const i = current.cursor++
      return current.states[i] ??= { current: initial }
    },
    useMemo: (fn, deps) => {
      const i = current.cursor++
      const prev = current.states[i]
      if (!prev || !deps || deps.some((v, idx) => v !== prev.deps[idx])) {
        current.states[i] = { value: fn(), deps }
      }
      return current.states[i].value
    },
    useCallback: fn => fn,
    useEffect: (fn, deps) => {
      const host = current
      const i = host.cursor++
      const prev = host.states[i]
      if (!prev || !deps || deps.some((v, idx) => v !== prev.deps[idx])) {
        host.states[i] = { deps, cleanup: prev?.cleanup }
        host.effects.push(() => {
          prev?.cleanup?.()
          host.states[i].cleanup = fn() || undefined
        })
      }
    },
    useSyncExternalStore: (_sub, get) => get(),
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.flatMap((child, idx) => expand(child, `${path}.${idx}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prev = current
      const key = `${path}:${node.type.name || 'anon'}:${node.props?.key ?? ''}`
      current = getHost(key)
      current.cursor = 0
      const out = node.type(node.props ?? {})
      const pending = current.effects.splice(0)
      current = prev
      for (const eff of pending) eff()
      return expand(out, key)
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap((child, idx) => {
        const res = expand(child, `${path}.${idx}`)
        return Array.isArray(res) ? res : [res]
      }),
    }
  }
  const findAll = (tree, predicate, out = []) => {
    if (Array.isArray(tree)) { for (const item of tree) findAll(item, predicate, out); return out }
    if (!tree || typeof tree !== 'object') return out
    if (predicate(tree)) out.push(tree)
    for (const child of tree.children ?? []) findAll(child, predicate, out)
    return out
  }
  const textOf = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    if (node && typeof node === 'object') return (node.children ?? []).map(textOf).join('')
    return ''
  }
  return { h, hooks, expand, findAll, textOf, reset: () => hosts.clear() }
}

function buildClientHarness({
  globalRoles = [],
  globalTriggerPrompt = '',
  globalAutoScope = 'partners',
  defaultTriggerPrompt = 'Default global delegation trigger.',
  globalMemoryEnabled = true,
  memorySummaryData = null,
  memoryFactsByScope = {},
  onBotsCall,
  onFetchHost,
  onIntegrationUpdate,
  onOpenMemoryPage,
} = {}) {
  const r = createRenderer()
  const listeners = new Map()
  const fetchCalls = []
  const botsCalls = []
  const memoryCalls = []
  const openMemoryCalls = []
  const profiles = [
    { id: 'claude', name: 'Claude Code', type: 'claude' },
    { id: 'codex', name: 'Codex', type: 'codex' },
  ]
  const directory = (_session, _host, _cfg, profileId) => ({
    subscribe: () => () => {},
    getSnapshot: () => ({
      data: {
        profiles,
        models: profileId === 'codex'
          ? [{ id: 'gpt-5', name: 'GPT-5', reasoningEfforts: [{ id: 'high', name: '高' }] }]
          : [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoningEfforts: [] }],
      },
    }),
    load: async () => {},
  })
  const scope = {
    React: { Fragment: 'fragment', ...r.hooks },
    ...r.hooks,
    h: r.h,
    crypto,
    AbortController,
    AbortSignal,
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    window: {
      addEventListener: (name, fn) => {
        if (!listeners.has(name)) listeners.set(name, new Set())
        listeners.get(name).add(fn)
      },
      removeEventListener: (name, fn) => listeners.get(name)?.delete(fn),
      dispatchEvent: event => { for (const fn of listeners.get(event.type) ?? []) fn(event) },
    },
    document: { hidden: false, addEventListener: () => {}, removeEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => n in params ? String(params[n]) : m) : key,
    kodeEmbedded: () => false,
    transport: { current: 'local', path: p => p },
    directory,
    parseHostJson: res => res.json(),
    fetchHost: async (path, options = {}, host = 'local') => {
      fetchCalls.push({ path, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, host })
      if (onFetchHost) {
        const custom = await onFetchHost(path, options, host)
        if (custom) return custom
      }
      if (path === '/api/kode/delegation-roles') {
        return { ok: true, status: 200, json: async () => ({ revision: 1, roles: structuredClone(globalRoles) }) }
      }
      if (path === '/api/kode/integrations') {
        return {
          ok: true, status: 200,
          json: async () => ({
            settings: { messaging_enabled: true, memory_enabled: globalMemoryEnabled, delegation_trigger_prompt: globalTriggerPrompt, delegation_auto_scope: globalAutoScope },
            delegationTrigger: { defaultPrompt: defaultTriggerPrompt },
          }),
        }
      }
      if (path.startsWith('/api/kode/memory')) {
        memoryCalls.push({ path, method: options.method || 'GET' })
        const url = new URL(path, 'http://local.test')
        if (url.searchParams.get('view') === 'facts') {
          const requestedScope = url.searchParams.get('scope') ?? ''
          const facts = memoryFactsByScope[requestedScope] ?? []
          return {
            ok: true, status: 200,
            json: async () => ({
              facts,
              edges: [],
              scopes: Object.keys(memoryFactsByScope).filter(Boolean),
              scope_subjects: {},
            }),
          }
        }
        return {
          ok: true, status: 200,
          json: async () => memorySummaryData ?? {
            pending: [],
            stats: { pending: 0, facts: 0, active_facts: 0 },
            max_energy: 15,
            energy_by_author: [],
          },
        }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
    useIntegrationSettings: () => ({
      data: {
        settings: { messaging_enabled: true, memory_enabled: globalMemoryEnabled, delegation_trigger_prompt: globalTriggerPrompt, delegation_auto_scope: globalAutoScope },
        delegationTrigger: { defaultPrompt: defaultTriggerPrompt },
      },
      busy: false, error: '', recoveryNeeded: false, update: async payload => (onIntegrationUpdate ? onIntegrationUpdate(payload) : null),
    }),
    SessionRuleSettings: 'SessionRuleSettings',
    useWatches: () => ({ data: { tasks: [], watches: [], runs: [] }, error: '' }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true, error: '' }),
    useAvatarRules: () => ({ rules: [] }),
    avatarContext: null,
    avatarSnapshot: { loaded: false, avatars: [] },
    avatarPending: false,
    loadAvatars: async () => {},
    useProjectHosts: () => ({ data: { hosts: [{ id: 'local', name: '此计算机' }] }, loaded: true }),
    useBackgroundPreference: () => ['still', () => {}],
    memoryInitialDisplay: () => 'list',
    memorySphereCamera: () => ({}),
    IconRefreshOutlineRegular: 'IconRefreshOutlineRegular',
    IconChevronDownOutlineRegular: 'IconChevronDownOutlineRegular',
    FastSwitch: 'FastSwitch',
    MemoryGit: () => null,
    memoryGraphModel: () => ({ nodes: [], byId: new Map() }),
    memoryGraphIcon: () => 'graph-icon',
    openMemoryPage: target => {
      openMemoryCalls.push(target)
      if (target && typeof scope.requestMemoryPageTarget === 'function') scope.requestMemoryPageTarget(target)
      onOpenMemoryPage?.(target)
    },
    connectorMeta: type => ({ name: type }),
    CONNECTOR_TYPES: [],
    DEFAULT_MCP_APPS: [],
    AgentAvatar: 'AgentAvatar',
    BotAvatar: 'BotAvatar',
    BotConnectorsPanel: 'BotConnectorsPanel',
    BotsKanbanBoard: 'BotsKanbanBoard',
    BotWatches: 'BotWatches',
    BotSkillsPanel: 'BotSkillsPanel',
    MemoryDisplaySwitch: 'MemoryDisplaySwitch',
    MemoryGit: 'MemoryGit',
    MemoryGraph: 'MemoryGraph',
    Button: 'Button',
    SelectField: 'SelectField',
    SettingsTag: 'SettingsTag',
    SettingsTitle: 'SettingsTitle',
    SettingsAddButton: 'SettingsAddButton',
    FastSwitch: 'FastSwitch',
    Failure: 'Failure',
    LoadingStatus: 'LoadingStatus',
    SkeletonRows: 'SkeletonRows',
    SkeletonBar: 'SkeletonBar',
    ServiceRecoveryLink: 'ServiceRecoveryLink',
    DirectoryFlow: 'DirectoryFlow',
    SkillGlyph: 'SkillGlyph',
    ConnectorIcon: 'ConnectorIcon',
    IconSettingsOutlineRegular: 'IconSettingsOutlineRegular',
    IconPlusOutlineRegular: 'IconPlusOutlineRegular',
    IconFolderCloseRegular: 'IconFolderCloseRegular',
    IconEditOutlineRegular: 'IconEditOutlineRegular',
    IconCloseOutlineRegular: 'IconCloseOutlineRegular',
    IconSearchOutlineRegular: 'IconSearchOutlineRegular',
    IconHubOutlineRegular: 'IconHubOutlineRegular',
    IconChecklistOutlineRegular: 'IconChecklistOutlineRegular',
    navigationStrokeWidth: 1.5,
    sidebarIconSize: 16,
    botsCall: async body => {
      botsCalls.push(structuredClone(body))
      if (onBotsCall) return onBotsCall(body)
      return { bots: [], saved_id: body?.bot?.id || 'bot-created' }
    },
  }
  // Replace botsCall inside bot-profile.js so our spy is used
  const botProfileSlice = botProfileSource
    .replace(/async function botsCall\([^)]*\) \{[\s\S]*?\n  \}/, '/* botsCall injected by test harness */')
  vm.runInNewContext([
    botStatusSource,
    botProfileSlice,
    botsPageSource,
    memoryPageSource,
    delegationSettingsSource,
    'Object.assign(globalThis, { BOT_SETTINGS_TABS, BOT_SETTINGS_TAB_IDS, normalizeBotSettingsTab, storedBotFields, normalizeBotDelegation, normalizeBotMemory, BotSettingsPage, BotDelegationTab, BotMemoryTab, BotQuickCreateForm, createBot, publishBots, botsStore, KodeMemoryPage, requestMemoryPageTarget, consumeMemoryPageTarget, publishMemory, fetchGlobalDelegationConfig, DelegationRolesEditorList, DelegationRoleEditor, DelegationRoleToggle, DelegationTriggerSettings })',
  ].join('\n'), scope)
  return { scope, renderer: r, fetchCalls, botsCalls, memoryCalls, openMemoryCalls, profiles }
}

const settle = () => new Promise(resolve => setImmediate(resolve))
const plain = v => JSON.parse(JSON.stringify(v))

test('normalizeBotSettingsTab supports all 9 tabs and legacy aliases', () => {
  const { scope } = buildClientHarness()
  assert.deepEqual(plain(scope.BOT_SETTINGS_TABS.map(([id]) => id)), [
    'identity', 'appearance', 'runtime', 'delegation', 'memory', 'channels', 'skills', 'routines', 'advanced',
  ])
  assert.equal(scope.normalizeBotSettingsTab('delegation'), 'delegation')
  assert.equal(scope.normalizeBotSettingsTab('delegate'), 'delegation')
  assert.equal(scope.normalizeBotSettingsTab('roles'), 'delegation')
  assert.equal(scope.normalizeBotSettingsTab('memory'), 'memory')
  assert.equal(scope.normalizeBotSettingsTab('memories'), 'memory')
  assert.equal(scope.normalizeBotSettingsTab('connectors'), 'channels')
  assert.equal(scope.normalizeBotSettingsTab('automation'), 'routines')
  assert.equal(scope.normalizeBotSettingsTab('tasks'), 'routines')
  assert.equal(scope.normalizeBotSettingsTab('watches'), 'routines')
  assert.equal(scope.normalizeBotSettingsTab('advanced'), 'advanced')
  assert.equal(scope.normalizeBotSettingsTab('more'), 'advanced')
  assert.equal(scope.normalizeBotSettingsTab('unknown'), 'identity')
})

test('workspace association settings survive both DSH serialization boundaries', () => {
  const { scope } = buildClientHarness()
  const bot = {
    id: 'b1', name: 'Fixture', backend_key: 'codex',
    workspaces: ['/srv/pinned'],
    auto_workspace_binding: false,
    dismissed_workspaces: ['/srv/dismissed'],
    inferred_workspaces: [{ path: '/srv/suggested' }],
    inferred_project_scopes: ['project:suggested'],
  }
  const serverStored = storedBot(scope.storedBotFields(bot))
  assert.equal(serverStored.auto_workspace_binding, false)
  assert.deepEqual(Array.from(serverStored.dismissed_workspaces), ['/srv/dismissed'])
  assert.deepEqual(Array.from(serverStored.workspaces), ['/srv/pinned'])
  assert.equal(serverStored.inferred_workspaces, undefined)
  assert.equal(serverStored.inferred_project_scopes, undefined)
})

test('storedBotFields and backend storedBot preserve delegation and memory across other tab saves', () => {
  const { scope } = buildClientHarness()
  const bot = {
    id: 'b1',
    name: 'DevBot',
    backend_key: 'claude',
    agent: 'Claude Code', // view-only field
    delegation: {
      enabled: true,
      triggerPrompt: '  Delegate QA tasks.  ',
      roles: [{ id: 'qa', name: 'QA', description: 'Run tests', profileId: 'codex', enabled: true }],
    },
    memory: { enabled: false, autoRecall: false, defaultScope: 'bot' },
  }
  const clientStored = plain(scope.storedBotFields(bot))
  assert.equal('agent' in clientStored, false)
  assert.deepEqual(clientStored.delegation, {
    enabled: true,
    triggerPrompt: 'Delegate QA tasks.',
    roles: [{ id: 'qa', name: 'QA', description: 'Run tests', profileId: 'codex', enabled: true }],
  })
  assert.deepEqual(clientStored.memory, { enabled: false, autoRecall: false, defaultScope: 'bot' })

  const serverStored = storedBot(clientStored)
  assert.deepEqual(serverStored.delegation, clientStored.delegation)
  assert.deepEqual(serverStored.memory, clientStored.memory)

  // Legacy bot without delegation/memory keeps them omitted when untouched
  const legacyStored = scope.storedBotFields({ id: 'b2', name: 'Legacy', backend_key: 'claude' })
  assert.equal('delegation' in legacyStored, false)
  assert.equal('memory' in legacyStored, false)
})

test('BotSettingsPage Delegation tab edits and saves independently without mutating global delegation-roles', async () => {
  const globalRoles = [
    { id: 'global-1', name: '全局前端', description: '全局前端职责', profileId: 'claude', enabled: true },
  ]
  const bot = {
    id: 'b-del',
    name: '架构师',
    backend_key: 'claude',
    permission_ceiling: 'default',
    delegation: {
      enabled: null,
      triggerPrompt: null,
      roles: [{ id: 'r-bot', name: '后端排查', description: '排查服务端日志', profileId: 'codex', enabled: true }],
    },
    memory: { enabled: true, autoRecall: null, defaultScope: 'bot' },
  }
  let savedBot = bot
  const harness = buildClientHarness({
    globalRoles,
    onBotsCall: async body => {
      if (body?.action === 'upsert') {
        savedBot = { ...bot, ...body.bot }
        return { bots: [savedBot], saved_id: bot.id }
      }
      return { bots: [savedBot] }
    },
  })
  const data = { agents: [{ backend_key: 'claude', name: 'Claude Code', profile_id: 'claude' }], workspaces: [] }
  const render = () => harness.renderer.expand(harness.renderer.h(harness.scope.BotSettingsPage, { bot: savedBot, data }))

  // Switch to 委派 tab
  let tree = render()
  const delegationBtn = harness.renderer.findAll(tree, n => n.type === 'button' && harness.renderer.textOf(n).includes('委派'))[0]
  assert.ok(delegationBtn, '委派 tab button exists')
  delegationBtn.props.onClick()
  await settle()
  tree = render()

  // Toggle mode to 独立开启
  const modeOnBtn = harness.renderer.findAll(tree, n => n.type === 'button' && n.props.role === 'radio' && harness.renderer.textOf(n) === '独立开启')[0]
  assert.ok(modeOnBtn)
  modeOnBtn.props.onClick()
  tree = render()

  // Update trigger prompt
  const promptArea = harness.renderer.findAll(tree, n => n.type === 'textarea' && n.props['aria-label'] === '触发规则提示词')[0]
  assert.ok(promptArea)
  promptArea.props.onChange({ target: { value: '遇到性能问题先委派后端排查。' } })
  tree = render()

  // Toggle existing bot role off
  const roleSwitch = harness.renderer.findAll(tree, n => n.type === 'input' && n.props.role === 'switch' && n.props['aria-label'] === '启用后端排查')[0]
  assert.ok(roleSwitch)
  roleSwitch.props.onChange({ target: { checked: false } })
  tree = render()

  // Add a new role to this partner only
  const addBtn = harness.renderer.findAll(tree, n => n.type === 'SettingsAddButton')[0]
  assert.ok(addBtn)
  addBtn.props.onClick()
  tree = render()
  const nameInput = harness.renderer.findAll(tree, n => n.type === 'input' && n.props['aria-label'] === '职责名称')[0]
  const descInput = harness.renderer.findAll(tree, n => n.type === 'textarea' && n.props['aria-label'] === '职责描述')[0]
  nameInput.props.onChange({ target: { value: '独立 QA' } })
  descInput.props.onChange({ target: { value: '执行端到端回归测试' } })
  tree = render()
  const editorForm = harness.renderer.findAll(tree, n => n.type === 'form' && n.props.className === 'kode-config-form')[0]
  editorForm.props.onSubmit({ preventDefault() {} })
  tree = render()

  // Verify zero POST requests went to global /api/kode/delegation-roles
  assert.equal(
    harness.fetchCalls.filter(c => c.path === '/api/kode/delegation-roles' && c.method === 'POST').length,
    0,
    'partner delegation edits must never POST to global /api/kode/delegation-roles',
  )

  // Save partner settings
  const saveBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '保存更改')[0]
  assert.equal(saveBtn.props.disabled, false, 'dirty state enables 保存更改')
  await saveBtn.props.onClick()
  await settle()

  const upsert = plain(harness.botsCalls.find(c => c.action === 'upsert'))
  assert.ok(upsert)
  assert.equal(upsert.bot.delegation.enabled, true)
  assert.equal(upsert.bot.delegation.triggerPrompt, '遇到性能问题先委派后端排查。')
  assert.equal(upsert.bot.delegation.roles.length, 2)
  assert.equal(upsert.bot.delegation.roles[0].enabled, false)
  assert.equal(upsert.bot.delegation.roles[1].name, '独立 QA')
  assert.deepEqual(upsert.bot.memory, { enabled: true, autoRecall: null, defaultScope: 'bot' }, 'saving delegation preserves memory')
})

test('Legacy bot without delegation previews global roles and syncs via 从全局最新职责同步', async () => {
  const globalRoles = [
    { id: 'g-review', name: '代码审查', description: '审查 PR 风险', profileId: 'claude', enabled: true },
    { id: 'g-qa', name: '质量验收', description: '运行回归测试', profileId: 'codex', enabled: true },
  ]
  const legacyBot = { id: 'b-old', name: '老伙伴', backend_key: 'claude', permission_ceiling: 'default', delegation: null }
  let savedBot = legacyBot
  const harness = buildClientHarness({
    globalRoles,
    globalTriggerPrompt: '复杂任务按职责委派。',
    onBotsCall: async body => {
      if (body?.action === 'upsert') {
        savedBot = { ...legacyBot, ...body.bot }
        return { bots: [savedBot], saved_id: legacyBot.id }
      }
      return { bots: [savedBot] }
    },
  })
  const data = { agents: [{ backend_key: 'claude', name: 'Claude Code', profile_id: 'claude' }], workspaces: [] }
  const render = () => harness.renderer.expand(harness.renderer.h(harness.scope.BotSettingsPage, { bot: savedBot, data, initialTab: 'delegation' }))

  let tree = render()
  await settle()
  tree = render()

  // Inheritance banner and prefilled global role preview should appear
  assert.ok(harness.renderer.textOf(tree).includes('当前继承全局最新委派职责'))
  assert.ok(harness.renderer.textOf(tree).includes('代码审查'))

  // Click 从全局最新职责同步
  const syncBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '从全局最新职责同步')[0]
  assert.ok(syncBtn)
  await syncBtn.props.onClick()
  await settle()
  tree = render()

  const saveBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '保存更改')[0]
  assert.equal(saveBtn.props.disabled, false)
  await saveBtn.props.onClick()
  await settle()

  const upsert = plain(harness.botsCalls.find(c => c.action === 'upsert'))
  assert.equal(upsert.bot.delegation.enabled, null)
  assert.equal(upsert.bot.delegation.triggerPrompt, '复杂任务按职责委派。')
  assert.deepEqual(upsert.bot.delegation.roles.map(r => r.id), ['g-review', 'g-qa'])
})

test('createBot inherits latest global delegation roles by default and falls back cleanly on fetch error', async () => {
  const globalRoles = [
    { id: 'r1', name: '前端专家', description: '负责 UI 实现', profileId: 'claude', enabled: true },
  ]
  const harness = buildClientHarness({
    globalRoles,
    globalTriggerPrompt: '优先按职责拆派。',
    onBotsCall: async body => {
      if (body?.action === 'upsert') {
        return { bots: [{ ...body.bot, id: 'bot-new-1' }], saved_id: 'bot-new-1' }
      }
      return { bots: [] }
    },
  })
  harness.scope.publishBots({ data: { bots: [] }, error: '' })
  await harness.scope.createBot({ name: '新助手', backend_key: 'claude', persona: '帮忙做事' }, [])
  const upsert = plain(harness.botsCalls.find(c => c.action === 'upsert'))
  assert.deepEqual(upsert.bot.delegation, {
    enabled: null,
    triggerPrompt: '优先按职责拆派。',
    roles: globalRoles,
  })

  // Guidance note exists in BotQuickCreateForm
  const formTree = harness.renderer.expand(harness.renderer.h(harness.scope.BotQuickCreateForm, {
    data: { agents: [{ backend_key: 'claude', name: 'Claude', profile_id: 'claude' }], workspaces: [], routines: [] },
    busy: false,
    onSubmit: () => {},
    onCancel: () => {},
  }))
  assert.ok(harness.renderer.textOf(formTree).includes('将自动继承当前最新全局委派职责，后续可为该伙伴独立修改。'))

  // If global delegation fetch fails, createBot still succeeds without sending delegation (backend fallback)
  const fallbackHarness = buildClientHarness({
    onFetchHost: async path => {
      if (path === '/api/kode/delegation-roles') return { ok: false, status: 503, json: async () => ({ error: 'unavailable' }) }
      return null
    },
    onBotsCall: async body => {
      if (body?.action === 'upsert') return { bots: [{ ...body.bot, id: 'bot-new-2' }], saved_id: 'bot-new-2' }
      return { bots: [] }
    },
  })
  fallbackHarness.scope.publishBots({ data: { bots: [] }, error: '' })
  await fallbackHarness.scope.createBot({ name: '兜底助手', backend_key: 'claude', persona: '帮忙做事' }, [])
  const fallbackUpsert = fallbackHarness.botsCalls.find(c => c.action === 'upsert')
  assert.equal('delegation' in fallbackUpsert.bot, false)
})

test('BotSettingsPage Memory tab shows partner overview, updates policy, and jumps to Shared Memory with preselected scope', async () => {
  const bot = { id: 'bot-mem', name: '记忆助手', backend_key: 'claude', permission_ceiling: 'default', memory: null }
  let savedBot = bot
  const harness = buildClientHarness({
    globalMemoryEnabled: true,
    memorySummaryData: {
      pending: [
        { id: 'p1', scope: 'bot:bot-mem', title: '待审1', body: '内容', subject: { type: 'bot', bot_id: 'bot-mem', bot_name: '记忆助手' } },
        { id: 'p2', scope: 'project:kode', title: '其他项目', body: '内容' },
      ],
      stats: { pending: 2, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [{ author: 'bot:bot-mem', energy: 12.5, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } }],
    },
    memoryFactsByScope: {
      'bot:bot-mem': [
        { id: 'f1', scope: 'bot:bot-mem', title: '规则 1', body: '正文 1' },
        { id: 'f2', scope: 'bot:bot-mem', title: '规则 2', body: '正文 2' },
        { id: 'f3', scope: 'bot:bot-mem', title: '规则 3', body: '正文 3' },
      ],
    },
    onBotsCall: async body => {
      if (body?.action === 'upsert') {
        savedBot = { ...bot, ...body.bot }
        return { bots: [savedBot], saved_id: bot.id }
      }
      return { bots: [savedBot] }
    },
  })
  harness.scope.publishMemory({
    data: {
      pending: [
        { id: 'p1', scope: 'bot:bot-mem', title: '待审1', body: '内容', subject: { type: 'bot', bot_id: 'bot-mem', bot_name: '记忆助手' } },
        { id: 'p2', scope: 'project:kode', title: '其他项目', body: '内容' },
      ],
      stats: { pending: 2, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [{ author: 'bot:bot-mem', energy: 12.5, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } }],
    },
    error: '', recoveryNeeded: false, loaded: true,
  })
  const data = { agents: [{ backend_key: 'claude', name: 'Claude Code', profile_id: 'claude' }], workspaces: [] }
  const render = () => harness.renderer.expand(harness.renderer.h(harness.scope.BotSettingsPage, { bot: savedBot, data, initialTab: 'memory' }))

  let tree = render()
  await settle()
  tree = render()

  const renderedText = harness.renderer.textOf(tree)
  assert.ok(renderedText.includes('本伙伴专属记忆概览'))
  assert.ok(renderedText.includes('12.5 / 15'))
  const statVals = harness.renderer.findAll(tree, n => n.props?.className === 'kode-bot-memory-stat-val').map(harness.renderer.textOf)
  assert.deepEqual(statVals, ['3', '1'], 'shows 3 approved bot facts and 1 pending bot proposal')
  const progressBar = harness.renderer.findAll(tree, n => n.props?.role === 'progressbar')[0]
  assert.equal(progressBar.props['aria-valuenow'], 12.5)
  assert.equal(progressBar.props['aria-valuemax'], 15)

  // bot-profile.js:2121 exact match prefers bot:<id> over auto_digest:<id> and ignores auto_digest: on fallback
  harness.scope.publishMemory({
    data: {
      pending: [],
      stats: { pending: 0, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [
        { author: 'auto_digest:bot-mem', energy: 2.0, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } },
        { author: 'bot:bot-mem', energy: 11.5, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } },
      ],
    },
    error: '', recoveryNeeded: false, loaded: true,
  })
  tree = render()
  assert.ok(harness.renderer.textOf(tree).includes('11.5 / 15'), 'exact bot:<id> row wins over preceding auto_digest:<id> row')
  assert.equal(harness.renderer.findAll(tree, n => n.props?.role === 'progressbar')[0].props['aria-valuenow'], 11.5)

  harness.scope.publishMemory({
    data: {
      pending: [],
      stats: { pending: 0, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [
        { author: 'auto_digest:bot-mem', energy: 2.0, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } },
      ],
    },
    error: '', recoveryNeeded: false, loaded: true,
  })
  tree = render()
  assert.ok(harness.renderer.textOf(tree).includes('15.0 / 15'), 'fallback skips auto_digest:* rows instead of mistaking them for the partner')

  harness.scope.publishMemory({
    data: {
      pending: [],
      stats: { pending: 0, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [
        { author: 'legacy-session:bot-mem', energy: 9.0, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } },
      ],
    },
    error: '', recoveryNeeded: false, loaded: true,
  })
  tree = render()
  assert.ok(harness.renderer.textOf(tree).includes('9.0 / 15'), 'fallback still matches non-auto_digest legacy rows by subject.bot_id')

  // Restore original summary before continuing policy test
  harness.scope.publishMemory({
    data: {
      pending: [
        { id: 'p1', scope: 'bot:bot-mem', title: '待审1', body: '内容', subject: { type: 'bot', bot_id: 'bot-mem', bot_name: '记忆助手' } },
        { id: 'p2', scope: 'project:kode', title: '其他项目', body: '内容' },
      ],
      stats: { pending: 2, facts: 5, active_facts: 5 },
      max_energy: 15,
      energy_by_author: [{ author: 'bot:bot-mem', energy: 12.5, max: 15, subject: { type: 'bot', bot_id: 'bot-mem' } }],
    },
    error: '', recoveryNeeded: false, loaded: true,
  })
  tree = render()

  // Toggle memory policy options
  const clickRadio = label => {
    const btn = harness.renderer.findAll(tree, n => n.type === 'button' && n.props.role === 'radio' && harness.renderer.textOf(n) === label)[0]
    assert.ok(btn, `radio ${label} exists`)
    btn.props.onClick()
    tree = render()
  }
  clickRadio('独立开启')
  clickRadio('关闭自动召回')
  clickRadio('仅伙伴专属')

  const saveBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '保存更改')[0]
  assert.equal(saveBtn.props.disabled, false)
  await saveBtn.props.onClick()
  await settle()

  const upsert = plain(harness.botsCalls.find(c => c.action === 'upsert'))
  assert.deepEqual(upsert.bot.memory, { enabled: true, autoRecall: false, defaultScope: 'bot' })

  // Click 在共享记忆中查看 → and verify KodeMemoryPage consumes target scope/tab
  const jumpBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '在共享记忆中查看 →')[0]
  assert.ok(jumpBtn)
  jumpBtn.props.onClick()
  assert.deepEqual(plain(harness.openMemoryCalls), [{ scope: 'bot:bot-mem', tab: 'facts' }])

  // Mount KodeMemoryPage and verify it opens on facts tab with scope=bot:bot-mem preselected
  let memTree = harness.renderer.expand(harness.renderer.h(harness.scope.KodeMemoryPage, {}), 'memory-page')
  await settle()
  memTree = harness.renderer.expand(harness.renderer.h(harness.scope.KodeMemoryPage, {}), 'memory-page')
  const scopeSelect = harness.renderer.findAll(memTree, n => n.type === 'select' && n.props['aria-label'] === '按作用域筛选')[0]
  assert.ok(scopeSelect, 'KodeMemoryPage opened directly on facts tab with scope filter')
  assert.equal(scopeSelect.props.value, 'bot:bot-mem')
  assert.ok(
    harness.memoryCalls.some(c => c.path.includes('view=facts') && c.path.includes('scope=bot%3Abot-mem')),
    'KodeMemoryPage queried facts filtered by bot:bot-mem',
  )
})

test('resolveEffectiveMemoryConfig and delegationTriggerInput honor per-bot overrides', () => {
  // Global memory off, bot forces enabled
  assert.deepEqual(
    resolveEffectiveMemoryConfig({ memory_enabled: false }, { memoryConfig: { enabled: true, autoRecall: null, defaultScope: 'bot', botId: 'b1' } }),
    { enabled: true, autoRecall: true, defaultScope: 'bot', botId: 'b1' },
  )
  // Global memory on, bot disables memory -> autoRecall also false
  assert.deepEqual(
    resolveEffectiveMemoryConfig({ memory_enabled: true }, { memoryConfig: { enabled: false, autoRecall: true } }),
    { enabled: false, autoRecall: false, defaultScope: null, botId: null },
  )
  // Global memory on, bot follows enabled but turns off autoRecall
  assert.deepEqual(
    resolveEffectiveMemoryConfig({ memory_enabled: true }, { memoryConfig: { enabled: null, autoRecall: false } }),
    { enabled: true, autoRecall: false, defaultScope: null, botId: null },
  )
  // Top-level catalog.botId fallback when memoryConfig omits botId
  assert.deepEqual(
    resolveEffectiveMemoryConfig({ memory_enabled: true }, { botId: 'b-top', memoryConfig: { enabled: null, autoRecall: false, defaultScope: 'bot' } }),
    { enabled: true, autoRecall: false, defaultScope: 'bot', botId: 'b-top' },
  )

  const globalSettings = {
    messaging_enabled: true,
    delegation_trigger_prompt: 'Global rule.',
    default_delegation_trigger_prompt: 'Built-in default.',
  }
  assert.equal(delegationTriggerPolicy(globalSettings, { delegationEnabled: false }), undefined)
  assert.equal(delegationTriggerInput(globalSettings, { codex: false, catalog: { delegationEnabled: false, delegationTrigger: 'Custom.' } }), undefined)
  assert.deepEqual(delegationTriggerPolicy(globalSettings, { delegationTrigger: { prompt: 'Bot custom trigger.' } }), { prompt: 'Bot custom trigger.' })
  const customInput = delegationTriggerInput(globalSettings, { codex: false, catalog: { delegationTrigger: 'Bot string trigger.' } })
  assert.match(customInput.text, /Bot string trigger\./)
  assert.doesNotMatch(customInput.text, /Global rule\./)
})

test('AgentRuntimeAdapter.stream honors per-bot memoryConfig and delegationTrigger/delegationEnabled', async () => {
  const runScenario = async ({ settings, catalog }) => {
    const turnInputs = []
    const toolCalls = []
    const session = createTestSession('s1', [], { ...createTestSession('s1').header, cwd: '/tmp/work' })
    const agent = {
      id: 's1',
      session,
      ctx: {
        get: () => undefined,
        parallel: async () => {},
        sessions: { flush: async () => {} },
        tools: {
          execute: async exec => {
            toolCalls.push(exec.name)
            if (exec.name === 'memory_context') {
              return { isError: false, content: [{ type: 'text', text: JSON.stringify({ scope: 'bot:b1', hits: [{ id: 'h1', scope: 'bot:b1', kind: 'recipe', snippet: 'Use npm test' }] }) }] }
            }
            if (exec.name === 'memory_search') {
              return { isError: false, content: [{ type: 'text', text: JSON.stringify({ hits: [{ id: 'h2', scope: 'bot:b1', kind: 'gotcha', snippet: 'Check port 9870', score: 0.9 }] }) }] }
            }
            return { isError: false, content: [{ type: 'text', text: '{}' }] }
          },
        },
      },
    }
    const profile = { id: 'p1', name: 'Codex', type: 'codex' }
    let binding = { profile, threadId: 't1', seenInputs: [] }
    const profiles = {
      list: () => [profile],
      binding: () => binding,
      bind: async () => binding,
      patchBinding: async (_id, patch) => { binding = { ...binding, ...patch }; return binding },
    }
    const ctx = {
      agents: { get: () => agent },
      sessions: { get: () => session },
      sessionProjections: { stateOf: (_s, key) => key === 'kodeHistoryEdits' ? undefined : ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) },
      logger: console,
      on: () => {},
    }
    const adapter = new AgentRuntimeAdapter(ctx, profiles, {
      recordNative() {},
      integrationSettings: async () => settings,
      sessionToolsCatalog: async () => catalog,
    })
    adapter.live.set('s1', {
      rpc: { closed: false },
      tools: [
        { name: 'memory_search' },
        { name: 'memory_context' },
        { name: 'kode_sessions_create' },
      ],
      nativeCalls: new Set(),
      autoCompactRevision: -1,
      async *turn(input) {
        turnInputs.push(input)
        yield { method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }
      },
      async close() {},
    })
    const message = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '排查 agent-runtime memoryConfig 逻辑' }] }
    for await (const _chunk of adapter.stream({
      sessionId: 's1',
      provider: 'kode-agent-p1',
      model: 'gpt-5',
      signal: AbortSignal.timeout(3000),
      messages: [message],
      tools: [{ name: 'memory_search' }, { name: 'memory_context' }, { name: 'kode_sessions_create' }],
    })) {}
    return { turnInputs: turnInputs[0] ?? [], toolCalls }
  }

  // Case 1: Global memory ON, bot disables memory & disables delegation
  const c1 = await runScenario({
    settings: { memory_enabled: true, messaging_enabled: true, delegation_trigger_prompt: 'Global trigger' },
    catalog: { memoryConfig: { enabled: false, autoRecall: true }, delegationEnabled: false, delegationTrigger: 'Bot trigger' },
  })
  assert.deepEqual(c1.toolCalls, [], 'no memory_context or memory_search called when bot disables memory')
  assert.ok(!c1.turnInputs.some(p => p.text?.includes('<kode-memory>')), 'no memory prompt injected')
  assert.ok(!c1.turnInputs.some(p => p.text?.includes('[Kode delegation rule')), 'no delegation trigger injected when disabled')

  // Case 2: Global memory OFF, bot enables memory with autoRecall OFF, plus custom delegationTrigger
  const c2 = await runScenario({
    settings: { memory_enabled: false, messaging_enabled: true, delegation_trigger_prompt: 'Global trigger' },
    catalog: {
      memoryConfig: { enabled: true, autoRecall: false, defaultScope: 'bot', botId: 'b1' },
      delegationEnabled: true,
      delegationTrigger: { prompt: 'Per-bot delegation rule!' },
    },
  })
  assert.deepEqual(c2.toolCalls, [], 'autoRecall=false skips both startup readMemoryContext and maybeAutoRecall')
  const memPrompt2 = c2.turnInputs.find(p => p.text?.includes('<kode-memory>'))
  assert.ok(memPrompt2, 'memory prompt is still injected when bot enables memory even if global is off')
  assert.match(memPrompt2.text, /scope=`bot:b1`/)
  const trig2 = c2.turnInputs.find(p => p.text?.includes('[Kode delegation rule'))
  assert.ok(trig2)
  assert.match(trig2.text, /Per-bot delegation rule!/)
  assert.doesNotMatch(trig2.text, /Global trigger/)

  // Case 3: Global memory OFF, bot enables memory with autoRecall ON -> calls memory_context & memory_search
  const c3 = await runScenario({
    settings: { memory_enabled: false, messaging_enabled: true, delegation_trigger_prompt: 'Global trigger' },
    catalog: { memoryConfig: { enabled: true, autoRecall: true, defaultScope: 'bot', botId: 'b1' } },
  })
  assert.ok(c3.toolCalls.includes('memory_context'), 'readMemoryContext runs when bot enables memory+autoRecall')
  assert.ok(c3.toolCalls.includes('memory_search'), 'maybeAutoRecall runs when bot enables memory+autoRecall')
})

test('session-create resolves role_id from caller bot delegationRoles in session catalog over global roles', async () => {
  let state = null, revision = 0, creator
  const selections = []
  const client = {
    call: async (path, update) => {
      if (path.endsWith('/delegation-roles')) {
        return {
          revision: 1,
          value: {
            version: 1,
            roles: [{ id: 'global-only', name: '全局职责', description: '全局', profileId: 'worker-a', enabled: true }],
          },
        }
      }
      if (!update) return { value: state && structuredClone(state), revision }
      state = structuredClone(update.value)
      return { value: state, revision: ++revision }
    },
  }
  const binding = {}
  const profileA = { id: 'worker-a', name: 'Worker A', type: 'codex', executable: process.execPath }
  const profileB = { id: 'worker-b', name: 'Worker B', type: 'codex', executable: process.execPath }
  const agent = {
    id: '', session: { header: { cwd: '/example/project' } },
    selectModel(v) { selections.push(v) },
    followup() {},
    ctx: { sessions: { flush: async () => {} } },
  }
  let callerCatalog = {
    delegationEnabled: true,
    delegationRoles: [
      { id: 'bot-qa', name: '伙伴 QA', description: '专属测试', profileId: 'worker-b', model: 'model-b', enabled: true },
    ],
  }
  const services = {
    agents: { get: () => agent },
    kodeMessagingTools: { readCatalog: async () => callerCatalog },
    kodeAgents: {
      profiles: { list: () => [profileA, profileB], binding: id => binding[id], bind: async (id, pid) => binding[id] = { profile: pid === 'worker-b' ? profileB : profileA } },
      hasRuntime: () => true,
      recordBinding() {},
      adapter: { listModels: async () => [{ id: 'model-b', isDefault: true }] },
    },
    workspaceRegistry: { list: () => [{ id: 'ws1', path: '/example/project', title: 'Project' }] },
    sessionController: {
      create: async req => { agent.id = req.sessionId; return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
    permissionPresets: { set() {} },
  }
  installSessionCreator({ get: name => services[name], provide: (_name, value) => { creator = value }, effect() {} }, client, 'host.test')
  const source = {
    id: 'bot-main-session',
    session: { header: { cwd: '/example/project' } },
    ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write' }) } : undefined },
  }

  // Bot's own role_id succeeds and routes to worker-b / model-b
  const created = await creator.create({ title: 'QA-Verify Bot', task: 'Run tests', role_id: 'bot-qa', idempotency_key: 'k-bot-1' }, source)
  assert.equal(created.role_id, 'bot-qa')
  assert.equal(created.profile_id, 'worker-b')
  assert.equal(created.model, 'model-b')

  // Global-only role is not visible to this bot that has its own delegationRoles
  await assert.rejects(
    creator.create({ title: 'Global-Role Test', task: 'Try global', role_id: 'global-only', idempotency_key: 'k-bot-2' }, source),
    /Delegation role unavailable/,
  )

  // When bot disables delegation, role_id is rejected
  callerCatalog = { delegationEnabled: false, delegationRoles: callerCatalog.delegationRoles }
  await assert.rejects(
    creator.create({ title: 'Disabled-Role Test', task: 'Try disabled', role_id: 'bot-qa', idempotency_key: 'k-bot-3' }, source),
    /Delegation role unavailable/,
  )
})

test('BotSettingsPage skills tab upgrades to 插件与技能 with 4-stat overview, hub jump, exclusive/global separation, inheritToChildren sync and legacy downgrade', async () => {
  const integrationHubSource = fragment('integration-hub')
  const capabilityHubSource = fragment('capability-hub')
  const hubWrites = []
  const openedHub = []
  let hubData = {
    capabilities: { packageToggle: true, botScopedPlugins: true },
    sources: [
      {
        id: 'palm-device-toolkit',
        kind: 'git',
        location: 'https://git.example/palm',
        targets: ['claude'],
        updatedAt: 1000,
        release: 'r1',
        packages: [
          {
            key: 'plugins/palm-device-plugin',
            path: 'plugins/palm-device-plugin',
            name: 'palm-device-plugin',
            version: '1.8.2',
            enabled: true,
            scope: 'bots',
            botIds: ['violet', 'fern'],
            inheritToChildren: false,
            skills: [{ name: 'testx-api' }],
            mcp: [{ name: 'gongfeng', type: 'http' }],
          },
          {
            key: 'plugins/git-workflow-pack',
            path: 'plugins/git-workflow-pack',
            name: 'git-workflow-pack',
            version: '2.1.0',
            enabled: true,
            scope: 'global',
            botIds: [],
            inheritToChildren: false,
            skills: [{ name: 'git-commit' }],
            mcp: [],
          },
        ],
      },
    ],
  }
  const r = createRenderer()
  const bot = {
    id: 'violet',
    name: '薇尔莉特',
    backend_key: 'claude',
    permission_ceiling: 'default',
    main_session_id: 'sess-violet',
    skills: [{ slug: 'testx-api', name: 'testx-api', source: 'local' }],
  }
  const fern = { id: 'fern', name: '菲伦', backend_key: 'claude', permission_ceiling: 'default', skills: [] }
  const scope = {
    React: { Fragment: 'fragment', ...r.hooks },
    ...r.hooks,
    h: r.h,
    AbortController, AbortSignal, URLSearchParams, setTimeout: () => 1, clearTimeout: () => {}, setInterval: () => 1, clearInterval: () => {},
    window: { addEventListener() {}, removeEventListener() {}, dispatchEvent() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m)) : key,
    kodeEmbedded: () => false,
    transport: { current: 'local', path: p => p },
    parseHostJson: res => res.json(),
    fetchHost: async (path, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : null
      if (path.startsWith('/api/kode/agent-hub')) {
        hubWrites.push(body)
        if (body?.action === 'set-package-scope') {
          const pkg = hubData.sources[0].packages.find(p => p.key === body.packageKey)
          if (pkg) { pkg.scope = body.scope; pkg.botIds = body.botIds; pkg.inheritToChildren = body.inheritToChildren }
        }
        return { ok: true, status: 200, json: async () => structuredClone(hubData) }
      }
      return { ok: true, status: 200, json: async () => ({}) }
    },
    botsCall: async () => ({ bots: [bot, fern] }),
    useWatches: () => ({ data: { tasks: [], watches: [], runs: [] }, error: '' }),
    useAvatarLibrary: () => ({ avatars: [], loaded: true, error: '' }),
    useAvatarRules: () => ({ rules: [] }),
    avatarContext: null,
    avatarSnapshot: { loaded: false, avatars: [] },
    avatarPending: false,
    loadAvatars: async () => {},
    emptyAvatarSubscribe: () => () => {},
    emptyAvatarStatuses: new Map(),
    AgentAvatar: 'AgentAvatar',
    openHubPage: target => openedHub.push(target),
    openSettings: () => {},
    Button: 'Button', Modal: 'Modal', SelectField: 'SelectField', SettingsTag: 'SettingsTag', SettingsTitle: 'SettingsTitle',
    Failure: 'Failure', LoadingStatus: 'LoadingStatus', SkeletonRows: 'SkeletonRows', SkeletonBar: 'SkeletonBar',
    BotAvatar: 'BotAvatar', BotModelPicker: 'BotModelPicker', BotWorkspacePicker: 'BotWorkspacePicker', BotConnectorsPanel: 'BotConnectorsPanel',
    BotsKanbanBoard: 'BotsKanbanBoard', BotWatches: 'BotWatches', SkillGlyph: 'SkillGlyph',
    IconPlusOutlineRegular: 'IconPlus', IconWarningOutlineRegular: 'IconWarn', IconSearchOutlineRegular: 'IconSearch',
    IconCheckOutlineRegular: 'IconCheck', IconCloseOutlineRegular: 'IconClose', IconInfoOutlineRegular: 'IconInfo',
    IconLoadingOutlineRegular: 'IconSpin', IconRefreshOutlineRegular: 'IconRefresh', IconPluginPinwheelOutlineRegular: 'IconPlug',
    IconClockOutlineRegular: 'IconClock', IconGlobeOutlineRegular: 'IconGlobe', IconGaugeOutlineRegular: 'IconGauge',
    navigationStrokeWidth: 1.5,
    sidebarIconSize: 18,
  }
  const botProfileSlice = botProfileSource.replace(/async function botsCall\(body\) \{[\s\S]*?\n  \}/, '')
  vm.runInNewContext([
    integrationHubSource,
    botStatusSource,
    botProfileSlice,
    capabilityHubSource,
    'Object.assign(globalThis, { publishHubData, BOT_SETTINGS_TABS, normalizeBotSettingsTab, BotSettingsPage, BotCapabilitiesPanel })',
  ].join('\n'), scope)

  assert.equal(scope.BOT_SETTINGS_TABS.find(([id]) => id === 'skills')?.[1], '插件与技能')
  assert.equal(scope.normalizeBotSettingsTab('plugins'), 'skills')
  assert.equal(scope.normalizeBotSettingsTab('capabilities'), 'skills')

  scope.publishHubData('local', structuredClone(hubData))
  const data = { bots: [bot, fern], agents: [{ backend_key: 'claude', name: 'Claude Code', profile_id: 'claude' }], workspaces: [] }
  const render = () => r.expand(r.h(scope.BotSettingsPage, { bot, data, initialTab: 'skills', slots: {} }))

  let tree = render()
  const txt = r.textOf(tree)
  assert.match(txt, /本伙伴能力概览/)
  assert.match(txt, /普通工作区只加载全局能力，不加载伙伴专属插件/)
  assert.match(txt, /palm-device-plugin/)
  assert.match(txt, /git-workflow-pack/)
  assert.match(txt, /全局继承/)
  assert.match(txt, /同名技能冲突/)

  // 4-stat overview bar: 1 exclusive, 1 global, 1 standalone skill, 1 MCP
  const stats = r.findAll(tree, n => n.props?.className?.includes('kode-bot-memory-stat-val')).map(r.textOf)
  assert.deepEqual(stats.slice(0, 3), ['1', '1', '1'])

  // Jump button goes to Hub filtered to this bot
  const jumpBtn = r.findAll(tree, n => n.type === 'Button' && r.textOf(n) === '在插件与技能中心管理 →')[0]
  assert.ok(jumpBtn)
  jumpBtn.props.onClick()
  assert.deepEqual(plain(openedHub.at(-1)), { tab: 'installed', botId: 'violet' })

  // Toggle inheritToChildren switch on exclusive plugin -> calls set-package-scope with inheritToChildren: true
  const inheritSw = r.findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && /子会话与定时 Watch 继承/.test(n.props['aria-label'] || ''))[0]
  assert.equal(inheritSw.props['aria-checked'], false)
  inheritSw.props.onClick({ preventDefault() {}, stopPropagation() {} })
  await settle()
  assert.equal(hubWrites.at(-1).action, 'set-package-scope')
  assert.equal(hubWrites.at(-1).inheritToChildren, true)

  // Turn off exclusive plugin switch for violet -> removes ONLY violet, keeps fern!
  tree = render()
  const removeSw = r.findAll(tree, n => n.type === 'button' && n.props?.role === 'switch' && /从 薇尔莉特 移出/.test(n.props['aria-label'] || ''))[0]
  assert.ok(removeSw)
  removeSw.props.onClick({ preventDefault() {}, stopPropagation() {} })
  await settle()
  assert.equal(hubWrites.at(-1).action, 'set-package-scope')
  assert.deepEqual(Array.from(hubWrites.at(-1).botIds), ['fern'], 'removing plugin from violet preserves fern')

  // Legacy backend downgrade banner
  hubData.capabilities.botScopedPlugins = false
  scope.publishHubData('local', structuredClone(hubData))
  tree = render()
  assert.match(r.textOf(tree), /更新 Kode 服务后即可为本伙伴独立启停专属插件/)
})

test('delegationTriggerPolicy, shouldReadDelegationTrigger, and DelegationTriggerSettings honor delegation_auto_scope', async () => {
  const settings = {
    messaging_enabled: true,
    delegation_trigger_prompt: 'Global rule.',
    default_delegation_trigger_prompt: 'Built-in default.',
    delegation_auto_scope: 'partners',
  }
  // Plain session under partners scope gets no auto-trigger rule
  assert.equal(delegationTriggerPolicy(settings, { botId: null, delegationEnabled: true, delegationAutoScope: 'partners', delegationAutoTrigger: false }), undefined)
  assert.equal(delegationTriggerInput(settings, { codex: false, catalog: { botId: null, delegationEnabled: true, delegationAutoScope: 'partners', delegationAutoTrigger: false } }), undefined)
  // Missing catalog under partners scope fails closed (does not leak global rule to plain sessions)
  assert.equal(delegationTriggerPolicy(settings, undefined), undefined)
  assert.equal(delegationTriggerInput(settings, { codex: false, catalog: undefined }), undefined)
  // Partner session under partners scope gets trigger rule (even without explicit delegationAutoTrigger)
  assert.deepEqual(
    delegationTriggerPolicy(settings, { botId: 'b1' }),
    { prompt: 'Global rule.' },
  )
  assert.deepEqual(
    delegationTriggerPolicy(settings, { botId: 'b1', delegationEnabled: true, delegationAutoScope: 'partners', delegationAutoTrigger: true, delegationTrigger: { prompt: 'Partner rule.' } }),
    { prompt: 'Partner rule.' },
  )
  // Explicit scope suppresses auto-trigger even without catalog.delegationAutoTrigger, unless explicitly forced true by a partner
  assert.equal(delegationTriggerPolicy({ ...settings, delegation_auto_scope: 'explicit' }, undefined), undefined)
  assert.deepEqual(
    delegationTriggerPolicy({ ...settings, delegation_auto_scope: 'explicit' }, { botId: 'b1', delegationEnabled: true, delegationAutoScope: 'explicit', delegationAutoTrigger: true, delegationTrigger: { prompt: 'Forced bot.' } }),
    { prompt: 'Forced bot.' },
  )
  // Child session with parentSession never reads delegation trigger
  const msg = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }
  const tools = [{ name: 'kode_sessions_create' }]
  assert.equal(shouldReadDelegationTrigger({ header: { parentSession: 'root' } }, [msg], tools, false), false)
  assert.equal(shouldReadDelegationTrigger({ header: {} }, [msg], tools, false), true)

  // DelegationTriggerSettings renders auto scope radiogroup and updates delegation_auto_scope
  const updates = []
  const harness = buildClientHarness({
    globalAutoScope: 'partners',
    globalTriggerPrompt: 'Custom rule',
    onIntegrationUpdate: payload => { updates.push(payload); return { settings: payload.settings } },
  })
  const tree = harness.renderer.expand(harness.renderer.h(harness.scope.DelegationTriggerSettings, { embedded: true }))
  const radios = harness.renderer.findAll(tree, n => n.type === 'button' && n.props?.role === 'radio')
  assert.deepEqual(radios.map(harness.renderer.textOf), ['仅伙伴', '仅显式触发', '全部顶层会话'])
  assert.equal(radios[0].props['aria-checked'], true)
  radios[1].props.onClick()
  assert.deepEqual(plain(updates), [{ action: 'configure', settings: { delegation_auto_scope: 'explicit' } }])

  // BotDelegationTab reflects explicit global scope when partner is set to follow global
  const explicitHarness = buildClientHarness({ globalAutoScope: 'explicit' })
  const botTree = explicitHarness.renderer.expand(explicitHarness.renderer.h(explicitHarness.scope.BotDelegationTab, {
    bot: { id: 'b1', name: 'PM', backend_key: 'claude' },
    draft: { delegation: { enabled: null, triggerPrompt: null, roles: [] } },
    busy: false,
    onChange: () => {},
  }))
  await settle()
  assert.match(explicitHarness.renderer.textOf(botTree), /当前全局为仅显式触发/)
})

test('BotDelegationTab passes currentBotId for self-loop guard and normalizeBotDelegation strips fallback', async () => {
  const selfBot = {
    id: 'bot-arch',
    name: '主架构师',
    backend_key: 'codex',
    permission_ceiling: 'default',
    delegation: {
      enabled: true,
      triggerPrompt: null,
      roles: [
        { id: 'r-design', name: 'UI 走查', description: '视觉走查', targetKind: 'bot', botId: 'bot-design', botSessionMode: 'child', enabled: true, fallback: { profileId: 'claude' } },
      ],
    },
  }
  const otherBot = { id: 'bot-design', name: '小艺（设计）', backend_key: 'claude', agent: 'Claude Code', model: 'claude-sonnet-4-6' }
  const harness = buildClientHarness({ globalRoles: [] })
  harness.scope.publishBots({ data: { bots: [selfBot, otherBot] }, error: '' })

  // normalizeBotDelegation strips any legacy fallback field
  const normalized = plain(harness.scope.normalizeBotDelegation(selfBot.delegation))
  assert.equal('fallback' in normalized.roles[0], false)

  const data = { agents: [{ backend_key: 'codex', name: 'Codex', profile_id: 'codex' }], workspaces: [] }
  const render = () => harness.renderer.expand(harness.renderer.h(harness.scope.BotSettingsPage, { bot: selfBot, data, initialTab: 'delegation' }))
  let tree = render()
  await settle()
  tree = render()

  // Expand the bot-target role editor and open floating partner picker
  const editBtn = harness.renderer.findAll(tree, n => n.type === 'Button' && harness.renderer.textOf(n) === '编辑')[0]
  assert.ok(editBtn)
  editBtn.props.onClick()
  tree = render()

  const botTrigger = harness.renderer.findAll(tree, n => n.type === 'button' && n.props['aria-label'] === '选择伙伴')[0]
  assert.ok(botTrigger)
  botTrigger.props.onClick()
  tree = render()

  const selfOption = harness.renderer.findAll(tree, n => n.type === 'button' && n.props['data-bot-id'] === 'bot-arch')[0]
  const otherOption = harness.renderer.findAll(tree, n => n.type === 'button' && n.props['data-bot-id'] === 'bot-design')[0]
  assert.ok(selfOption, 'current partner appears in popover list')
  assert.equal(selfOption.props.disabled, true, 'current partner is disabled to prevent self-loop')
  assert.ok(harness.renderer.textOf(selfOption).includes('当前伙伴 · 防自环'))
  assert.equal(otherOption.props.disabled, false)
})

test('empty role catalogs suppress turn and steering rules even on older bridges', () => {
  const settings = { messaging_enabled: true, delegation_trigger_prompt: 'Use a role' }
  const catalog = { delegationAutoTrigger: true, delegationRoles: [] }
  for (const steering of [false, true]) {
    assert.equal(delegationTriggerInput(settings, { catalog, steering }), undefined)
  }
})
