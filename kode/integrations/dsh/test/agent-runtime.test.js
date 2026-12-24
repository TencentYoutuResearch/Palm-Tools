import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { AgentProfiles } from '../src/agent-profiles.js'
import { AgentRuntimeAdapter, profileRoute } from '../src/agent-runtime.js'
import { CodexSession } from '../src/codex-session.js'
const fixture = fileURLToPath(new URL('./fixture-codex-server.js', import.meta.url))
const consume = async stream => { const chunks = []; for await (const chunk of stream) chunks.push(chunk); return chunks }
test('native browser screenshots reach Codex as images and persist as attachment references', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-native-')), log = join(root, 'wire.jsonl')
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'codex', name: 'Codex', type: 'codex', executable: process.execPath, args: [fixture], env: { KODE_FIXTURE_RPC_LOG: log } },
  ])
  const attachment = { attachmentId: 'fixture-screenshot', mediaType: 'image/png', bytes: 4, width: 1, height: 1 }
  const events = [], data = Uint8Array.of(137, 80, 78, 71)
  const attachments = { async readImage(ref, signal) { assert.equal(ref, attachment); assert.equal(signal.aborted, false); return { ref, data } } }
  const agent = {
    id: 'browser-session', session: { header: { cwd: root }, append: (type, value) => events.push({ type, value }) },
    ctx: {
      parallel: async () => {}, get: name => name === 'attachments' ? attachments : undefined,
      tools: { async execute({ name, arguments: args }) {
        assert.equal(name, 'kode_browser'); assert.deepEqual(args, { action: 'screenshot' })
        return { content: [{ type: 'text', text: 'Current tab' }, { type: 'image', attachment }], isError: false }
      } },
    },
  }
  const ctx = { agents: { get: () => agent }, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start' } }) } }
  const adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative: () => {} })
  try {
    await consume(adapter.stream({ sessionId: agent.id, provider: profileRoute('codex'), model: 'fixture',
      messages: [{ role: 'user', id: 'input', source: { kind: 'human' }, content: [{ type: 'text', text: 'BROWSER_TOOL' }] }],
      tools: [{ name: 'kode_browser', description: 'Operate the sidebar browser', parameters: { type: 'object' } }],
      signal: AbortSignal.timeout(5000),
    }))
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(records.find(row => row.method === 'tool/response').result, { success: true, contentItems: [
      { type: 'inputText', text: 'Current tab' }, { type: 'inputImage', imageUrl: 'data:image/png;base64,iVBORw==' },
    ] })
    const content = events.find(row => row.type === 'tool/result').value.message.content
    assert.deepEqual(content[1], { type: 'image', attachment })
    assert.ok(!JSON.stringify(events).includes('iVBORw=='))
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})
for (const batch of [false, true]) test(`dsh runtime forwards ${batch ? '0.2.2 batch' : 'legacy single'} tools, persists native identity and refuses input replay`, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-dsh-native-')), log = join(root, 'wire.jsonl')
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open(['codex', 'tcodex'].map(id => ({ id, name: id, type: 'codex', executable: process.execPath, args: [fixture], env: { KODE_FIXTURE_AGENT_LABEL: id, KODE_FIXTURE_RPC_LOG: log } })))
  const events = [], agents = new Map()
  let calls = 0
  const makeAgent = id => ({ id, session: { header: { cwd: root }, append: (type, data) => events.push({ type, data }) }, ctx: {
    parallel: async () => {}, get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode: 'workspace-write', workspaceRoot: root }) } : undefined,
    tools: { ...(batch ? { selectExecutor() {} } : {}), execute: async exec => {
      assert.equal(exec.agent.id, id); calls++
      const result = { isError: false, content: [{ type: 'text', text: 'session directory' }] }
      if (!batch) return result
      assert.equal(exec.calls.length, 1); assert.equal(exec.calls[0].name, 'kode_sessions_list')
      assert.equal(typeof exec.calls[0].arguments, 'string'); JSON.parse(exec.calls[0].arguments)
      assert.equal(exec.log, undefined, 'native adapter owns tool history; batch must not duplicate it')
      return { results: [{ callId: exec.calls[0].id, result }], additionalContexts: [], concluded: false }
    } },
  } })
  agents.set('first', makeAgent('first')); agents.set('second', makeAgent('second'))
  const ctx = { agents: { get: id => agents.get(id) }, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start', seq: 1 } }) } }
  let adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative: (session, data) => session.append("plugin:kode/native-event", data) })
  const request = (sessionId, profileId, messages) => ({ sessionId, provider: profileRoute(profileId), model: 'fixture', messages,
    tools: [{ name: 'kode_sessions_list', description: 'list', parameters: { type: 'object' } }], signal: AbortSignal.timeout(5000) })
  const input = (id, text) => ({ role: 'user', id, source: { kind: 'human' }, content: [{ type: 'text', text }] })
  try {
    await Promise.all([adapter.listModels(profileRoute('codex')), adapter.listModels(profileRoute('codex'), profiles.get('codex'))])
    const catalog = await adapter.capabilities(profileRoute('codex'))
    assert.equal(catalog.commands.find(row => row.name === 'fixture-skill').kind, 'skill')
    assert.equal(catalog.models[0].fastCapability.tier, 'priority')
    const first = input('one', 'TOOL first'), second = input('two', 'second')
    const results = await Promise.all([consume(adapter.stream({ ...request('first', 'codex', [first]), reasoningEffort: 'low' })), consume(adapter.stream(request('second', 'tcodex', [second])))])
    assert.equal(results[0].find(c => c.type === 'text-delta').text, 'codex: TOOL first')
    assert.equal(results[1].find(c => c.type === 'text-delta').text, 'tcodex: second')
    assert.equal(calls, 1)
    assert.ok(events.some(e => e.type === 'tool/result'))
    assert.equal(profiles.binding('first').threadId, profiles.binding('second').threadId)
    assert.notEqual(profiles.binding('first').profile.id, profiles.binding('second').profile.id)
    await assert.rejects(consume(adapter.stream(request('first', 'codex', [first]))), /refusing to replay/)
    await adapter.close()
    adapter = new AgentRuntimeAdapter(ctx, await new AgentProfiles(profiles.path).open(), { recordNative: (session, data) => session.append("plugin:kode/native-event", data) })
    const followup = await consume(adapter.stream({ ...request('first', 'codex', [first, input('three', 'followup after restart')]), fast: true }))
    assert.equal(followup.find(c => c.type === 'text-delta').text, 'codex: followup after restart')
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const turns = records.filter(r => r.method === 'turn/start')
    assert.equal(records.filter(r => r.method === 'model/list').length, 1, 'global and per-session catalogs share discovery for the same profile snapshot')
    assert.equal(turns.length, 3)
    assert.deepEqual(turns[0].params.sandboxPolicy, { type: 'workspaceWrite', writableRoots: [root] })
    assert.deepEqual(turns.map(turn => turn.params.serviceTierForTurn), [undefined, undefined, 'fast'])
    assert.ok(turns.some(turn => turn.params.effort === 'medium'), 'an incompatible restored effort falls back to the model default')
    assert.ok(turns.every(turn => turn.params.effort !== 'low'))
    assert.ok(records.some(r => r.method === 'thread/resume'))
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})
test('native Codex thought deltas and commands are observable before completion',async()=>{
 const root=await mkdtemp(join(tmpdir(),'kode-native-progress-'))
 const profiles=await new AgentProfiles(join(root,'profiles.json')).open([{id:'example',name:'Example',type:'codex',executable:process.execPath,args:[fixture]}])
 const events=[];let started;const running=new Promise(resolve=>started=resolve)
 const agent={id:'native-progress',session:{header:{cwd:root},append:(type,data)=>{events.push({type,data});if(type==='tool/call')started()}},ctx:{parallel:async()=>{},get:()=>undefined,tools:{execute:async()=>{throw new Error('A native command must not execute through the outer tools')}}}}
 const ctx={agents:{get:()=>agent},sessionProjections:{stateOf:()=>({lastTurn:1,lastStepBoundary:{kind:'start',step:1}})}}
 const adapter=new AgentRuntimeAdapter(ctx,profiles,{recordNative:()=>{}})
 try{
  const completion=consume(adapter.stream({sessionId:agent.id,provider:profileRoute('example'),model:'fixture',tools:[],messages:[{id:'input',role:'user',content:[{type:'text',text:'NATIVE_TRACE'}]}],signal:AbortSignal.timeout(5000)}))
  await running;assert.ok(events.some(e=>e.type==='tool/call'));assert.ok(!events.some(e=>e.type==='tool/result'))
  const chunks=await completion
  assert.equal(chunks.filter(c=>c.type==='reasoning-delta').map(c=>c.text).join(''),'Inspecting the workspace.')
  assert.equal(events.filter(e=>e.type==='tool/call').length,1);assert.equal(events.filter(e=>e.type==='tool/result').length,1)
  assert.equal(events.find(e=>e.type==='tool/call').data.name,'exec_command');assert.equal(JSON.parse(events.find(e=>e.type==='tool/call').data.arguments).cmd,'pwd')
  assert.deepEqual(Object.keys(JSON.parse(events.find(e=>e.type==='tool/call').data.arguments)),['cmd'])
  assert.equal(events.find(e=>e.type==='tool/result').data.message.isError,false)
 }finally{await adapter.close();await rm(root,{recursive:true,force:true})}
})

