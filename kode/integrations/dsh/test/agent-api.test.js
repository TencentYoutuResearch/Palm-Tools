import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm, symlink, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { AgentProfiles } from '../src/agent-profiles.js'
import { registerAgentApi } from '../src/agent-api.js'
import { modelConfigProjection } from '../src/model-config.js'
import { createTestSession } from './session-fixture.js'

test('Agent configuration API admits only the dsh owner and preserves identity when selecting models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-agent-api-'))
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'native', name: 'dsh', type: 'dsh' }])
  let handler, selection = { provider: 'native-llm', model: 'fixture' }, turns = 0
  const selected = [], session = createTestSession('conversation')
  const fastEvents = () => session.snapshotEvents().filter(event => event.type === 'plugin:kode/model-fast').map(event => event.data)
  const agent = { id: 'conversation', status: 'idle', session,selectModel:request=>{selected.push(request);selection={provider:request.provider,model:request.model,...(request.reasoningEffort?{reasoningEffort:request.reasoningEffort}:{})};return{selected:selection}} }
  const ctx = {
    webServer: { register: route => { handler = route.handler; return () => {} } },
    connection: { admit: req => req.headers['x-test-role'] === 'owner' ? { peer: { principal: { kind: 'owner' } } } : req.headers['x-test-role'] === 'guest' ? { peer: { principal: { kind: 'guest' } } } : { rejection: 401 } },
    agents: { get: () => agent }, agentDefaultModel: { currentSelection: () => selection },
    sessionProjections: { stateOf: (_session, key) => key === 'kodeTurnBoundary' ? { lastTurn: agent.isKodeNativeAgent ? turns : 999 } : key === 'turnBoundary' ? { lastTurn: agent.isKodeNativeAgent ? 0 : turns } : key === 'kodeFast' ? { preferences: fastEvents() } : { pending: selection } },
    sessionController: {
      resolveAgent: async () => ({ agent }),
      modelCatalog: async () => ({ default: selection, groups: [{ id: 'native-llm', models: [{ id: 'fixture' }] }, ...profiles.list().filter(p => p.type === 'codex').map(p => ({ id: `kode-agent-${p.id}`, models: [{ id: 'default' }, { id: 'fixture' }] }))] }),
      selectModel: async()=>{throw new Error('Native model selection must not reconfigure dsh defaults')},
    },
  }
  const service = { profiles, adapter: { listModels: async () => [{ id: 'fixture', reasoningEfforts:[{id:'medium',name:'Medium'},{id:'high',name:'High'}],defaultReasoningEffort:'medium',fastCapability:{transport:'config-option',defaultEnabled:false} }] }, refresh() {} }
  registerAgentApi(ctx, service)
  const server = http.createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/kode/agents`
  const request = (body, role = 'owner') => fetch(`${endpoint}?session_id=${agent.id}`, { method: body ? 'POST' : 'GET', headers: { 'x-test-role': role, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) })
  try {
    assert.equal((await request(undefined, 'anonymous')).status, 401)
    assert.equal((await request({ action: 'save', profile: { name: 'Must not persist', type: 'codex' } }, 'guest')).status, 403)
    assert.equal(profiles.list().length, 1)
    const coldId = 'session-cold-agent-directory', cwd = '/fixture/workspace'
    const statCalls = [], skillsCalls = []
    const services = {
      sessionController: {
        list: async () => assert.fail('an Agent lookup must not read the full session directory'),
        listState: { summaryFor() { assert.fail('a cold session is not attached') }, summarizeCold: record => record.summary },
      },
      remoteAccess: { allows: ({ id }) => id === coldId },
      sessions: { get: () => undefined },
      sessionPersistence: { stat: async id => {
        statCalls.push(id)
        return { header: { id, cwd }, summary: { sessionId: id, cwd, blank: false, projections: { values: { modelSelection: { next: selection } } } } }
      } },
    }
    ctx.get = name => services[name]
    ctx.agents.get = id => id === coldId ? undefined : agent
    service.adapter.listSkills = async (_route, _profile, workspace) => { skillsCalls.push(workspace); return { skills: [], errors: [] } }
    const coldResponse = await fetch(`${endpoint}?session_id=${coldId}&skills=1`, { headers: { 'x-test-role': 'owner' } })
    assert.equal(coldResponse.status, 200)
    assert.deepEqual((await coldResponse.json()).selection, selection)
    assert.deepEqual(statCalls, [coldId])
    assert.deepEqual(skillsCalls, [cwd])
    delete ctx.get
    const cli = join(root, 'agy')
    const agy = await profiles.save({ name: 'Antigravity', type: 'antigravity', executable: 'agy', env: { PATH: root } })
    await profiles.setDefaultProfile(agy.id)
    const directory = async (query = '') => (await fetch(endpoint + query, { headers: { 'x-test-role': 'owner' } })).json()
    const draft = await directory()
    assert.ok(!draft.profiles.some(p => p.id === agy.id))
    assert.equal(draft.currentProfile.id, 'native')
    assert.equal(draft.defaultProfileId, 'native')
    assert.ok((await directory('?configuration=1')).profiles.some(p => p.id === agy.id))
    await symlink(process.execPath, cli)
    assert.equal((await directory()).defaultProfileId, agy.id)
    assert.ok((await (await request()).json()).profiles.some(p => p.id === agy.id))
    await unlink(cli)
    assert.ok(!(await (await request()).json()).profiles.some(p => p.id === agy.id))
    await profiles.remove(agy.id)
    const one = await (await request({ action: 'save', profile: { name: 'Codex', type: 'codex' } })).json()
    const two = await (await request({ action: 'save', profile: { name: 'Tcodex', type: 'codex', executable: 'tcodex' } })).json()
    assert.notEqual(one.profile.id, two.profile.id)
    const officialDefault = ctx.agentDefaultModel.currentSelection()
    assert.equal((await request({action:'set-default',profileId:one.profile.id})).status,200)
    assert.equal(profiles.defaultProfileId,one.profile.id)
    assert.deepEqual(ctx.agentDefaultModel.currentSelection(),officialDefault)
    const beforeDiscovery=service.adapter.listModels
    let discovery = 0
    service.adapter.listModels=async()=>{discovery++; throw new Error('configuration model discovery failed')}
    const handoffProfiles = await directory(`?session_id=${agent.id}&profiles_only=1`)
    assert.ok(handoffProfiles.profiles.some(profile => profile.id === two.profile.id))
    assert.equal(discovery, 0, 'handoff picker must work without starting the source CLI')
    const metadata = await (await fetch(endpoint+'?session_id=conversation&metadata=1',{headers:{'x-test-role':'owner'}})).json()
    assert.equal(metadata.modelsPending,true); assert.deepEqual(metadata.models,[]); assert.equal(metadata.modelError,undefined)
    service.adapter.warmModels = async () => [{ provider: `kode-agent-${one.profile.id}`, id: 'fixture', name: 'Fixture', reasoningEfforts: [{ id: 'medium', name: 'medium' }], defaultReasoningEffort: 'medium' }]
    const warmMetadata = await (await fetch(endpoint+'?session_id=conversation&metadata=1',{headers:{'x-test-role':'owner'}})).json()
    assert.equal(warmMetadata.modelsPending, undefined)
    assert.deepEqual(warmMetadata.models.map(model => model.id), ['fixture'])
    assert.deepEqual(warmMetadata.models[0].reasoning, { efforts: [{ id: 'medium', name: 'medium' }], defaultEffort: 'medium' })
    delete service.adapter.warmModels
    const failedConfiguration=await (await fetch(endpoint+'?configuration=1',{headers:{'x-test-role':'owner'}})).json()
    assert.equal(failedConfiguration.modelError,'configuration model discovery failed');assert.deepEqual(failedConfiguration.models,[])
    service.adapter.listModels=beforeDiscovery
    const configuration=await (await fetch(endpoint+'?configuration=1',{headers:{'x-test-role':'owner'}})).json()
    assert.equal(configuration.modelError,undefined);assert.deepEqual(configuration.models.map(model=>model.id),['fixture'])
    assert.deepEqual(configuration.defaultModelSelection,{model:'fixture',reasoningEffort:'medium',fast:false})
    const otherConfiguration=await (await fetch(endpoint+`?configuration=1&profile_id=${two.profile.id}`,{headers:{'x-test-role':'owner'}})).json()
    assert.equal(otherConfiguration.selectedProfileId,two.profile.id)
    assert.deepEqual(otherConfiguration.defaultModelSelection,{model:'fixture',reasoningEffort:'medium',fast:false})
    const globalSelection = selection, acpHints = []
    selection = { provider: 'native-llm', model: 'global-model', reasoningEffort: 'high' }
    service.adapter.listModels = async (_provider, _profile, hint) => {
      acpHints.push(hint)
      return [
        { id: 'default-model', isDefault: true },
        { id: 'selected-model', ...(hint === 'selected-model' ? { reasoningEfforts: [{ id: 'high' }], defaultReasoningEffort: 'high' } : {}) },
      ]
    }
    const modelProbe = await directory(`?configuration=1&profile_id=${two.profile.id}&model_hint=selected-model`)
    assert.equal(acpHints.at(-1), 'selected-model')
    assert.deepEqual(modelProbe.models.find(row => row.id === 'selected-model').reasoningEfforts, [{id:'high'}])
    assert.equal(modelProbe.modelError, undefined)
    acpHints.length = 0
    assert.equal((await request({action:'set-default-model',profileId:two.profile.id,model:'selected-model',reasoningEffort:'high'})).status,200)
    const acpConfiguration = await (await fetch(endpoint+`?configuration=1&profile_id=${two.profile.id}`,{headers:{'x-test-role':'owner'}})).json()
    assert.equal(acpConfiguration.modelError,undefined)
    assert.deepEqual(acpConfiguration.defaultModelSelection,{model:'selected-model',reasoningEffort:'high'})
    assert.equal(acpHints.at(-1),'selected-model','ACP defaults probe their own model instead of the global selection')
    service.adapter.listModels = beforeDiscovery
    selection = globalSelection
    const savedDefault=await (await request({action:'set-default-model',profileId:one.profile.id,model:'fixture',reasoningEffort:'high',fast:true})).json()
    assert.deepEqual(savedDefault.defaultModelSelection,{model:'fixture',reasoningEffort:'high',fast:true})
    assert.deepEqual(profiles.defaultModelFor(one.profile.id),{model:'fixture',reasoningEffort:'high',fast:true})
    assert.equal((await request({action:'set-default-model',profileId:one.profile.id,model:'fixture',reasoningEffort:'invalid'})).status,400)
    assert.deepEqual(profiles.defaultModelFor(one.profile.id),{model:'fixture',reasoningEffort:'high',fast:true})
    assert.equal((await request({action:'set-default-model',profileId:two.profile.id,model:'fixture',reasoningEffort:'high',fast:true})).status,200)
    selection={provider:`kode-agent-${two.profile.id}`,model:'fixture',reasoningEffort:'medium'}
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id })).status, 200)
    assert.equal(profiles.binding(agent.id).profile.executable, 'tcodex')
    assert.equal(selected.at(-1).model, 'fixture', 'select an advertised model instead of a synthetic CLI default')
    assert.equal(selected.at(-1).reasoningEffort,'high','an unbound draft inherits configured defaults even when the global provider already matches')
    assert.equal(fastEvents().at(-1).fast,true)
    // The startup path serves the cached catalog; it never probes the CLI.
    service.adapter.warmModels = async () => [{ id: 'fixture', reasoningEfforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultReasoningEffort: 'medium', fastCapability: { transport: 'config-option', defaultEnabled: false } }]
    const catalog = await (await request()).json()
    assert.equal(catalog.modelsPending, undefined)
    assert.deepEqual(catalog.models.map(m => m.id), ['fixture'])
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'nonexistent' })).status, 400)
    assert.equal(catalog.canChangeAgent, true, 'official sessions ignore Kode turn boundaries')
    const beforeLoginFailure = profiles.binding(agent.id)
    service.adapter.listModels = async () => { throw new Error('Please sign in') }
    assert.equal((await request({ action: 'select', profileId: one.profile.id, sessionId: agent.id })).status, 400)
    assert.deepEqual(profiles.binding(agent.id), beforeLoginFailure)
    assert.equal(session.snapshotEvents().findLast(event => event.type === 'plugin:kode/cli-login-required')?.data.profileId, one.profile.id)
    service.adapter.listModels = beforeDiscovery
    turns = 1
    agent.isKodeNativeAgent = true
    const nativeView = await (await request()).json()
    assert.equal(nativeView.canChangeAgent, false, 'completed native sessions keep their Agent header visible')
    assert.equal(nativeView.currentProfile.id, two.profile.id)
    const liveGet = ctx.agents.get
    ctx.agents.get = () => undefined
    let coldBlank = false
    ctx.sessionController.list = async () => ({ items: [{ sessionId: agent.id, blank: coldBlank, projections: { values: { modelSelection: { lastUsed: selection } } } }] })
    assert.equal((await (await request()).json()).canChangeAgent, false, 'unloading a historical session never unlocks its Agent')
    coldBlank = true
    assert.equal((await (await request()).json()).canChangeAgent, true, 'a saved blank draft can still choose its Agent')
    ctx.sessionController.list = async () => ({ items: [] })
    assert.equal((await (await request()).json()).canChangeAgent, false, 'unknown sessions cannot inherit blank-session privileges')
    ctx.agents.get = liveGet
    const failed = await request({ action: 'select', profileId: one.profile.id, sessionId: agent.id })
    assert.equal(failed.status, 400)
    assert.match((await failed.json()).error, /new conversation/)
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'fixture' })).status, 200)
    assert.equal(selected.at(-1).model, 'fixture')
    assert.equal((await request({action:'select',profileId:two.profile.id,sessionId:agent.id,model:'fixture',reasoningEffort:'high'})).status,200)
    assert.equal(selected.at(-1).reasoningEffort,'high')
    const committed = selected.length
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'fixture', reasoningEffort: 'invalid' })).status, 400)
    assert.equal(selected.length, committed, 'invalid effort must not change the durable selection')
    const originalModels = service.adapter.listModels
    service.adapter.listModels = async () => [
      { id: 'fixture', reasoningEfforts: [{ id: 'medium', name: 'Medium' }, { id: 'high', name: 'High' }], defaultReasoningEffort: 'medium' },
      { id: 'plain', reasoningEfforts: [] },
    ]
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'plain' })).status, 200)
    assert.equal(selected.at(-1).reasoningEffort, undefined, 'switching models clears an effort the new model does not advertise')
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'fixture' })).status, 200)
    assert.equal(selected.at(-1).reasoningEffort, 'medium', 'switching back uses the advertised default, not a stale high value')
    service.adapter.listModels = originalModels
    assert.equal((await request({action:'select',profileId:two.profile.id,sessionId:agent.id,model:'fixture',reasoningEffort:'not-advertised'})).status,400)
    const fastOn = await (await request({action:'select',profileId:two.profile.id,sessionId:agent.id,model:'fixture',fast:true})).json()
    assert.equal(fastOn.fast, true)
    assert.equal(fastEvents().at(-1).fast, true)
    assert.equal((await (await request()).json()).fast, true)
    assert.equal((await request({action:'select',profileId:two.profile.id,sessionId:agent.id,model:'fixture',fast:false})).status,200)
    assert.equal(fastEvents().at(-1).fast, false)
    assert.equal((await request({action:'select',profileId:two.profile.id,sessionId:agent.id,model:'fixture',fast:'yes'})).status,400)
    assert.equal(selected.at(-1).provider, `kode-agent-${two.profile.id}`)
    assert.equal(profiles.binding(agent.id).profile.id, two.profile.id)
    assert.equal((await request({ action: 'remove', profileId: two.profile.id }, 'guest')).status, 403)
    assert.equal((await request({ action: 'remove', profileId: two.profile.id })).status, 200)
    assert.ok(!profiles.list().some(p => p.id === two.profile.id))
    assert.equal(profiles.binding(agent.id).profile.executable, 'tcodex')
    assert.equal((await request({ action: 'select', profileId: two.profile.id, sessionId: agent.id, model: 'fixture' })).status, 200, 'deleting a configuration preserves its already bound conversation')
    const retired = await (await request()).json()
    assert.equal(retired.currentProfile.id, two.profile.id)
    service.hasRuntime = type => type !== 'dsh'
    service.types = { codex: { name: 'Codex' } }
    const hidden = await (await request()).json()
    assert.ok(hidden.profiles.every(p => p.type !== 'dsh'))
    assert.equal(hidden.types.dsh, undefined)
    assert.equal((await request({ action: 'save', profile: { name: 'Hidden', type: 'dsh' } })).status, 400)
    assert.equal((await request({ action: 'select', profileId: 'native', sessionId: agent.id })).status, 400)
    assert.equal(profiles.binding(agent.id).profile.executable, 'tcodex')
    agent.isKodeNativeAgent = true
    agent.runMaintenance = async job => job()
    turns = 1
    const closed = []
    service.adapter.closeSession = async id => { closed.push(id) }
    await profiles.patchBinding(agent.id, { threadId: 'previous-native-thread', seenInputs: ['already-sent'] })
    const switched = await service.selectConversation({ sessionId: agent.id, profileId: one.profile.id, model: 'fixture' }, { allowAgentSwitch: true })
    assert.equal(switched.selected.provider, `kode-agent-${one.profile.id}`)
    assert.equal(switched.selected.model, 'fixture')
    assert.deepEqual(closed, [agent.id])
    const switchedBinding = profiles.binding(agent.id)
    assert.equal(switchedBinding.profile.id, one.profile.id)
    assert.equal(switchedBinding.threadId, undefined)
    assert.equal(switchedBinding.agentSwitchBootstrap, true)
    assert.deepEqual(switchedBinding.seenInputs, ['already-sent'])
    assert.deepEqual(switchedBinding.supersededThreads, ['previous-native-thread'])
  } finally { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }) }
})

test('Cursor selection migrates legacy parameters and persists model configuration per session and profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-cursor-agent-api-')), path = join(root, 'profiles.json')
  const profile = { id: 'cursor', name: 'Cursor', type: 'cursor', executable: process.execPath }
  const profiles = await new AgentProfiles(path).open([profile])
  const session = createTestSession('cursor-config')
  const provider = 'kode-agent-cursor'
  let selection = { provider, model: 'grok[context=500k,reasoning_effort=high,fast=false]' }, handler
  const models = [
    { id: 'grok', reasoningEfforts: [{ id: 'medium' }, { id: 'high' }], defaultReasoningEffort: 'medium',
      fastCapability: { transport: 'config-option', defaultEnabled: true }, modelConfigOptions: [{
        id: 'context', name: 'Context', defaultValue: '256k', options: [{ value: '256k', name: '256K' }, { value: '500k', name: '500K' }],
      }] },
    { id: 'auto-smart', modelConfigOptions: [{
      id: 'optimize_for', name: 'Optimize For', defaultValue: 'balanced', options: [{ value: 'balanced', name: 'Balanced' }, { value: 'cost', name: 'Cost' }],
    }] },
  ]
  const agent = { id: session.id, session, status: 'idle', selectModel(route) { selection = route; return { selected: route } } }
  const configState = () => session.snapshotEvents().reduce(modelConfigProjection.apply, modelConfigProjection.init())
  const ctx = {
    webServer: { register(route) { if (route.path === '/api/kode/agents') handler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: { get: id => id === agent.id ? agent : undefined },
    agentDefaultModel: { currentSelection: () => selection },
    sessionController: { resolveAgent: async () => ({ agent }) },
    sessionProjections: { stateOf: (_session, key) => key === 'modelSelection' ? { next: selection } : key === 'kodeModelConfig' ? configState() : undefined },
  }
  await profiles.bind(agent.id, profile.id)
  registerAgentApi(ctx, { profiles, adapter: { warmModels: async () => models, listModels: async () => models } })
  const server = http.createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/kode/agents`
  const get = query => fetch(endpoint + query).then(res => res.json())
  const post = input => fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileId: profile.id, sessionId: agent.id, ...input }) })
  try {
    const view = await get(`?session_id=${agent.id}`)
    assert.deepEqual(view.selection, { provider, model: 'grok', reasoningEffort: 'high' })
    assert.deepEqual(view.modelConfig, { context: '500k' })
    assert.deepEqual(view.models[0].modelConfigOptions, models[0].modelConfigOptions)
    assert.equal(view.fast, false)
    const selected = await (await post({ action: 'select', model: 'grok', modelConfig: { context: '256k' } })).json()
    assert.deepEqual(selected, { selected: { provider, model: 'grok', reasoningEffort: 'high' }, fast: false, modelConfig: { context: '256k' } })
    const events = session.snapshotEvents()
    assert.equal((await post({ action: 'select', model: 'grok', modelConfig: { context: 'wrong' } })).status, 400)
    assert.deepEqual(session.snapshotEvents(), events)
    await post({ action: 'select', model: 'auto-smart', modelConfig: { optimize_for: 'cost' } })
    assert.deepEqual((await get(`?session_id=${agent.id}`)).modelConfig, { optimize_for: 'cost' })
    assert.deepEqual((await (await post({ action: 'select', model: 'grok' })).json()).modelConfig, { context: '256k' })
    assert.equal((await post({ action: 'set-default-model', model: 'grok', modelConfig: { context: '500k' } })).status, 200)
    assert.equal((await post({ action: 'set-default-model', model: 'grok', fast: false })).status, 200)
    const defaults = (await get('?configuration=1&profile_id=cursor')).defaultModelSelection
    assert.deepEqual(defaults, { model: 'grok', reasoningEffort: 'medium', fast: false, modelConfig: { context: '500k' } })
    assert.deepEqual((await new AgentProfiles(path).open()).defaultModelFor(profile.id), defaults)
    assert.deepEqual(modelConfigProjection.wire.viewSchema.parse(configState()), configState())
    assert.doesNotThrow(() => createTestSession(session.id, session.snapshotEvents(), session.header, 0))
  } finally { server.close(); await once(server, 'close'); await rm(root, { recursive: true, force: true }) }
})

