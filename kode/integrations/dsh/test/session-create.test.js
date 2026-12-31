import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerWorktreeApi } from '../src/worktree-api.js'
import { createHash } from 'node:crypto'
import { installSessionCreator, roleCatalogSummary } from '../src/session-create.js'
import { backendProfile } from '../src/workbench-import.js'
import { createTestSession } from './session-fixture.js'
import { botMainPromptProjection } from '../src/bot-main-prompt.js'
function fixture() {
  let state = null, revision = 0, creator, starts = 0
  const selections = [], createdIds = []
  const permissions = [], roles = []
  const client = { call: async (path, update) => {
    if (path.endsWith('/delegation-roles')) return { revision: 1, value: { version: 1, roles: structuredClone(roles) } }
    if (!update) return { value: state && structuredClone(state), revision }
    assert.equal(update.expected_revision, revision)
    state = structuredClone(update.value)
    return { value: state, revision: ++revision }
  } }
  const binding = {}, profile = { id: 'worker', name: '远端代码助手', type: 'codex', executable: process.execPath }
  const agent = { id: '', session: { header: { cwd: '/example/project' } },selectModel(value){ selections.push(value) }, followup: () => { starts++ }, ctx: { sessions: { flush: async () => {} } } }
  const services = {
    agents: { get: id => createdIds.includes(id) ? agent : undefined },
    kodeAgents: { profiles: { list: () => [profile], binding: id => binding[id], bind: async id => binding[id] = { profile } }, hasRuntime: () => true, recordBinding() {}, adapter: { listModels: async () => [{ id: 'real-model', isDefault: true }] } },
    workspaceRegistry: { list: () => [{ id: 'workspace', path: '/example/project', title: '项目' }] },
    sessionController: { create: async request => { createdIds.push(request.sessionId); agent.id = request.sessionId; return { sessionId: request.sessionId } }, resolveAgent: async () => ({ agent }), selectModel: async () => {}, rename: async () => {} },
    permissionPresets: { set: (_session, mode) => permissions.push(mode) },
  }
  installSessionCreator({ get: name => services[name], provide: (_name,value) => creator=value, effect() {} },client,'host.example')
  return { creator, roles, create: (...args) => creator.create(...args), starts: () => starts, permissions, services, agent, selections, createdIds, state: () => structuredClone(state), seed: value => { state = structuredClone(value) } }
}
test('creation retries share one durable identity and submit the task once', async () => {
  const h=fixture(), input={title:'问题排查',task:'请帮我检查环境',idempotency_key:'create-one'}
  const [a,b]=await Promise.all([h.create(input),h.create(input)])
  assert.deepEqual(a,b);assert.equal(h.starts(),1)
  assert.deepEqual(await h.create(input),a);assert.equal(h.starts(),1)
  await assert.rejects(h.create({...input,task:'another task'}),/different task/)
  assert.deepEqual(h.permissions,['workspace-write'])
})
test('creation persists the main bot prompt fingerprint with the bootstrap message exactly once', async () => {
  const h = fixture()
  const create = h.services.sessionController.create
  h.services.sessionController.create = async request => {
    const created = await create(request)
    const session = createTestSession(created.sessionId)
    h.agent.session = createTestSession(created.sessionId, [], { ...session.header, cwd: '/example/project' })
    return created
  }
  const flushed = []
  h.agent.ctx.sessions.flush = async session => { flushed.push(session.snapshotEvents()) }
  const bot_main_prompt = { botId: 'bot-main', hash: createHash('sha256').update('Kit persona').digest('hex') }
  const input = { title: 'Kit', task: 'Kit persona\n\nSay hello', idempotency_key: 'bot-greet', initial_message_source: 'kode-bootstrap', bot_main_prompt }
  const receipt = await h.create(input)
  assert.deepEqual(await h.create(input), receipt)
  assert.equal(h.starts(), 1)
  assert.equal(flushed.length, 1)
  const projection = flushed[0].reduce(botMainPromptProjection.apply, botMainPromptProjection.init())
  assert.deepEqual(botMainPromptProjection.wire.view(projection), bot_main_prompt)
  await assert.rejects(h.create({ ...input, bot_main_prompt: { ...bot_main_prompt, botId: 'other' } }), /different task/)
})
test('new helper cannot escalate a read-only caller',async()=>{
  const h=fixture(), source={id:'reader',session:{header:{}},ctx:{get:name=>name==='sandboxPolicy'?{resolve:()=>({mode:'read-only'})}:undefined}}
  await assert.rejects(h.create({title:'helper',task:'inspect',idempotency_key:'deny',permission:'danger-full-access'},source),/cannot escalate/)
  assert.equal(h.starts(),0)
})
test('danger-full-access caller grants danger-full-access to created child sessions',async()=>{
  const h=fixture(), source={id:'boss',session:{header:{}},ctx:{get:name=>name==='sandboxPolicy'?{resolve:()=>({mode:'danger-full-access'})}:undefined}}
  const result=await h.create({title:'helper',task:'fix',idempotency_key:'grant-full'},source)
  assert.equal(result.status,'ready');assert.deepEqual(h.permissions,['danger-full-access'])
})
test('trusted host creation without source grants danger-full-access while workspace-write caller cannot escalate',async()=>{
  const h=fixture()
  const ownerResult=await h.create({title:'Owner Bot',task:'fix',idempotency_key:'owner-full',permission:'danger-full-access'})
  assert.equal(ownerResult.status,'started');assert.deepEqual(h.permissions,['danger-full-access'])
  const writer={id:'writer',session:{header:{}},ctx:{get:name=>name==='sandboxPolicy'?{resolve:()=>({mode:'workspace-write'})}:undefined}}
  await assert.rejects(h.create({title:'helper',task:'fix',idempotency_key:'deny-writer',permission:'danger-full-access'},writer),/cannot escalate/)
  assert.deepEqual(h.permissions,['danger-full-access'])
})
test('model-created helper waits for its durable peer assignment and inherits read-only policy',async()=>{
  const h=fixture(), source={id:'reader',session:{header:{}},ctx:{get:name=>name==='sandboxPolicy'?{resolve:()=>({mode:'read-only'})}:undefined}}
  const result=await h.create({title:'helper',task:'inspect',idempotency_key:'delegate'},source)
  assert.equal(result.status,'ready');assert.equal(h.starts(),0);assert.deepEqual(h.permissions,['read-only'])
})
test('Kode declarations select the protocol while preserving custom executable names',()=>{
  assert.deepEqual(backendProfile('team-worker',{command:'/example/tcodex',args:[],mcp_setup:{style:'codex'}}),{id:'kode-team-worker',name:'team-worker',type:'codex',executable:'/example/tcodex',args:[]})
  assert.equal(backendProfile('worker',{command:'worker',enabled:false,mcp_setup:{style:'claude'}}),undefined)
  assert.equal(backendProfile('company-buddy',{command:'company-cli',mcp_setup:{style:'codebuddy'}}).type,'codebuddy')
})