test('installed Codex supports concurrent native threads and model discovery without inference', { skip: !process.env.KODE_TEST_CODEX_EXECUTABLE }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-codex-live-'))
  const profile = { executable: process.env.KODE_TEST_CODEX_EXECUTABLE, env: { CODEX_HOME: root } }
  const probe = new CodexSession(profile, root), session = new CodexSession(profile, root), second = new CodexSession(profile, root)
  try {
    const tools = [{ name: 'kode_sessions_list', description: 'List sessions', parameters: { type: 'object', properties: {}, additionalProperties: false } }]
    const [id, otherId] = await Promise.all([session.open({}, tools, AbortSignal.timeout(15000)), second.open({}, tools, AbortSignal.timeout(15000))])
    assert.equal(typeof id, 'string')
    assert.ok(id.length)
    assert.notEqual(id, otherId)
    assert.equal(session.rpc.closed, false)
    assert.equal(second.rpc.closed, false)
    const models = await probe.listModels(AbortSignal.timeout(15000))
    assert.ok(Array.isArray(models))
  } finally { await Promise.all([probe.close(), session.close(), second.close()]); await rm(root, { recursive: true, force: true }) }
})

test('native ACP approvals follow the owning dsh session policy and full-access setting', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-native-approval-')), log = join(root, 'wire.jsonl')
  const acp = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const profiles = await new AgentProfiles(join(root, 'profiles.json')).open([{ id: 'acp', name: 'ACP', type: 'custom', executable: process.execPath, args: [acp], env: { KODE_ACP_FIXTURE_LOG: log } }])
  let mode = 'workspace-write', policy = 'ask', prompted = 0
  const agent = { id: 'owned', session: { header: { cwd: root }, append() {} }, ctx: {
    parallel: async () => {}, tools: { execute: async () => { throw new Error('Unexpected delegated tool') } },
    get: name => name === 'sandboxPolicy' ? { resolve: () => ({ mode, workspaceRoot: root }) } : name === 'approval' ? { effectivePolicy: () => policy, request: async () => { prompted++; return 'rejected' } } : undefined,
  } }
  const adapter = new AgentRuntimeAdapter({ agents: { get: () => agent }, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } }) } }, profiles, { recordNative: () => {} })
  const request = id => ({ sessionId: agent.id, provider: profileRoute('acp'), model: 'fixture-fast', tools: [], signal: AbortSignal.timeout(5000), messages: [{ id, role: 'user', content: [{ type: 'text', text: 'APPROVAL' }] }] })
  try {
    await consume(adapter.stream(request('first')))
    assert.equal(prompted, 1)
    mode = 'danger-full-access'; policy = 'never'
    await consume(adapter.stream(request('second')))
    assert.equal(prompted, 1, 'explicit full access never opens a human approval prompt')
    mode = 'read-only'
    await consume(adapter.stream(request('third')))
    assert.equal(prompted, 2, 'confined never does not inherit a full-access grant')
    const records = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(records.filter(r => r.method === 'permission-result').map(r => r.params.outcome.optionId), ['deny', 'allow', 'deny'])
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('Claude autocompact applies session SDK settings on the same resumed native thread',async()=>{
 const root=await mkdtemp(join(tmpdir(),'kode-autocompact-')),log=join(root,'wire.jsonl')
 const profiles=await new AgentProfiles(join(root,'profiles.json')).open([{id:'claude-fixture',name:'Claude fixture',type:'claude',executable:process.execPath,args:[fileURLToPath(new URL('./fixture-acp-server.js',import.meta.url))],env:{KODE_ACP_FIXTURE_LOG:log}}])
 const events=[],session={header:{cwd:root},snapshotEvents:()=>events,append:(type,data)=>{const event={type,data,seq:events.length};events.push(event);return event}}
 const agent={id:'autocompact-fixture',session,ctx:{parallel:async()=>{},get:()=>undefined,tools:{execute:async()=>{throw new Error('No tools expected')}}}}
 const ctx={agents:{get:()=>agent},sessionProjections:{stateOf:()=>({lastTurn:1,lastStepBoundary:{kind:'start',step:1}})}}
 const adapter=new AgentRuntimeAdapter(ctx,profiles,{recordNative:()=>{},resolveProfile:async profile=>({...profile,type:'custom'})})
 const request=(id,text)=>({sessionId:agent.id,provider:profileRoute('claude-fixture'),model:'fixture-fast',messages:[{id,role:'user',source:{kind:'user'},content:[{type:'text',text}]}],tools:[],signal:AbortSignal.timeout(5000)})
 try{
  await consume(adapter.stream(request('one','first')))
  const thread=profiles.binding(agent.id).threadId
  session.append('plugin:kode/autocompact',{enabled:false})
  await consume(adapter.stream(request('two','second')))
  const rows=(await readFile(log,'utf8')).trim().split('\n').map(JSON.parse)
  assert.equal(rows.filter(row=>row.method==='session/new').length,1)
  const resumed=rows.find(row=>row.method==='session/load')
  assert.equal(resumed.params.sessionId,thread);assert.equal(resumed.params._meta.claudeCode.options.settings.autoCompactEnabled,false)
  assert.equal(profiles.binding(agent.id).profile.autoCompactEnabled,undefined,'launch profile remains immutable')
  assert.deepEqual(profiles.binding(agent.id).seenInputs,['one','two'])
 }finally{await adapter.close();await rm(root,{recursive:true,force:true})}
})

test('late native events cannot append a tool lifecycle after its step has closed',()=>{
 const writes=[],agent={id:'closed',session:{append:(...args)=>writes.push(args)}}
 const adapter=new AgentRuntimeAdapter({sessionProjections:{stateOf:()=>({lastTurn:1,lastStepBoundary:{kind:'end',step:1}})}},{},{recordNative(){}})
 assert.throws(()=>adapter.logCall(agent,'late','exec_command',{}),/open dsh step/)
 assert.throws(()=>adapter.logResult(agent,'late',[]),/open dsh step/)
 assert.equal(writes.length,0)
})

test('Claude title events synchronize cold sessions and live rename uses the existing native runtime', async () => {
  const binding = { threadId: 'claude-thread', profile: { id: 'claude', type: 'claude' } }
  let listener, synchronized = 0, renamed
  const ctx = { on: (name, fn) => { listener = fn }, agents: { get: () => undefined }, logger: { warn: assert.fail } }
  const adapter = new AgentRuntimeAdapter(ctx, { binding: () => binding }, { onThread: async agent => {
    assert.equal(agent.id, 'cold-session'); synchronized++
  } })
  listener({ id: 'cold-session' }, { type: 'session/title', data: { title: 'Renamed' } })
  await adapter.titleUpdates.get('cold-session')
  assert.equal(synchronized, 1)
  adapter.live.set('cold-session', { rename: async title => { renamed = title } })
  await adapter.renameSession({ id: 'cold-session' }, 'New native title')
  assert.equal(renamed, 'New native title')
  adapter.live.set('cold-session', { rename: async () => { throw Object.assign(new Error('Method not found'), { code: -32601 }) } })
  assert.equal(await adapter.renameSession({ id: 'cold-session' }, 'Persisted fallback'), false)
  adapter.live.clear()
  await adapter.renameSession({ id: 'cold-session' }, 'Cold title')
  assert.equal(adapter.probes.size, 0, 'cold renaming never launches a model or CLI')
  await adapter.close()
})

test('cold model discovery completes while skill discovery is still pending', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-cold-models-'))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'codex', name: 'Codex', type: 'codex', executable: process.execPath, args: [fixture] },
  ])
  const adapter = new AgentRuntimeAdapter({}, profiles)
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const queryStarted = Promise.withResolvers(), allowModels = Promise.withResolvers()
  const modelQuery = t.mock.method(CodexSession.prototype, 'listModels', async () => {
    queryStarted.resolve()
    await allowModels.promise
    return [{ id: 'fixture' }]
  })
  t.mock.method(CodexSession.prototype, 'listSkills', async () => {
    started.resolve()
    await release.promise
    return { skills: [], errors: [] }
  })
  try {
    const models = adapter.listModels(profileRoute('codex'))
    await Promise.race([Promise.all([queryStarted.promise, started.promise]), new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Cold queries did not overlap')), 2000))])
    const concurrent = adapter.listModels(profileRoute('codex'))
    allowModels.resolve()
    const result = await Promise.race([models, new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Model selection waited for skills')), 1000).unref())])
    assert.ok(result.length > 0)
    await concurrent
    await adapter.listModels(profileRoute('codex'))
    assert.equal(modelQuery.mock.callCount(), 1)
  } finally {
    allowModels.resolve()
    release.resolve()
    await adapter.close()
    await rm(root, { recursive: true, force: true })
  }
})

// Creating a conversation used to spawn a second native CLI purely because the
// catalog was keyed by directory: the creation probe ran in one cwd and the
// command mount probed the session cwd. One configuration now has one probe.
test('one native probe serves every directory and commands are classified per directory', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-shared-catalog-')), other = await mkdtemp(join(tmpdir(), 'kode-shared-catalog-b-'))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'codex', name: 'Codex', type: 'codex', executable: process.execPath, args: [fixture] },
    { id: 'codex-b', name: 'Codex B', type: 'codex', executable: process.execPath, args: [fixture] },
  ])
  const adapter = new AgentRuntimeAdapter({}, profiles)
  const modelQuery = t.mock.method(CodexSession.prototype, 'listModels', async () => ([{ id: 'fixture' }]))
  t.mock.method(CodexSession.prototype, 'listSkills', async () => ({ skills: [], errors: [] }))
  try {
    const first = await adapter.capabilities(profileRoute('codex'), profiles.get('codex'), root, 'fixture')
    const second = await adapter.capabilities(profileRoute('codex'), profiles.get('codex'), other, 'fixture')
    assert.equal(modelQuery.mock.callCount(), 1, 'a different directory must reuse the same probe')
    assert.deepEqual(first.models, second.models)
    const warm = await adapter.warmModels(profileRoute('codex'), profiles.get('codex'), 'fixture')
    assert.equal(warm.length, first.models.length, 'a warm catalog is returned without probing')
    // Codex ignores the model hint: one handshake advertises every model.
    assert.equal((await adapter.warmModels(profileRoute('codex'), profiles.get('codex'), 'other-hint')).length, warm.length)
    assert.equal(await adapter.warmModels(profileRoute('codex-b'), profiles.get('codex-b'), 'fixture'), null, 'a configuration never probed has no warm catalog')
  } finally {
    await adapter.close()
    await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true })
  }
})