test('AgentRuntimeAdapter serves persisted model catalog immediately on restart and clears disk cache on invalidateModels', async () => {
  const { writeFile } = await import('node:fs/promises')
  const { AgentRuntimeAdapter, profileRoute } = await import('../src/agent-runtime.js')
  const { AcpSession } = await import('../src/acp-session.js')
  const root = await mkdtemp(join(tmpdir(), 'kode-model-catalog-disk-'))
  const cacheFile = join(root, 'model-catalog.json')
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'codex', name: 'Codex', type: 'codex', executable: 'codex' }])
  const profile = profiles.get('codex'), provider = profileRoute(profile.id)
  const ctx = { on() {}, logger: { warn() {} } }
  try {
    const adapter1 = new AgentRuntimeAdapter(ctx, profiles, { modelCatalogCacheFile: cacheFile, modelCatalogRefreshDelayMs: 60_000 })
    const key = adapter1.catalogKey(provider, profile, 0, undefined)
    adapter1.saveDiskCatalogEntry(key, {
      models: [{ provider, id: 'cached-model', name: 'Cached Model', isDefault: true }],
      modes: [{ id: 'plan', name: 'Plan' }],
      nativeCommands: [{ name: 'review', description: 'Review' }],
      skills: { skills: [{ name: 'demo-skill', description: 'Demo' }] },
    })
    await adapter1.close()

    const adapter2 = new AgentRuntimeAdapter(ctx, profiles, { modelCatalogCacheFile: cacheFile, modelCatalogRefreshDelayMs: 60_000 })
    try {
      const warm = await adapter2.warmModels(provider, profile)
      assert.deepEqual(warm?.map(m => m.id), ['cached-model'])
      const caps = await adapter2.capabilities(provider, profile, root, undefined, true)
      assert.deepEqual(caps.models.map(m => m.id), ['cached-model'])
      assert.deepEqual(caps.modes.map(m => m.id), ['plan'])
      assert.ok(caps.commands.some(c => c.name === 'demo-skill' && c.kind === 'skill'))
      adapter2.invalidateModels(provider)
      assert.equal(await adapter2.warmModels(provider, profile), null)
    } finally { await adapter2.close() }

    const adapter3 = new AgentRuntimeAdapter(ctx, profiles, { modelCatalogCacheFile: cacheFile, modelCatalogRefreshDelayMs: 60_000 })
    try {
      assert.equal(await adapter3.warmModels(provider, profile), null, 'invalidateModels removes the entry from disk too')
    } finally { await adapter3.close() }

    const missingClaude = new AcpSession({ id: 'missing-claude', name: 'Claude', type: 'claude', executable: join(root, 'no-such-claude') }, root)
    await assert.rejects(() => missingClaude.launch(), /Executable not found/)
    await writeFile(join(root, 'noop.txt'), 'ok')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('switching to an ACP Agent or creating a session probes unprobed default-model efforts instead of failing on a sibling hint cache', async () => {
  const { fileURLToPath } = await import('node:url')
  const { AgentRuntimeAdapter, profileRoute } = await import('../src/agent-runtime.js')
  const { RuntimeBridge } = await import('../src/runtime-bridge.js')
  const { installSessionCreator } = await import('../src/session-create.js')
  const acpFixture = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-switch-regression-'))
  const cacheFile = join(root, 'dsh-model-catalog-cache.json')
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([
    { id: 'kode-codex', name: 'Codex', type: 'codex', executable: process.execPath },
    { id: 'kode-codebuddy', name: 'CodeBuddy', type: 'custom', executable: process.execPath, args: [acpFixture] },
  ])
  await profiles.setDefaultProfile('kode-codebuddy')
  await profiles.setDefaultModel('kode-codebuddy', { model: 'fixture-fast', reasoningEffort: 'high' })
  let handler, selection = { provider: 'kode-agent-kode-codex', model: 'gpt-6.3-astra', reasoningEffort: 'medium' }
  const baseSession = createTestSession('draft-switch')
  const session = createTestSession('draft-switch', [], { ...baseSession.header, cwd: root })
  const selected = []
  const agent = {
    id: 'draft-switch', status: 'idle', isKodeNativeAgent: true, session,
    selectModel: route => { selected.push(route); selection = { ...route }; return { selected: selection } },
    ctx: { sessions: { flush: async () => {} }, parallel: async () => {} },
  }
  await profiles.bind(agent.id, 'kode-codex')
  const adapter = new AgentRuntimeAdapter({ on() {}, logger: { warn() {} } }, profiles, {
    modelCatalogCacheFile: cacheFile, modelCatalogRefreshDelayMs: 60_000,
  })
  const cbProfile = profiles.get('kode-codebuddy'), cbProvider = profileRoute(cbProfile.id)
  const ctx = {
    webServer: { register: route => { if (route.path === '/api/kode/agents') handler = route.handler; return () => {} } },
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    agents: { get: id => id === agent.id ? agent : undefined },
    agentDefaultModel: { currentSelection: () => selection },
    sessionProjections: { stateOf: (_s, key) => key === 'kodeTurnBoundary' ? { lastTurn: 0 } : key === 'modelSelection' ? { next: selection } : {} },
    sessionController: { resolveAgent: async () => ({ agent }) },
  }
  registerAgentApi(ctx, { profiles, adapter, hasRuntime: () => true, refresh() {} })
  const server = http.createServer((req, res) => { void handler(req, res) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const endpoint = `http://127.0.0.1:${server.address().port}/api/kode/agents`
  const callApi = (query, body) => fetch(`${endpoint}${query}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  try {
    // Opening an existing conversation on fixture-large caches a partial ACP catalog where fixture-fast has no efforts yet.
    const seeded = await adapter.listModels(cbProvider, cbProfile, 'fixture-large')
    assert.equal(seeded.find(row => row.id === 'fixture-large')?.defaultReasoningEffort, 'medium')
    assert.deepEqual(seeded.find(row => row.id === 'fixture-fast')?.reasoningEfforts, [])
    assert.equal(seeded.find(row => row.id === 'fixture-fast')?.isDefault, true, 'hint probe preserves the Agent default model flag')

    // Also test a legacy pre-fix on-disk catalog entry lacking controlsProbed and isDefault on fixture-fast.
    const coldAdapter = new AgentRuntimeAdapter({ on() {}, logger: { warn() {} } }, profiles, {
      modelCatalogCacheFile: cacheFile, modelCatalogRefreshDelayMs: 60_000,
    })
    const legacyKey = coldAdapter.catalogFamily(coldAdapter.catalogKey(cbProvider, cbProfile, 0, ''))
    coldAdapter.diskCatalog.set(legacyKey, {
      savedAt: Date.now(),
      selectedModelOnly: true,
      models: [
        { provider: cbProvider, id: 'fixture-fast', name: 'Fast', isDefault: false, reasoningEfforts: [] },
        { provider: cbProvider, id: 'fixture-large', name: 'Large', isDefault: true, defaultReasoningEffort: 'high', reasoningEfforts: [{ id: 'high', name: 'High' }] },
      ],
      modes: [],
    })
    try {
      assert.equal(coldAdapter.modelControlsUnprobed(cbProfile, coldAdapter.diskCatalog.get(legacyKey).models, 'fixture-fast', true), true)
      assert.equal(coldAdapter.modelControlsUnprobed(cbProfile, coldAdapter.diskCatalog.get(legacyKey).models, 'fixture-large', true), false)
    } finally { await coldAdapter.close() }

    // Home GET directory with the partial warm catalog does not report a false effort error on the saved default.
    const homeView = await (await callApi('')).json()
    assert.equal(homeView.modelError, undefined)
    assert.deepEqual(homeView.defaultModelSelection, { model: 'fixture-fast', reasoningEffort: 'high' })

    // Switching the draft session from Codex (gpt-6.3-astra · medium) to CodeBuddy probes fixture-fast and succeeds.
    const switched = await callApi(`?session_id=${agent.id}`, { action: 'select', profileId: 'kode-codebuddy', sessionId: agent.id })
    assert.equal(switched.status, 200)
    assert.deepEqual(selected.at(-1), { provider: cbProvider, model: 'fixture-fast', reasoningEffort: 'high' })
    assert.equal(profiles.binding(agent.id)?.profile.id, 'kode-codebuddy')

    // Merged family catalog now retains controls for both models in one disk entry, while invalid efforts still fail.
    assert.equal(adapter.diskCatalog.size, 1)
    const warmBoth = await adapter.warmModels(cbProvider, cbProfile)
    assert.deepEqual(warmBoth.find(row => row.id === 'fixture-fast')?.reasoningEfforts.map(e => e.id), ['medium', 'high'])
    assert.deepEqual(warmBoth.find(row => row.id === 'fixture-large')?.reasoningEfforts.map(e => e.id), ['medium', 'high'])
    const badEffort = await callApi(`?session_id=${agent.id}`, {
      action: 'select', profileId: 'kode-codebuddy', sessionId: agent.id, model: 'fixture-fast', reasoningEffort: 'max',
    })
    assert.equal(badEffort.status, 400)

    // SessionCreator and RuntimeBridge also probe unprobed ACP model controls when validating an effort.
    const adapterOnlyLarge = new AgentRuntimeAdapter({ on() {}, logger: { warn() {} } }, profiles, { modelCatalogRefreshDelayMs: 60_000 })
    try {
      await adapterOnlyLarge.listModels(cbProvider, cbProfile, 'fixture-large')
      let creator, state = null, rev = 0
      const createdRoutes = [], rows = []
      const baseChild = createTestSession('child')
      const childAgent = {
        id: '', session: createTestSession('child', [], { ...baseChild.header, cwd: root }),
        selectModel: route => createdRoutes.push(route), followup() {},
        ctx: { sessions: { flush: async () => {} } },
      }
      const runtime = { profiles, adapter: adapterOnlyLarge, hasRuntime: () => true, recordBinding() {} }
      const services = {
        agents: { get: id => rows.some(r => r.sessionId === id) ? childAgent : undefined },
        kodeAgents: runtime,
        workspaceRegistry: { list: () => [{ id: 'ws', path: root, title: 'Root' }], resolveByPath: async () => ({ id: 'ws', path: root, title: 'Root' }) },
        sessionController: {
          create: async req => { childAgent.id = req.sessionId; rows.push({ sessionId: req.sessionId, cwd: root, blank: true }); return { sessionId: req.sessionId } },
          resolveAgent: async () => ({ agent: childAgent }), selectModel: async () => {}, rename: async () => {}, list: async () => ({ items: rows }),
        },
        permissionPresets: { names: ['read-only', 'workspace-write', 'danger-full-access'], set() {}, current: () => 'workspace-write', catalog: () => ({ options: [] }) },
      }
      const client = { call: async (path, body) => {
        if (path.endsWith('/delegation-roles')) return { revision: 1, value: { version: 1, roles: [] } }
        if (Array.isArray(body?.sessions)) return { sessions: body.sessions.map((r, i) => ({ session_id: r.session_id, id: i + 1 })) }
        if (path.split('?')[0].endsWith('/sessions')) return { sessions: [] }
        if (!body) return { value: state && structuredClone(state), revision: rev }
        state = structuredClone(body.value); return { value: state, revision: ++rev }
      } }
      installSessionCreator({ get: k => services[k], provide: (_k, v) => { creator = v }, effect() {} }, client, 'host.local')
      const created = await creator.create({ title: 'Bug-Fix Check', task: 'Verify', agent: 'CodeBuddy', idempotency_key: 'cb-default-effort' })
      assert.equal(created.model, 'fixture-fast')
      assert.deepEqual(createdRoutes.at(-1), { provider: cbProvider, model: 'fixture-fast', reasoningEffort: 'high' })

      const bridge = new RuntimeBridge({ get: k => services[k] }, client)
      await adapterOnlyLarge.invalidateModels(cbProvider)
      await adapterOnlyLarge.listModels(cbProvider, cbProfile, 'fixture-large')
      await bridge.execute({ id: 'bridge-create-cb', kind: 'create_session', payload: { backend_key: 'dsh:kode-codebuddy', cwd: root, strict_selection: true } })
      assert.deepEqual(createdRoutes.at(-1), { provider: cbProvider, model: 'fixture-fast', reasoningEffort: 'high' })
    } finally {
      await adapterOnlyLarge.close()
    }
  } finally {
    await adapter.close()
    server.close(); await once(server, 'close')
    await rm(root, { recursive: true, force: true })
  }
})

test('Agent save and remove invalidate the Hub cache and detach a stale read', async () => {
  const { registerAgentHubApi } = await import('../src/agent-hub-api.js')
  const { EventEmitter } = await import('node:events')
  const { Readable } = await import('node:stream')
  const events = new EventEmitter(), routes = new Map()
  const ctx = {
    emit: events.emit.bind(events),
    on(name, fn) { events.on(name, fn); return () => events.off(name, fn) },
    webServer: { register(route) { routes.set(route.path, route.handler); return () => routes.delete(route.path) } },
  }
  let targets = []
  const service = {
    profiles: {
      async save(profile) { targets = [profile.id]; return profile },
      async remove() { targets = [] },
    },
    hasRuntime: () => true,
    refresh() {},
  }
  const stale = Promise.withResolvers()
  let reads = 0
  const disposeHub = registerAgentHubApi(ctx, { service, hub: {
    async read() { return ++reads === 1 ? stale.promise : { targets } },
  } })
  const disposeAgents = registerAgentApi(ctx, service)
  const request = async (url, input) => {
    const req = Object.assign(Readable.from(input ? [JSON.stringify(input)] : []), {
      url, method: input ? 'POST' : 'GET', headers: { 'content-type': 'application/json' },
    })
    let response
    await routes.get(url)(req, {
      setHeader() {}, writeHead(code) { this.statusCode = code },
      end(value) { response = { status: this.statusCode, body: JSON.parse(value) } },
    }, { principal: { kind: 'owner' } })
    return response
  }
  try {
    const pending = request('/api/kode/agent-hub')
    assert.equal((await request('/api/kode/agents', { action: 'save', profile: { id: 'worker', type: 'codex' } })).status, 200)
    assert.deepEqual((await request('/api/kode/agent-hub')).body.targets, ['worker'])
    stale.resolve({ targets: [] })
    await pending
    assert.deepEqual((await request('/api/kode/agent-hub')).body.targets, ['worker'])
    assert.equal(reads, 2)
    assert.equal((await request('/api/kode/agents', { action: 'remove', profileId: 'worker' })).status, 200)
    assert.deepEqual((await request('/api/kode/agent-hub')).body.targets, [])
    assert.equal(reads, 3)
  } finally {
    disposeAgents()
    await disposeHub()
  }
})