test('creation never selects the first of multiple target workspaces',async()=>{
  let creator, created=0
  const profiles={list:()=>[{id:'worker',name:'Worker',type:'codex'}],reload:async()=>{}}
  let value=null,revision=0
  const client={call:async(_path,body)=>body?({value:value=structuredClone(body.value),revision:++revision}):({value:structuredClone(value),revision})}
  const workspaces=[{id:'a',title:'A',path:'/example/a'},{id:'b',title:'B',path:'/example/b'}]
  const ctx={get:name=>name==='kodeAgents'?{profiles,hasRuntime:()=>true}:name==='workspaceRegistry'?{list:()=>workspaces,get:id=>workspaces.find(row=>row.id===id)}:name==='sessionController'?{create:async()=>{created++}}:undefined,provide:(_key,service)=>creator=service,effect(){}}
  installSessionCreator(ctx,client,'server.example')
  await assert.rejects(creator.create({title:'Helper',task:'Inspect',idempotency_key:'no-workspace'}),/Select a Kode workspace/)
  await assert.rejects(creator.create({title:'Helper',task:'Inspect',workspace_id:'local-only-id',idempotency_key:'wrong-host'}),/does not exist on this execution Host/)
  assert.equal(created,0)
})

const readOnlySource = () => ({ id: 'reader', session: { header: {} }, ctx: { get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'read-only' }) } : undefined } })
test('Agent titles normalize intent and reject only empty details', async () => {
  const input = { task: 'Inspect a workspace', idempotency_key: 'naming' }
  const local = fixture(), source = readOnlySource(), renames = []
  local.services.sessionController.rename = async ({ title }) => renames.push(title)
  assert.throws(() => local.create({ ...input, title: '\n\0 ' }, source), { status: 400 })
  assert.deepEqual(local.createdIds, [])
  assert.equal(local.state(), null, 'an invalid name must not consume the creation key')
  assert.equal((await local.create({ ...input, title: 'Bug-SSH Workspace Resume' }, source)).title, 'Bug-SSH Workspace Resume')
  assert.deepEqual(renames, ['Bug-SSH Workspace Resume'])

  const remote = fixture(), target = { ...input, requester: 'source.example/session-a' }
  assert.equal((await remote.create({ ...target, title: '评审-移动同步' })).title, 'MR-移动同步')
  assert.equal((await fixture().create({ ...input, title: 'Memory Graph Node Size', intent: 'bug' }, source)).title, 'Bug-Memory Graph Node Size')

  const owner = fixture(), title = 'The exact title entered by a human'
  const existing = await owner.create({ ...input, title })
  assert.equal(existing.title, title)
  const state = owner.state()
  const previousKey = createHash('sha256').update('owner:naming').digest('hex')
  const agentKey = createHash('sha256').update('reader:naming').digest('hex')
  owner.seed({ ...state, creations: { [agentKey]: state.creations[previousKey] } })
  assert.deepEqual(await owner.create({ ...input, title }, source), existing)
  assert.equal(owner.createdIds.length, 1, 'legacy creations must still be retryable without another session')
})