test('selected Agent model discovery bypasses a saturated global catalog', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kode-catalog-priority-'))
  const ids = ['one', 'two', 'three', 'four', 'selected']
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open(ids.map(id => ({ id, name: id, type: 'codex', executable: process.execPath, args: [fixture] })))
  const adapter = new AgentRuntimeAdapter({}, profiles), gate = Promise.withResolvers()
  const started = new Set(), saturated = Promise.withResolvers()
  t.mock.method(CodexSession.prototype, 'listSkills', async () => ({ skills: [], errors: [] }))
  t.mock.method(CodexSession.prototype, 'listModels', async function () {
    started.add(this.profile.id)
    if (started.size === 3) saturated.resolve()
    if (this.profile.id !== 'selected') await gate.promise
    return [{ id: 'fixture', displayName: this.profile.id }]
  })
  const broad = ids.slice(0,4).map(id => adapter.listModels(profileRoute(id)))
  try {
    await Promise.race([saturated.promise, new Promise((_, reject) => setTimeout(() => reject(new Error('catalog did not start')), 2000).unref())])
    assert.equal(started.size, 3)
    const selected = await adapter.listModels(profileRoute('selected'), profiles.get('selected'))
    assert.equal(selected[0].name, 'selected')
    assert.equal(started.has('four'), false)
  } finally { gate.resolve(); await Promise.allSettled(broad); await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('native title sync skips prompt fallbacks and retries a pre-binding rename after the first native turn', async () => {
  const received = [], binding = { profile: { id: 'team-codex', type: 'codex' } }
  let listener
  const ctx = { on: (_, callback) => { listener = callback }, logger: { warn: assert.fail } }
  const adapter = new AgentRuntimeAdapter(ctx, { binding: () => binding }, {
    onThread: async (_, title) => { received.push(title); return true },
  })
  const session = { id: 'dsh-id' }
  const update = (title, kind) => listener(session, { type: 'session/title', data: { title, source: { kind } } })
  update('Initial prompt', 'fallback')
  update('User selected', 'user')
  assert.deepEqual(received, [])
  binding.threadId = 'native-id'
  listener(session, { type: 'turn/end' })
  await adapter.titleUpdates.get(session.id)
  update('Generated title', 'provider')
  await adapter.titleUpdates.get(session.id)
  listener(session, { type: 'turn/end' })
  await adapter.titleUpdates.get(session.id)
  assert.deepEqual(received, ['User selected', 'Generated title'])
})

test('injects kode-memory prompt once per native thread when memory_search is enabled and re-injects after context reset', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-cursor-memory-')), cwd = join(root, 'palm-tools'), log = join(root, 'wire.jsonl')
  await mkdir(cwd)
  const acp = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'cursor-fixture', name: 'Cursor fixture', type: 'cursor', executable: process.execPath, args: [acp], env: { KODE_ACP_FIXTURE_LOG: log, CURSOR_CONFIG_DIR: root } },
  ])
  const events = []
  const session = { header: { cwd }, snapshotEvents: () => events, append: (type, data) => { const event = { type, data, seq: events.length }; events.push(event); return event } }
  const agent = { id: 'cursor-memory-session', session, ctx: { parallel: async () => {}, get: () => undefined, tools: { execute: async () => { throw new Error('No tools expected') } } } }
  const ctx = { agents: { get: () => agent }, sessionProjections: { stateOf: (s, key) => key === 'kodeTurnBoundary' ? { lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } } : undefined } }
  let memoryEnabled = true
  const adapter = new AgentRuntimeAdapter(ctx, profiles, {
    recordNative: () => {},
    integrationSettings: async () => ({ messaging_enabled: false, memory_enabled: memoryEnabled }),
  })
  const request = (id, text, tools = [{ name: 'memory_search', description: 'search memory', parameters: { type: 'object' } }]) => ({
    sessionId: agent.id, provider: profileRoute('cursor-fixture'), model: 'fixture-fast',
    messages: [{ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] }],
    tools, signal: AbortSignal.timeout(5000),
  })
  try {
    await consume(adapter.stream(request('one', 'first turn')))
    await consume(adapter.stream(request('two', 'second turn')))
    await adapter.closeSession(agent.id)
    await profiles.resetContext(agent.id, 'clear-1')
    events.push({ type: 'plugin:kode/history-edit', data: { id: 'clear-1' }, seq: events.length })
    await consume(adapter.stream(request('three', 'after reset')))
    await adapter.closeSession(agent.id)
    await profiles.resetContext(agent.id, 'clear-2')
    memoryEnabled = false
    await consume(adapter.stream(request('four', 'disabled turn')))
    memoryEnabled = true
    await consume(adapter.stream(request('five', 'ACP_COMPACT')))
    assert.equal(profiles.binding(agent.id).memoryReminderThreadId, profiles.binding(agent.id).threadId)
    await consume(adapter.stream(request('six', 'continue')))
    await consume(adapter.stream(request('seven', 'normal')))
    const tools = ['memory_search', 'memory_propose'].map(name => ({ name, description: name, parameters: { type: 'object' } }))
    await consume(adapter.stream(request('eight', '记住规则', tools)))
    await consume(adapter.stream(request('nine', 'continue')))
    await consume(adapter.stream(request('ten', 'normal')))

    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const prompts = rows.filter(row => row.method === 'session/prompt').map(row => row.params.prompt)
    assert.deepEqual(prompts.map(parts => parts.filter(p => p.text?.includes('<kode-memory-reminder>')).length),
      [0, 0, 0, 0, 0, 1, 0, 1, 1, 0])
    assert.match(prompts[8].at(-1).text, /上轮/)

    const firstMemoryBlock = prompts[0].find(part => part.type === 'text' && part.text.includes('<kode-memory>'))
    assert.ok(firstMemoryBlock, 'first turn on Cursor ACP receives <kode-memory> instructions')
    assert.deepEqual(firstMemoryBlock.annotations, { audience: ['assistant'] })
    assert.ok(firstMemoryBlock.text.includes('backend=`cursor`'))
    assert.ok(firstMemoryBlock.text.includes('scope=`project:palm-tools`'))
    assert.doesNotMatch(firstMemoryBlock.text, /query="project:/)
    assert.match(firstMemoryBlock.text, /按任务关键词检索/)
    assert.match(firstMemoryBlock.text, /启动快照不计入召回次数/)

    assert.equal(prompts[1].some(part => part.text?.includes('<kode-memory>')), false, 'second turn on same native thread must not duplicate <kode-memory>')
    assert.equal(prompts[2].some(part => part.text?.includes('<kode-memory>')), true, 'new native thread after context reset receives <kode-memory> again')
    assert.equal(prompts[3].some(part => part.text?.includes('<kode-memory>')), false, 'disabled memory_enabled skips <kode-memory>')
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('reopens an ACP runtime when newly registered tools arrive after a tool-less start, and keeps runtime when tools shrink', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-acp-tool-refresh-')), cwd = join(root, 'proj'), log = join(root, 'wire.jsonl')
  await mkdir(cwd)
  const acp = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'agy-fixture', name: 'Antigravity fixture', type: 'antigravity', executable: process.execPath, args: [acp], env: { KODE_ACP_FIXTURE_LOG: log } },
  ])
  const events = []
  const session = { header: { cwd }, snapshotEvents: () => events, append: (type, data) => { const event = { type, data, seq: events.length }; events.push(event); return event } }
  const agent = { id: 'acp-refresh-session', session, ctx: { parallel: async () => {}, get: () => undefined, tools: { execute: async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }) } } }
  const ctx = { agents: { get: () => agent }, sessionProjections: { stateOf: (s, key) => key === 'kodeTurnBoundary' ? { lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } } : undefined } }
  const adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative: () => {}, integrationSettings: async () => ({ messaging_enabled: true, memory_enabled: false }) })
  const request = (id, text, tools) => ({
    sessionId: agent.id, provider: profileRoute('agy-fixture'), model: 'fixture-fast',
    messages: [{ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] }],
    tools, signal: AbortSignal.timeout(5000),
  })
  try {
    await consume(adapter.stream(request('t1', 'first', [])))
    await consume(adapter.stream(request('t2', 'second', [{ name: 'kode_sessions_list', description: 'list', parameters: { type: 'object' } }])))
    await consume(adapter.stream(request('t3', 'third', [])))

    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const created = rows.filter(row => row.method === 'session/new')
    const loaded = rows.filter(row => row.method === 'session/load')
    const prompts = rows.filter(row => row.method === 'session/prompt')
    assert.equal(created.length, 1)
    assert.deepEqual(created[0].params.mcpServers, [], 'first start had zero tools')
    assert.equal(loaded.length, 1, 'newly arrived tools reopen runtime once with mcpServers')
    assert.equal(loaded[0].params.mcpServers.length, 1)
    assert.equal(loaded[0].params.mcpServers[0].name, 'kode')
    assert.equal(prompts.length, 3, 'shrinking tool set on turn 3 does not needlessly reopen runtime')
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('DSH recalls only additions to the startup snapshot and resets dedupe with the native thread', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-thread-recall-')), log = join(root, 'wire.jsonl')
  const acp = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'cursor-fixture', name: 'Cursor fixture', type: 'cursor', executable: process.execPath, args: [acp], env: { KODE_ACP_FIXTURE_LOG: log, CURSOR_CONFIG_DIR: root } },
  ])
  const events = [], calls = []
  const session = { header: { cwd: root }, snapshotEvents: () => events, append: (type, data) => { const event = { type, data, seq: events.length }; events.push(event); return event } }
  const hits = Array.from({ length: 6 }, (_, i) => ({
    id: 'fixture-' + i, scope: 'project:desk', kind: 'gotcha', score: 0.55, confidence: 0.9, snippet: 'rule ' + i,
  }))
  const execute = async ({ name }) => {
    calls.push(name)
    return { content: [{ type: 'text', text: JSON.stringify({ scope: 'project:desk', hits: name === 'memory_context' ? hits.slice(0, 2) : hits }) }] }
  }
  const agent = { id: 'thread-recall', session, ctx: { parallel: async () => {}, get: () => undefined, tools: { execute } } }
  const ctx = { agents: { get: () => agent }, sessionProjections: { stateOf: (s, key) => key === 'kodeTurnBoundary' ? { lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } } : undefined } }
  const adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative: () => {}, integrationSettings: async () => ({ memory_enabled: true }) })
  const run = id => consume(adapter.stream({
    sessionId: agent.id, provider: profileRoute('cursor-fixture'), model: 'fixture-fast',
    messages: [{ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'review IPC channels' }] }],
    tools: ['memory_search', 'memory_context'].map(name => ({ name, description: name, parameters: { type: 'object' } })),
    signal: AbortSignal.timeout(5000),
  }))
  try {
    await run('one')
    await run('two')
    await adapter.closeSession(agent.id)
    await profiles.resetContext(agent.id, 'clear-1')
    await run('three')
    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const prompts = rows.filter(row => row.method === 'session/prompt').map(row => row.params.prompt.map(block => block.text).join('\n'))
    assert.deepEqual(calls, ['memory_context', 'memory_search', 'memory_context', 'memory_search'])
    for (const turn of [0, 2]) {
      assert.deepEqual(prompts[turn].match(/fixture-\d/g), ['fixture-0', 'fixture-1', 'fixture-2', 'fixture-3', 'fixture-4'])
    }
    assert.doesNotMatch(prompts[1], /fixture-\d|kode-memory/)
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})