test('creation promotes the official executor and applies read-only permission to both sessions', async () => {
  const h = fixture(), native = { ...h.agent, session: { header: { cwd: '/example/project' } } }
  delete h.agent.selectModel
  let promoted = 0
  h.services.kodeNativeFactory = { promote: async (agent, selection) => {
    assert.equal(agent, h.agent); assert.equal(selection.model, 'real-model'); promoted++
    native.id = agent.id
    return native
  } }
  const result = await h.create({ title: 'Helper', task: 'Inspect', idempotency_key: 'promote' }, readOnlySource())
  assert.equal(promoted, 1); assert.equal(result.status, 'ready'); assert.equal(h.starts(), 0)
  assert.deepEqual(h.permissions, ['read-only', 'read-only'])
  assert.deepEqual(h.selections, [{ provider: 'kode-agent-worker', model: 'real-model' }])
})
test('failed promotion recovers the same half-created identity and submits once on retry', async () => {
  const h = fixture(), select = h.agent.selectModel
  delete h.agent.selectModel
  const input = { title: 'Helper', task: 'Inspect', model: 'real-model', idempotency_key: 'recover' }
  let attempt = 0
  h.services.kodeNativeFactory = { promote: async agent => {
    if (++attempt === 1) throw new Error('fixture promotion failed')
    agent.selectModel = select
    return agent
  } }
  await assert.rejects(h.create(input), /promotion failed/)
  const prior = Object.values(h.state().creations)[0]
  assert.equal(prior.stage, 'prepared'); assert.equal(h.starts(), 0)
  const result = await h.create(input)
  assert.equal(result.address.session_id, prior.sessionId)
  assert.deepEqual(h.createdIds, [prior.sessionId])
  assert.equal(Object.values(h.state().creations)[0].inputId, prior.inputId)
  assert.equal(h.starts(), 1); assert.deepEqual(await h.create(input), result); assert.equal(h.starts(), 1)
})
test('explicit models are validated and passed as discovery hints without changing the shared profile', async () => {
  const h = fixture(), probes = []
  h.services.kodeAgents.adapter.listModels = async (...args) => { probes.push(args); return [{ id: 'default-model', isDefault: true }, { id: 'deepseek-v4.1-flash', name: 'Flash' }] }
  const result = await h.create({ title: 'Helper', task: 'Inspect', model: 'deepseek-v4.1-flash', idempotency_key: 'model' })
  assert.equal(probes[0][2], 'deepseek-v4.1-flash'); assert.equal(result.model, 'deepseek-v4.1-flash')
  assert.equal(h.selections[0].model, result.model)
  assert.equal(h.services.kodeAgents.profiles.list()[0].defaultModel, undefined)
  await assert.rejects(h.create({ title: 'Helper', task: 'Inspect', model: 'other', idempotency_key: 'model' }), /different task/)
})
test('unadvertised models fail before creating a session and never fall back to the default', async () => {
  const h = fixture()
  await assert.rejects(h.create({ title: 'Helper', task: 'Inspect', model: 'missing-model', idempotency_key: 'missing' }), /未公布该模型/)
  assert.equal(h.createdIds.length, 0); assert.equal(h.starts(), 0)
})
test('legacy unsubmitted requests may add a model while retaining their original creation key and input identity', async () => {
  const h = fixture(), input = { title: 'Helper', task: 'Inspect', agent: '远端代码助手', idempotency_key: 'legacy' }
  const digest = value => createHash('sha256').update(value).digest('hex')
  const key = digest('owner:legacy'), identity = { title: input.title, task: input.task, agent: input.agent }
  h.seed({ version: 1, creations: { [key]: { sessionId: 'session-original', inputId: 'input-original', fingerprint: digest(JSON.stringify(identity)), stage: 'prepared' } } })
  const result = await h.create({ ...input, model: 'real-model' })
  assert.equal(result.address.session_id, 'session-original')
  assert.equal(h.state().creations[key].inputId, 'input-original'); assert.equal(h.starts(), 1)
})
test('concurrent retries reject a different model rather than returning another request result', async () => {
  const h = fixture(), gate = Promise.withResolvers()
  h.services.kodeAgents.adapter.listModels = () => gate.promise
  const input = { title: 'Helper', task: 'Inspect', model: 'real-model', idempotency_key: 'inflight' }
  const first = h.create(input)
  await assert.rejects(h.create({ ...input, model: 'different-model' }), /different task/)
  gate.resolve([{ id: 'real-model' }]); await first
  assert.equal(h.starts(), 1)
})
test('a retry retains its resolved default model when the profile default changes', async () => {
  const h = fixture(), profile = h.services.kodeAgents.profiles.list()[0]
  h.services.kodeAgents.adapter.listModels = async () => [{ id: 'real-model', isDefault: true }, { id: 'new-default' }]
  let attempt = 0
  h.services.sessionController.rename = async () => { if (++attempt === 1) throw new Error('fixture rename failed') }
  const input = { title: 'Helper', task: 'Inspect', idempotency_key: 'default-retry' }
  await assert.rejects(h.create(input), /rename failed/)
  profile.defaultModel = 'new-default'
  assert.equal((await h.create(input)).model, 'real-model')
  assert.equal(h.starts(), 1)
})

test('new sessions apply the configured default model, effort and Fast preference', async () => {
  const h = fixture(), profiles = h.services.kodeAgents.profiles, probes = []
  profiles.defaultProfileId = 'worker'
  profiles.defaultModelFor = () => ({ model: 'fast-model', reasoningEffort: 'high', fast: true })
  h.services.kodeAgents.adapter.listModels = async (...args) => {
    probes.push(args)
    return [{ id: 'real-model', isDefault: true }, { id: 'fast-model', ...(args[2] === 'fast-model' ? { reasoningEfforts: [{ id: 'medium' }, { id: 'high' }], defaultReasoningEffort: 'medium', fastCapability: { transport: 'service-tier', tier: 'priority', defaultEnabled: false } } : {}) }]
  }
  h.agent.session = createTestSession('default-model-session')
  h.agent.session = createTestSession('default-model-session', [], { ...h.agent.session.header, cwd: '/example/project' })
  const result = await h.create({ title: 'Helper', task: 'Inspect', idempotency_key: 'default-model' })
  assert.equal(probes[0][2], 'fast-model', 'ACP discovery receives the configured default model')
  assert.equal(result.model, 'fast-model')
  assert.deepEqual(h.selections, [{ provider: 'kode-agent-worker', model: 'fast-model', reasoningEffort: 'high' }])
  const fast = h.agent.session.snapshotEvents().find(event => event.type === 'plugin:kode/model-fast')
  assert.equal(fast.data.fast, true); assert.equal(fast.data.serviceTier, 'priority')
  assert.deepEqual(Object.values(h.state().creations)[0].selection, { model: 'fast-model', reasoningEffort: 'high', fast: true })
})