test('partner skills reach the model through the session proxy and disappear after scope invalidation', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'kode-partner-skill-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const log = join(root, 'wire.jsonl')
  await writeFile(join(root, 'SKILL.md'), 'Private skill instructions')
  const acp = fileURLToPath(new URL('./fixture-acp-server.js', import.meta.url))
  const profiles = await new AgentProfiles(join(root, 'agents.json')).open([
    { id: 'partner', name: 'Partner', type: 'custom', protocol: 'acp', executable: process.execPath,
      args: [acp], env: { KODE_ACP_FIXTURE_LOG: log } },
  ])
  const events = []
  const session = { header: { cwd: root }, snapshotEvents: () => events, append: (type, data) => {
    const event = { type, data, seq: events.length }
    events.push(event)
    return event
  } }
  const agent = { id: 'partner-session', session, ctx: { parallel: async () => {}, get: () => undefined } }
  const sessionProjections = { stateOf: (_session, key) => key === 'kodeTurnBoundary'
    ? { lastTurn: 1, lastStepBoundary: { kind: 'start', step: 1 } } : undefined }
  const adapter = new AgentRuntimeAdapter({ agents: { get: () => agent }, sessionProjections }, profiles, { recordNative: () => {} })
  let authorized = true
  adapter.resolveProfile = async profile => ({ ...profile, botContext: { botId: 'owner' },
    botCapabilities: { skills: new Map(authorized ? [['partner-skill', { root, description: 'Partner only' }]] : []), servers: new Map() } })
  const request = (id, text) => consume(adapter.stream({
    sessionId: agent.id, provider: profileRoute('partner'), model: 'fixture-fast',
    messages: [{ id, role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text }] }],
    tools: [], signal: AbortSignal.timeout(5000),
  }))
  try {
    await request('first', 'PARTNER_SKILL_TOOL')
    await request('second', 'Another turn')
    authorized = false
    await adapter.invalidateExtensions('owner')
    await request('third', 'After revocation')
    const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
    const prompts = rows.filter(row => row.method === 'session/prompt')
    assert.deepEqual(prompts.map(row => row.params.prompt.some(part => part.text.includes('[Kode partner skills]'))), [true, false, false])
    assert.match(JSON.stringify(rows.find(row => row.method === 'tool-result')), /Private skill instructions/)
    assert.equal(rows.find(row => row.method === 'session/load').params.mcpServers.length, 0)
    assert.doesNotMatch(JSON.stringify(events), /\[Kode partner skills\]/)
  } finally { await adapter.close() }
})