test('new Cursor sessions apply parameters from a saved bracketed default', async () => {
  const h = fixture(), { profiles, adapter } = h.services.kodeAgents
  profiles.list()[0].type = 'cursor'
  profiles.defaultProfileId = 'worker'
  profiles.defaultModelFor = () => ({ model: 'grok[context=500k,reasoning_effort=high,fast=false]' })
  adapter.listModels = async () => [{ id: 'grok', reasoningEfforts: [{ id: 'high' }], fastCapability: { transport: 'config-option', defaultEnabled: true }, modelConfigOptions: [{
    id: 'context', defaultValue: '256k', options: [{ value: '256k' }, { value: '500k' }],
  }] }]
  const initial = createTestSession('cursor-default-session')
  h.agent.session = createTestSession(initial.id, [], { ...initial.header, cwd: '/example/project' })
  const result = await h.create({ title: 'Helper', task: 'Inspect', idempotency_key: 'cursor-config' })
  assert.equal(result.model, 'grok')
  assert.equal(result.reasoning_effort, 'high')
  assert.deepEqual(result.model_config, { context: '500k' })
  assert.deepEqual(h.agent.session.snapshotEvents().find(event => event.type === 'plugin:kode/model-config').data, {
    provider: 'kode-agent-worker', model: 'grok', modelConfig: { context: '500k' },
  })
  assert.equal(h.agent.session.snapshotEvents().find(event => event.type === 'plugin:kode/model-fast').data.fast, false)
})

test('a partial native session with new activity cannot replay the creation task', async () => {
  const h = fixture(), input = { title: 'Helper', task: 'Inspect', idempotency_key: 'already-used' }
  h.services.sessionController.rename = async () => { throw new Error('fixture rename failed') }
  await assert.rejects(h.create(input), /rename failed/)
  h.agent.session.snapshotEvents = () => [{ type: 'turn/start' }]
  await assert.rejects(h.create(input), /already has activity/)
  assert.equal(h.createdIds.length, 1); assert.equal(h.starts(), 0)
})

test('worktree option creates a managed worktree, binds session ownership and groups under parent project', async () => {
  let state = null, revision = 0, creator
  const worktreeCalls = [], createdWorkspaces = []
  let ledgerReads = 0
  const oldLedger = Promise.withResolvers()
  const client = {
    call: async (path, body) => {
      if (path.startsWith('/api/v1/messaging/worktrees?') || path === '/api/v1/messaging/worktrees') {
        if (++ledgerReads === 2) return oldLedger.promise
        return { count: worktreeCalls.length }
      }
      if (path === '/api/v1/messaging/worktrees/create') {
        worktreeCalls.push(body)
        return {
          path: '/managed/worktrees/project/feat-captcha',
          branch: body.branch ?? 'kode/feat-captcha',
          base_branch: 'feat/v1.5',
          worktree: { path: '/managed/worktrees/project/feat-captcha', branch: body.branch ?? 'kode/feat-captcha', base_branch: 'feat/v1.5', merge_policy: body.merge_policy ?? 'sync_primary' },
        }
      }
      if (!body) return { value: state && structuredClone(state), revision }
      assert.equal(body.expected_revision, revision)
      state = structuredClone(body.value)
      return { value: state, revision: ++revision }
    },
  }
  const profile = { id: 'worker', name: 'Worker', type: 'codex' }
  const agent = { id: '', session: { header: { cwd: '/managed/worktrees/project/feat-captcha' } }, selectModel() {}, followup() {}, ctx: { sessions: { flush: async () => {} } } }
  const workspaces = [{ id: 'proj-root', path: '/example/project', title: 'Project' }]
  const services = {
    agents: { get: () => undefined },
    kodeAgents: { profiles: { list: () => [profile], binding: () => undefined, bind: async () => {} }, hasRuntime: () => true, recordBinding() {}, adapter: { listModels: async () => [{ id: 'real-model', isDefault: true }] } },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(row => row.id === id),
      resolveByPath: async path => workspaces.find(row => row.path === path),
      create: async path => {
        const entry = { id: `wt-${createdWorkspaces.length + 1}`, path, title: 'feat-captcha',
          attachSession: async id => { entry.attachedSession = id } }
        createdWorkspaces.push(entry); workspaces.push(entry); return entry
      },
    },
    sessionController: {
      create: async request => { agent.id = request.sessionId; assert.equal(request.cwd, agent.session.header.cwd); assert.equal(request.workspaceId, undefined); return { sessionId: request.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
    permissionPresets: { set() {} },
  }
  const events = new EventEmitter(), routes = new Map()
  const ctx = {
    get: name => services[name], provide: (_name, value) => { creator = value }, effect() {},
    emit: events.emit.bind(events),
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn) },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
  }
  const dispose = registerWorktreeApi(ctx, { backendClient: client, ledgerCacheMs: 15000 })
  const ledger = async (query = 'cached=1') => {
    let body
    await routes.get('/api/kode/worktrees/ledger')(
      { method: 'GET', url: '/api/kode/worktrees/ledger?' + query, headers: {} },
      { writeHead(status) { assert.equal(status, 200) }, end(value) { body = JSON.parse(value) } },
      { principal: { kind: 'owner' } },
    )
    return body
  }
  installSessionCreator(ctx, client, 'host.example')
  assert.deepEqual(await ledger(), { count: 0 })
  const stale = ledger('repo=/example/project')
  const input = {
    title: 'Feat-Captcha Login',
    task: 'Implement slider captcha',
    workspace: 'Project',
    task_id: 'task-captcha',
    worktree: { branch: 'feat/captcha', base_branch: 'feat/v1.5', merge_policy: 'sync_primary' },
    idempotency_key: 'wt-session-1',
  }
  const created = await creator.create(input, readOnlySource())
  assert.deepEqual(await ledger(), { count: 1 })
  assert.deepEqual(await ledger('repo=/example/project'), { count: 1 })
  oldLedger.resolve({ count: 0 })
  await stale
  assert.deepEqual(await ledger('repo=/example/project'), { count: 1 })
  assert.equal(ledgerReads, 4)
  await dispose()
  assert.equal(worktreeCalls.length, 1)
  assert.equal(worktreeCalls[0].repo_path, '/example/project')
  assert.equal(worktreeCalls[0].branch, 'feat/captcha')
  assert.equal(worktreeCalls[0].base_ref, 'feat/v1.5')
  assert.equal(worktreeCalls[0].merge_policy, 'sync_primary')
  assert.equal(worktreeCalls[0].owner_session_id, created.address.session_id)
  assert.equal(worktreeCalls[0].task_id, 'task-captcha')
  assert.deepEqual(created.worktree, {
    path: '/managed/worktrees/project/feat-captcha',
    branch: 'feat/captcha',
    base_branch: 'feat/v1.5',
    merge_policy: 'sync_primary',
  })
  assert.equal(created.cwd, '/managed/worktrees/project/feat-captcha')
  assert.deepEqual(state.worktreeParents, { 'wt-1': 'proj-root' })
  // Idempotent retry returns cached result without calling worktrees/create again.
  assert.deepEqual(await creator.create(input, readOnlySource()), created)
  assert.equal(worktreeCalls.length, 1)
  assert.equal(createdWorkspaces[0].attachedSession, undefined)
  assert.equal(Object.values(state.creations)[0].awaitingWorkspaceAttach, true)
  await creator.attachAssigned(created)
  assert.equal(createdWorkspaces[0].attachedSession, created.address.session_id)
  assert.equal(Object.values(state.creations)[0].awaitingWorkspaceAttach, undefined)
  // Changing worktree options with the same idempotency_key is rejected.
  await assert.rejects(creator.create({ ...input, worktree: { branch: 'feat/other' } }, readOnlySource()), /different task/)
})


test('delegation uses advertised roles and stable profile IDs, and retries preserve the selected route', async () => {
  const h = fixture(), source = readOnlySource(), profile = h.services.kodeAgents.profiles.list()[0]
  profile.env = { TOKEN: 'private' }
  const role = { id: 'review', name: '代码评审', description: '审查代码改动', profileId: profile.id, model: 'real-model', reasoningEffort: 'high', enabled: true }
  h.roles.push(role, { ...role, id: 'off', enabled: false }, { ...role, id: 'deleted', profileId: 'old-agent' })
  h.services.kodeAgents.adapter.listModels = async () => [{ id: 'real-model', reasoningEfforts: [{ id: 'high' }] }]
  const rows = await h.creator.catalog()
  assert.deepEqual(rows.map(r => r.id), ['review'])
  assert.equal(rows[0].agent, profile.name)
  const hint = roleCatalogSummary(rows)
  assert.match(hint, /代码评审/)
  assert.doesNotMatch(hint, /private/)
  const input = { title: 'MR-Review', task: '检查变更', idempotency_key: 'logical-task', role_id: 'review' }
  let fail = true
  h.services.sessionController.rename = async () => { if (fail) { fail = false; throw Error('retry rename') } }
  await assert.rejects(h.create(input, source), /retry rename/)
  role.enabled = false
  profile.name = 'renamed'
  const created = await h.create(input, source)
  assert.equal(created.agent, 'renamed')
  assert.equal(created.profile_id, profile.id)
  assert.equal(created.model, 'real-model')
  assert.equal(created.reasoning_effort, 'high')
  assert.deepEqual(await h.create(input, source), created)
  assert.deepEqual(await h.creator.catalog(), [])
  assert.equal(h.createdIds.length, 1)
  await assert.rejects(h.create({ ...input, idempotency_key: 'new' }, source), /role unavailable/i)
  assert.throws(() => h.create({ ...input, agent: 'override' }, source), /role_id alone/)
})