for (const scenario of ['original home', 'missing rollout', 'wrong thread', 'extra text', 'permission denied', 'replacement rejected']) {
  test(`Codex rollout recovery with ${scenario}`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'kode-rollout-recovery-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const legacyHome = join(root, 'bots-runtime', 'bot', 'main', 'target')
    const currentHome = join(root, 'codex')
    const previous = '01a26501-67cb-79b2-a222-f786112b7b07'
    await mkdir(legacyHome, { recursive: true })
    await writeFile(join(legacyHome, previous), 'old rollout')
    const log = join(root, 'wire.jsonl')
    const profiles = await new AgentProfiles(join(root, 'agents.json')).open([{
      id: 'codex', name: 'Codex', type: 'codex', executable: process.execPath, args: [fixture],
      env: {
        CODEX_HOME: scenario === 'original home' ? legacyHome : currentHome,
        KODE_FIXTURE_REQUIRE_ROLLOUT: '1', KODE_FIXTURE_RPC_LOG: log,
        ...(scenario === 'wrong thread' ? { KODE_FIXTURE_RESUME_ERROR: 'no rollout found for thread id other' } : {}),
        ...(scenario === 'extra text' ? { KODE_FIXTURE_RESUME_ERROR: `no rollout found for thread id ${previous} (permission denied)` } : {}),
        ...(scenario === 'permission denied' ? { KODE_FIXTURE_RESUME_ERROR: 'permission denied' } : {}),
        ...(scenario === 'replacement rejected' ? { KODE_FIXTURE_START_ERROR: `no rollout found for thread id ${previous}` } : {}),
      },
    }])
    await profiles.bindNative('recovery', 'codex', previous)
    await profiles.patchBinding('recovery', { supersededThreads: ['older'] })
    const prior = { id: 'prior', role: 'user', source: { kind: 'human' }, content: [{ type: 'text', text: 'Prior conversation context' }] }
    const incoming = { ...prior, id: 'current', content: [{ type: 'text', text: 'Current question' }] }
    const events = [prior, incoming].map((data, seq) => ({ seq, type: 'user/message', data }))
    const agent = {
      id: 'recovery',
      session: { header: { cwd: root }, append: () => {}, snapshotEvents: () => events,
        surface: { nodes: [0, 1] }, eventAt: seq => events[seq] },
      ctx: { parallel: async () => {}, get: () => undefined },
    }
    const ctx = { agents: { get: () => agent }, sessionProjections: { stateOf: () => ({ lastTurn: 1, lastStepBoundary: { kind: 'start' } }) } }
    const adapter = new AgentRuntimeAdapter(ctx, profiles, { recordNative: () => {} })
    try {
      const turn = consume(adapter.stream({ sessionId: agent.id, provider: profileRoute('codex'), model: 'fixture',
        messages: [incoming], tools: [], signal: AbortSignal.timeout(5000) }))
      const success = ['original home', 'missing rollout'].includes(scenario)
      const recovered = ['missing rollout', 'replacement rejected'].includes(scenario)
      if (success) await turn
      else await assert.rejects(turn, scenario === 'replacement rejected' ? /Agent RPC thread\/start:/ : /Agent RPC thread\/resume:/)
      const rows = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
      assert.deepEqual(rows.filter(row => /^thread\/(resume|start|unarchive)$|^turn\/start$/.test(row.method)).map(row => row.method),
        ['thread/resume', ...(recovered ? ['thread/start'] : []), ...(success ? ['turn/start'] : [])])
      const saved = (await new AgentProfiles(profiles.path).open()).binding(agent.id)
      assert.deepEqual(saved.supersededThreads, recovered ? ['older', previous] : ['older'])
      assert.equal(saved.threadId, scenario === 'missing rollout' ? 'same-native-id' : recovered ? null : previous)
      if (recovered) assert.equal(saved.agentSwitchBootstrap, !success)
      if (scenario === 'missing rollout') {
        const input = rows.find(row => row.method === 'turn/start').params.input
        assert.match(input[0].text, /Prior conversation context/)
        assert.doesNotMatch(input[0].text, /Current question/)
        assert.equal(input[1].text, 'Current question')
      }
      assert.equal(await readFile(join(legacyHome, previous), 'utf8'), 'old rollout')
    } finally {
      await adapter.close()
    }
  })
}

test('freshModels reads what the CLI advertises now, and a dropped or refreshed catalog announces the change', async () => {
  const profile = { id: 'route-fixture', name: 'Fixture', type: 'claude' }, provider = profileRoute(profile.id)
  const adapter = new AgentRuntimeAdapter({ logger: { warn() {} } }, { list: () => [profile], bindings: {} }, { modelCatalogRefreshDelayMs: 0 })
  let probes = 0, advertised = [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }]
  adapter.probeCatalog = () => { probes++; return { models: Promise.resolve({ models: structuredClone(advertised) }), probe: Promise.resolve() } }
  const changed = []
  adapter.onCatalogsChanged = name => changed.push(name)
  const root = await mkdtemp(join(tmpdir(), 'kode-route-catalog-'))
  try {
    // A warm entry says "high"; the CLI has moved on since it was cached.
    const key = adapter.catalogFamily(adapter.catalogKey(provider, profile, 0, 'model-a'))
    adapter.catalogs.set(key, { readyModels: [{ id: 'model-a', reasoningEfforts: [{ id: 'high' }] }] })
    advertised = [{ id: 'model-a', reasoningEfforts: [{ id: 'medium' }] }]
    assert.deepEqual(await adapter.freshModels(provider, profile, 'model-a'), advertised, 'the cache is not consulted')
    assert.equal(probes, 1)
    // A failed probe is the caller's error to report, not an empty catalog.
    adapter.probeCatalog = () => { throw new Error('spawn claude ENOENT') }
    await assert.rejects(adapter.freshModels(provider, profile, 'model-a'), /spawn claude ENOENT/)

    // Dropping a catalog and replacing a disk entry with a fresh probe both re-check saved routes.
    adapter.invalidateModels(provider)
    assert.deepEqual(changed, [provider])
    adapter.probeCatalog = () => ({ models: Promise.resolve({ models: advertised }), probe: Promise.resolve() })
    adapter.modelCatalogCacheFile = join(root, 'catalog.json')
    adapter.diskCatalog.set(key, { models: [{ id: 'model-a' }], savedAt: Date.now() })
    await adapter.capabilities(provider, profile, process.cwd(), 'model-a', false, false)
    for (let i = 0; i < 100 && changed.length < 2; i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.deepEqual(changed, [provider, provider])
    // A listener that throws cannot break the catalog path it observes.
    adapter.onCatalogsChanged = () => { throw new Error('listener failed') }
    assert.doesNotThrow(() => adapter.catalogsChanged(provider))
  } finally { await adapter.close(); await rm(root, { recursive: true, force: true }) }
})