test('delegation rejects missing models, unsupported efforts and conflicting explicit parameters before launch', async () => {
  const h = fixture(), source = readOnlySource(), input = { title: 'Bug-Trace', task: 'inspect', idempotency_key: 'invalid' }
  const role = { id: 'broken', name: '修复', description: '调查错误', profileId: 'worker', model: 'missing', enabled: true }
  h.roles.push(role)
  await assert.rejects(h.create({ ...input, role_id: role.id }, source), /no longer advertised/)
  await assert.rejects(h.create({ ...input, idempotency_key: 'effort', model: 'real-model', reasoning_effort: 'unsupported' }, source), /未公布该推理强度/)
  assert.throws(() => h.create({ ...input, reasoning_effort: 'high' }, source), /requires an explicit model/)
  assert.equal(h.createdIds.length, 0)
})

test('a saved role that can no longer start is named in the error instead of being downgraded', async () => {
  const h = fixture(), source = readOnlySource(), input = { title: 'Bug-Trace', task: 'inspect', idempotency_key: 'stale-role' }
  const role = { id: 'quick-fix', name: '修复', description: '常规修复', profileId: 'worker', model: 'real-model', reasoningEffort: 'high', enabled: true }
  h.roles.push(role)
  // The model no longer publishes "high"; an explicit effort must never fall back to the default.
  h.services.kodeAgents.adapter.listModels = async () => [{ id: 'real-model', reasoningEfforts: [{ id: 'medium' }], defaultReasoningEffort: 'medium' }]
  await assert.rejects(h.create({ ...input, role_id: role.id }, source), /Delegation role "quick-fix" cannot start on this Host: 此模型未公布该推理强度，请重新选择。 Its model or reasoning effort is no longer advertised/)
  assert.equal(h.createdIds.length, 0)
  assert.equal(h.starts(), 0)
})

test('local and SSH Cursor delegation pin overrides while inheriting legacy bracketed effort', async () => {
  const origin = fixture(), remote = fixture()
  const role = { id: 'review', name: 'Review', description: 'Check', profileId: 'worker', enabled: true,
    model: 'grok-4.7[context=256k,reasoning_effort=high,fast=true]', fast: false, modelConfig: { context: '500k' } }
  origin.roles.push(role)
  const input = { title: 'MR-Review', task: 'check', idempotency_key: 'remote', role_id: role.id }
  const route = await origin.creator.roleForRemote(input, 'source', 'work.example')
  assert.deepEqual(route, { id: role.id, profileId: role.profileId, model: role.model, fast: false, modelConfig: role.modelConfig })
  const hint = roleCatalogSummary(await origin.creator.catalog())
  assert.match(hint, /"fast":false/)
  assert.match(hint, /"modelConfig":\{"context":"500k"\}/)
  for (const h of [origin, remote]) {
    const { profiles, adapter } = h.services.kodeAgents
    profiles.list()[0].type = 'cursor'
    adapter.listModels = async () => [{ id: 'grok-4.7', reasoningEfforts: [{ id: 'high' }],
      fastCapability: { transport: 'config-option', defaultEnabled: true },
      modelConfigOptions: [{ id: 'context', options: [{ value: '256k' }, { value: '500k' }] }] }]
    const initial = createTestSession('cursor-role')
    h.agent.session = createTestSession(initial.id, [], { ...initial.header, cwd: '/example/project' })
    const result = h === origin ? await h.create({ ...input, idempotency_key: 'local' }, readOnlySource())
      : await h.create({ ...input, requester: 'origin/source' }, undefined, route)
    assert.equal(result.model, 'grok-4.7')
    assert.equal(result.reasoning_effort, 'high')
    assert.equal(result.fast, false)
    assert.deepEqual(result.model_config, { context: '500k' })
    const events = h.agent.session.snapshotEvents()
    assert.equal(events.find(e => e.type === 'plugin:kode/model-fast').data.fast, false)
    assert.deepEqual(events.find(e => e.type === 'plugin:kode/model-config').data.modelConfig, { context: '500k' })
  }
  role.fast = true
  role.modelConfig.context = '256k'
  assert.deepEqual(await origin.creator.roleForRemote(input, 'source', 'work.example'), route)
})

test('CodeBuddy creation binds registry identity without the presentation avatar or builtin origin', async () => {
  const h = fixture(), runtime = h.services.kodeAgents
  const raw = Object.assign(runtime.profiles.list()[0], { id: 'kode-codebuddy', origin: 'custom', type: 'codebuddy' })
  runtime.appearance = { profilesView: () => [{ ...raw, name: 'CodeBuddy', origin: 'builtin', avatar: { id: 'gallery/fox' } }] }
  let bound, recorded
  runtime.profiles.bind = async (_, id, selected) => {
    assert.equal(id, raw.id)
    bound = selected ?? raw
    return { profile: bound }
  }
  runtime.recordBinding = (_, profile) => { recorded = profile }
  await h.create({ title: 'Bug-Avatar', task: 'check', agent: 'CodeBuddy', idempotency_key: 'buddy' })
  assert.equal(bound, raw)
  assert.equal(recorded, raw)
  assert.equal(bound.avatar, undefined)
  assert.equal(bound.origin, 'custom')
})

test('SSH delegation takes the originating role, validates the target and pins the route on retry', async () => {
  const origin = fixture(), target = fixture()
  const role = { id: 'ops', name: '构建', description: '构建目标', profileId: 'worker', model: 'real-model', enabled: true }
  origin.roles.push(role)
  target.roles.push({ ...role, model: 'wrong-origin' })
  const input = { title: 'Feat-Build', task: 'build', idempotency_key: 'remote-one', role_id: 'ops' }
  const route = await origin.creator.roleForRemote(input, 'source', 'build-host')
  assert.deepEqual(route, { id: 'ops', profileId: 'worker', model: 'real-model' })
  role.enabled = false
  assert.deepEqual(await origin.creator.roleForRemote(input, 'source', 'build-host'), route)
  await assert.rejects(origin.creator.roleForRemote(input, 'source', 'different-host'), /different role or Host/)
  await assert.rejects(origin.create({ ...input, requester: 'source' }), /different Host/)
  const request = { ...input, requester: 'origin/source', permission: 'read-only' }
  const result = await target.create(request, undefined, route)
  assert.equal(result.model, 'real-model')
  assert.equal(result.status, 'ready')
  assert.equal(result.profile_id, 'worker')
  assert.deepEqual(target.permissions, ['read-only'])
  await assert.rejects(target.create({ ...request, idempotency_key: 'other' }, undefined, { ...route, profileId: 'no-such-target' }), /Agent configuration unavailable/)
  target.services.kodeAgents.profiles.list()[0].executable = '/nonexistent/fake-role-cli'
  await assert.rejects(target.create({ ...request, idempotency_key: 'absent-cli' }, undefined, route), /执行主机未找到/)
  assert.equal(target.createdIds.length, 1)
})

test('saved roles can list and launch a built-in hidden by a custom CLI', async () => {
  const h = fixture()
  const runtime = h.services.kodeAgents
  runtime.profiles.list()[0].id = 'builtin-codex'
  runtime.appearance = { profilesView: () => [{ id: 'custom', name: 'Custom', type: 'codex' }] }
  h.roles.push({ id: 'review', name: 'Review', description: 'Check changes', profileId: 'builtin-codex', enabled: true })
  assert.equal((await h.creator.catalog())[0].profileId, 'builtin-codex')
  await h.create({ title: 'Review', task: 'Check changes', role_id: 'review', idempotency_key: 'hidden' })
  assert.equal(h.starts(), 1)
})

test('PA supervision catalog cannot create raw agents or uncapped roles locally', async () => {
  const h = fixture()
  h.services.kodeMessagingTools = { readCatalog: async () => ({
    delegationTrigger: { readOnly: true }, delegationRoles: [{ id: 'worker' }],
  }) }
  for (const target of [{ agent: 'worker' }, { role_id: 'worker' }]) {
    await assert.rejects(h.create({ ...target, title: 'worker', task: 'check', idempotency_key: 'pa-denied' }, { id: 'pa' }), /PA must dispatch/)
  }
  assert.equal(h.createdIds.length, 0)
})
