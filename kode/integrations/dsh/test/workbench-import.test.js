import test from 'node:test'
import assert from 'node:assert/strict'
import { backendProfile, saveNativeTab, syncNativeTabs } from '../src/workbench-import.js'
import { NativeSessionDirectory } from '../src/native-session-directory.js'
import { buildHistorySeed } from '../src/native-history.js'

function fixture() {
  let value = { version: 1, gui: { tabs: [{ session_id: 'opened-tab' }] } }, revision = 0
  const client = { call: async (path, update) => {
    if (path.endsWith('/catalog')) return { backends: { codex: { command: 'codex' }, tcodex: { command: 'tcodex' } } }
    if (update) { assert.equal(update.expected_revision, revision); value = structuredClone(update.value); revision++ }
    return { revision, value: structuredClone(value) }
  } }
  const profiles = { binding: () => ({ threadId: 'native-thread', profile: { id: 'team', type: 'codex', name: 'Team worker', executable: 'tcodex' } }) }
  return { client, profiles, state: () => value, closeTabs: () => { value.gui.tabs = []; revision++ } }
}
test('native registrations keep executable identity and survive opened-tab replacement', async () => {
  const h = fixture(), agent = { id: 'inline-session', session: { header: { cwd: '/srv/project' }, requestHeader: () => ({ config: { model: 'model-a' } }) } }
  await saveNativeTab(h.client, h.profiles, agent, 'Helper')
  assert.equal(h.state().gui.tabs.length, 1)
  assert.equal(h.state().native_sessions[0].backend_key, 'tcodex')
  h.closeTabs()
  await saveNativeTab(h.client, h.profiles, agent, 'Renamed helper')
  assert.equal(h.state().gui.tabs.length, 0)
  assert.equal(h.state().native_sessions.length, 1)
  assert.equal(h.state().native_sessions[0].title, 'Renamed helper')
  assert.equal(h.state().native_sessions[0].dsh_session_id, 'inline-session')
  assert.equal(h.state().native_sessions[0].transport_kind, 'pty')
})
test('cold-session reconciliation reads summaries without activating any Agent', async () => {
  const h = fixture()
  const controller = { list: async () => ({ items: [{ sessionId: 'inline-session', cwd: '/srv/project', projections: { values: { title: 'Cold helper', modelSelection: { lastUsed: { model: 'model-a' } } } } }] }) }
  await syncNativeTabs(controller, h.client, h.profiles)
  assert.equal(h.state().native_sessions[0].title, 'Cold helper')
  assert.equal(h.state().native_sessions[0].model, 'model-a')
})
test('cold reconciliation retains known titles and models when projection caches are rebuilding',async()=>{
 const h=fixture(),agent={id:'inline-session',session:{header:{cwd:'/srv/project'},requestHeader:()=>({config:{model:'original-model'}})}}
 await saveNativeTab(h.client,h.profiles,agent,'Original title')
 await syncNativeTabs({list:async()=>({items:[{sessionId:agent.id,cwd:'/srv/project',projections:{values:{}}}]})},h.client,h.profiles)
 assert.equal(h.state().native_sessions[0].title,'Original title');assert.equal(h.state().native_sessions[0].model,'original-model')
})

function importFixture({ registered = false, cached = false, persisted = cached, available = true, profile = true } = {}) {
  const tab = { backend_key: 'codex', session_id: 'saved-thread', cwd: '/srv/saved-project', title: 'Saved work' }
  const id = `session-kode-${createHash('sha256').update('codex:saved-thread').digest('hex').slice(0,32)}`
  let workspace = registered ? { id: 'workspace', attachSession: async () => {} } : undefined
  const calls = [], state = { version: 1, ...(cached ? { imports: { [id]: { formatVersion: 3 } } } : {}) }
  const registry = { list: () => workspace ? [{ ...workspace, path: tab.cwd }] : [], resolveByPath: async path => { calls.push(['resolve',path]); return workspace }, create: async path => { calls.push(['register',path]); return workspace ??= { id: 'workspace', attachSession: async id => calls.push(['attach',id]) } } }
  const client = { call: async (path, update) => path.endsWith('/transcript') ? { available, messages: [] } : { revision: 1, value: update?.value ?? state } }
  const agent = { selectModel() {}, session: {}, ctx: { sessions: { flush: async () => {} } } }
  const services = { workspaceRegistry: registry, kodeAgents: { profiles: { list: () => profile ? [{ id: 'kode-codex', name: 'codex' }] : [], bindNative: async () => {} }, recordBinding() {} }, kodeNativeFactory: { importHistory: async (...args) => calls.push(['seed', ...args]) }, sessionController: { list: async () => ({ items: persisted ? [{ sessionId: id }] : [] }), create: async request => { persisted = true; calls.push(['session',request]); return {sessionId:request.sessionId} }, resolveAgent: async () => ({agent}), rename: async () => {} } }
  return { tab, id, calls, client, ctx: { get: key => services[key] } }
}
import { createHash } from 'node:crypto'
import { importSavedSession } from '../src/workbench-import.js'
test('builtin backend IDs resolve the configured profile without matching its display name',async()=>{
 const h=importFixture({cached:true});h.tab.backend_key='builtin-dsh'
 h.tab.dsh_session_id=h.id
 h.ctx.get('kodeAgents').profiles.list=()=>[{id:'builtin-dsh',name:'DeepSeek Harness',type:'dsh'}]
 const result=await importSavedSession(h.ctx,h.client,h.tab)
 assert.equal(result.sessionId,h.id)
 assert.ok(!h.calls.some(row=>row[0]==='seed'||row[0]==='session'))
})
test('desktop backend aliases resolve a renamed configured profile',async()=>{
 const h=importFixture({cached:true});h.tab.backend_key='team-backend';h.tab.dsh_session_id=h.id
 const profiles=h.ctx.get('kodeAgents').profiles
 profiles.list=()=>[{id:'configured-worker',name:'Renamed worker',type:'codex'}]
 profiles.sharedState={desktop_ids:{'configured-worker':'team-backend'}}
 const result=await importSavedSession(h.ctx,h.client,h.tab)
 assert.equal(result.sessionId,h.id)
})
test('opening a saved session registers its existing original directory before creating the session', async () => {
  const h=importFixture();const result=await importSavedSession(h.ctx,h.client,h.tab)
  assert.equal(result.sessionId,h.id)
  assert.deepEqual(h.calls.find(row=>row[0]==='register'),['register',h.tab.cwd])
  assert.ok(h.calls.findIndex(row=>row[0]==='register') < h.calls.findIndex(row=>row[0]==='session'))
  assert.equal(h.calls.find(row=>row[0]==='seed')[3],h.tab.cwd)
})
test('an already imported history can restore missing workspace registration without rereading or reseeding it',async()=>{
 const h=importFixture({cached:true});await importSavedSession(h.ctx,h.client,h.tab)
 assert.equal(h.calls.filter(row=>row[0]==='register').length,1)
 assert.equal(h.calls.filter(row=>row[0]==='seed'||row[0]==='session').length,0)
})
test('existing registrations are reused and invalid histories never create empty projects',async()=>{
 const existing=importFixture({registered:true});await importSavedSession(existing.ctx,existing.client,existing.tab)
 assert.equal(existing.calls.filter(row=>row[0]==='register').length,0)
 for(const config of [{available:false},{profile:false}]){
  const h=importFixture(config);await assert.rejects(importSavedSession(h.ctx,h.client,h.tab))
  assert.equal(h.calls.filter(row=>row[0]==='register').length,0)
 }
})

test('saved imports reuse the native identity and respect the users archived duplicate', async()=>{
 const h=importFixture({registered:true}),profiles=h.ctx.get('kodeAgents').profiles,registry=h.ctx.get('workspaceRegistry'),controller=h.ctx.get('sessionController')
 profiles.bindings={'original':{threadId:h.tab.session_id,profile:{id:'kode-codex'}},'already-imported':{threadId:h.tab.session_id,profile:{id:'kode-codex'}}}
 profiles.binding=id=>profiles.bindings[id];registry.archivedSessionIds=['original'];h.tab.dsh_session_id='original'
 controller.list=async()=>({items:[{sessionId:'original'},{sessionId:'already-imported'}]})
 controller.resolveAgent=async()=>{throw new Error('existing imports must not start an Agent')}
 const result=await importSavedSession(h.ctx,h.client,h.tab)
 assert.equal(result.sessionId,'already-imported');assert.equal(result.imported,false)
 assert.deepEqual(registry.archivedSessionIds,['original']);assert.ok(!h.calls.some(row=>row[0]==='seed'||row[0]==='session'))
})

test('cold reconciliation never replaces an active native alias with its archived duplicate',async()=>{
 const h=fixture(),call=h.client.call;h.client.call=async(path,update)=>path.endsWith('/workspaces')?{revision:0,value:{global:{archivedSessionIds:['archived']}}}:call(path,update)
 await syncNativeTabs({list:async()=>({items:[{sessionId:'active',cwd:'/srv/project',updatedAt:100,projections:{values:{title:'Kept conversation'}}},{sessionId:'archived',cwd:'/srv/project',updatedAt:200,projections:{values:{title:'Archived duplicate'}}}]})},h.client,h.profiles)
 assert.equal(h.state().native_sessions.length,1);assert.equal(h.state().native_sessions[0].dsh_session_id,'active');assert.equal(h.state().native_sessions[0].title,'Kept conversation')
})

test('saved sessions already owned by a live dsh runtime reuse its shared view without importing', async () => {
  const h = importFixture()
  const live = { id: 42, runtime: 'dsh', backend_key: h.tab.backend_key, native_thread_id: h.tab.session_id, session_uuid: 'existing-dsh-session', status: 'idle', owner_alive: true }
  const call = h.client.call
  h.client.call = async (path, body) => path.endsWith('/runtime/sessions?live_only=1') ? { sessions: [{...live, backend_key:'other-agent'}, live] } : call(path, body)
  assert.deepEqual(await importSavedSession(h.ctx, h.client, h.tab), {sharedSession:live, imported:false})
  assert.deepEqual(h.calls, [])
})

test('native catalog synchronization retains an explicit default-icon choice across repeated saves', async () => {
  const h = fixture(), agent = { id: 'inline-session', session: { header: { cwd: '/srv/project' }, requestHeader: () => ({ config: { model: 'model-a' } }) } }
  const doc = await h.client.call('/api/v1/messaging/workbench/documents/session-index')
  doc.value.presentation = { sessionAvatars: { [agent.id]: null } }
  await h.client.call('/api/v1/messaging/workbench/documents/session-index', { expected_revision: doc.revision, value: doc.value })
  await saveNativeTab(h.client, h.profiles, agent, 'Default icon')
  await saveNativeTab(h.client, h.profiles, agent, 'Default icon')
  assert.equal(h.state().native_sessions[0].avatar_id, null)
  assert.ok(Object.hasOwn(h.state().presentation.sessionAvatars, agent.id))
  assert.equal(h.state().presentation.sessionAvatars[agent.id], null)
})

test('shared import markers rebuild a missing local session before attaching it', async () => {
  for (const bound of [false, true]) {
    const h = importFixture({ cached: true, persisted: false })
    if (bound) h.ctx.get('kodeAgents').profiles.binding = () => ({ threadId: h.tab.session_id, profile: { id: 'kode-codex' } })
    const result = await importSavedSession(h.ctx, h.client, h.tab)
    assert.equal(result.sessionId, h.id)
    assert.equal(h.calls.filter(row => row[0] === 'seed').length, 1)
    assert.equal(h.calls.filter(row => row[0] === 'session').length, 1)
    assert.ok(h.calls.findIndex(row => row[0] === 'session') < h.calls.findIndex(row => row[0] === 'attach'))
    const seed = h.calls.find(row => row[0] === 'seed')
    assert.equal(seed[1], h.id)
    assert.equal(seed[3], h.tab.cwd)
  }
})

test('missing local imports with unavailable native history leave the workspace untouched', async () => {
  const h = importFixture({ cached: true, persisted: false, available: false })
  await assert.rejects(importSavedSession(h.ctx, h.client, h.tab), /transcript is unavailable/)
  assert.equal(h.calls.filter(row => ['register', 'seed', 'session', 'attach'].includes(row[0])).length, 0)
})

test('cold saved runtime projections do not bypass local history recovery', async () => {
  const h = importFixture({ cached: true, persisted: false }), call = h.client.call
  h.client.call = async (path, body) => path.endsWith('/runtime/sessions?live_only=1') ? { sessions: [{
    runtime: 'dsh', backend_key: h.tab.backend_key, native_thread_id: h.tab.session_id,
    runtime_saved: true, runtime_online: true, status: 'idle',
  }] } : call(path, body)
  const result = await importSavedSession(h.ctx, h.client, h.tab)
  assert.equal(result.sessionId, h.id)
  assert.ok(h.calls.some(row => row[0] === 'seed'))
})

test('saved history remains readable in a registered workspace whose directory was removed', async () => {
  const h = importFixture({ registered: true })
  h.ctx.get('workspaceRegistry').resolveByPath = async () => { throw new Error('ENOENT') }
  const result = await importSavedSession(h.ctx, h.client, h.tab)
  assert.equal(result.sessionId, h.id)
  assert.ok(h.calls.some(row => row[0] === 'seed'))
  assert.ok(!h.calls.some(row => row[0] === 'register'))
})

test('Claude title synchronization persists through Kode and retries failures before committing metadata', async () => {
  const h = fixture(), calls = [], call = h.client.call
  h.profiles.binding = () => ({ threadId: 'claude-thread', profile: { id: 'kode-claude', type: 'claude', name: 'Claude', executable: 'claude' } })
  let fail = true
  h.client.call = async (path, body) => {
    if (path.endsWith('/catalog')) return { backends: { claude: { command: 'claude' } } }
    if (path.endsWith('/native-title')) {
      calls.push(body)
      if (fail) throw new Error('fixture native title write failed')
      return { updated: true }
    }
    return call(path, body)
  }
  const agent = { id: 'session', session: { header: { cwd: '/srv/project' }, requestHeader: () => ({}) } }
  let liveTitle
  const options = { renameNative: async title => { liveTitle = title } }
  await assert.rejects(saveNativeTab(h.client, h.profiles, agent, 'Renamed Claude', options), /native title write failed/)
  assert.equal(h.state().native_sessions, undefined)
  fail = false
  await saveNativeTab(h.client, h.profiles, agent, 'Renamed Claude', options)
  assert.equal(liveTitle, 'Renamed Claude')
  assert.equal(h.state().native_sessions[0].native_title, 'Renamed Claude')
  await saveNativeTab(h.client, h.profiles, agent, 'Renamed Claude', options)
  assert.equal(calls.length, 2, 'unchanged titles require no additional native writes')
  assert.deepEqual(calls[0], { backend_key: 'claude', session_id: 'claude-thread', cwd: '/srv/project', title: 'Renamed Claude' })
})
test('a takeover import archives earlier copies of the same native thread and keeps other threads', async () => {
 const h=importFixture({registered:true}),profiles=h.ctx.get('kodeAgents').profiles,registry=h.ctx.get('workspaceRegistry'),archived=[],released=[]
 profiles.bindings={'old-copy':{threadId:h.tab.session_id,profile:{id:'kode-codex'}},'older-archived':{threadId:h.tab.session_id,profile:{id:'kode-codex'}},'other-thread':{threadId:'another',profile:{id:'kode-codex'}},'other-profile':{threadId:h.tab.session_id,profile:{id:'kode-antigravity'}}}
 registry.archivedSessionIds=['older-archived'];registry.archiveSession=async(id,options)=>{assert.deepEqual(options,{stopActivity:true});archived.push(id)}
 h.ctx.get('kodeNativeFactory').release=async id=>released.push(id)
 const result=await importSavedSession(h.ctx,h.client,h.tab,{fresh:true})
 assert.notEqual(result.sessionId,'old-copy')
 assert.deepEqual(archived,['old-copy']);assert.deepEqual(released,['old-copy'])
})
test('a takeover reloads the stored copy in place and falls back to a fresh copy when turns cannot be placed', async () => {
 for (const placeable of [true, false]) {
  const h=importFixture({registered:true}),profiles=h.ctx.get('kodeAgents').profiles,registry=h.ctx.get('workspaceRegistry'),controller=h.ctx.get('sessionController'),factory=h.ctx.get('kodeNativeFactory')
  profiles.bindings={'stored-copy':{threadId:h.tab.session_id,profile:{id:'kode-codex'}}};profiles.binding=id=>profiles.bindings[id]
  registry.archivedSessionIds=['stored-copy'];const unarchived=[];registry.unarchiveSession=async id=>unarchived.push(id);registry.archiveSession=async()=>{}
  controller.list=async()=>({items:[{sessionId:'stored-copy'}]})
  const time=1767225600000,selection={provider:'kode-agent-kode-codex',model:'m'}
  const stored=[{type:'turn/start',seq:0,time,data:{turn:1}},{type:'request/header',seq:1,time,data:{header:{config:selection},reason:'initial'}},{type:'turn/end',seq:2,time:time+10,data:{turn:1,reason:{kind:'completed'}}}]
  const timeline=placeable?[{kind:'turn_end',time:time+5},{kind:'turn_start',time:time+100},{kind:'text',role:'user',text:'later',time:time+101},{kind:'turn_end',time:time+102}]:[{kind:'text',role:'user',text:'no boundary',time:time+100}]
  h.client.call=async(path,update)=>path.endsWith('/transcript')?{available:true,timeline,messages:[]}:{revision:1,value:update?.value??{version:1}}
  let appended=null;factory.appendHistory=async(id,build)=>{appended=build(stored);return appended?.length??0}
  const result=await importSavedSession(h.ctx,h.client,h.tab,{fresh:true})
  if (placeable) {
   assert.equal(result.sessionId,'stored-copy');assert.equal(result.reloaded,true);assert.deepEqual(unarchived,['stored-copy'])
   assert.deepEqual(appended.filter(e=>e.type==='user/message').map(e=>e.data.content[0].text),['later'])
   assert.equal(appended.find(e=>e.type==='turn/start').data.turn,2)
  } else {
   assert.notEqual(result.sessionId,'stored-copy');assert.deepEqual(unarchived,[]);assert.ok(h.calls.some(row=>row[0]==='seed'))
  }
 }
})

test('owner-selected CLI-only sessions are bound to the listed profile, ID and working directory', async () => {
  const h = importFixture()
  const runtime = h.ctx.get('kodeAgents'), profiles = runtime.profiles
  const profile = { id: 'kode-codex', name: 'Codex', type: 'codex', executable: 'codex' }
  profiles.list = () => [profile]
  runtime.hasRuntime = () => true
  const nativeId = 'cli-only-thread'
  const binding = []
  profiles.bindNative = async (...args) => binding.push(args)
  runtime.adapter = {
    listSessions: async (selected, cursor) => {
      assert.equal(selected, profile)
      return { supported: true, nextCursor: cursor ? null : 'next', sessions: [
        { sessionId: nativeId, cwd: '/srv/another-project', title: 'Native title' },
        { sessionId: 'invalid-path', cwd: 'relative/path' },
      ] }
    },
  }
  const directory = new NativeSessionDirectory(h.ctx, h.client)
  await assert.rejects(directory.list('different-profile', null), /Agent 配置/)
  const page = await directory.list(profile.id, null)
  assert.deepEqual(page.sessions.map(row => row.title), ['Native title'])
  await assert.rejects(directory.open({ selection: 'forged', cwd: '/srv/third-project', nativeId }), /已过期/)
  assert.equal(h.calls.length, 0)
  const result = await directory.open({ selection: page.sessions[0].selection, cwd: '/srv/third-project' })
  assert.equal(result.imported, true)
  assert.deepEqual(binding, [[result.sessionId, profile.id, nativeId]])
  assert.deepEqual(h.calls.find(row => row[0] === 'register'), ['register', '/srv/another-project'])
  profile.executable = 'new-codex'
  await assert.rejects(directory.open({ selection: page.sessions[0].selection }), /配置已更新/)
})

test('resume widens a truncated transcript and reopens one stored session without replaying earlier turns', async () => {
  const h = importFixture({ registered: true, cached: true })
  const runtime = h.ctx.get('kodeAgents'), controller = h.ctx.get('sessionController'), factory = h.ctx.get('kodeNativeFactory')
  runtime.profiles.bindings = { [h.id]: { threadId: h.tab.session_id, profile: { id: 'kode-codex' } } }
  runtime.profiles.binding = id => runtime.profiles.bindings[id]
  const selection = { provider: 'kode-agent-kode-codex', model: 'fixture' }
  const first = [{ kind: 'turn_start', time: 10 }, { kind: 'text', role: 'user', text: 'before', time: 11 }, { kind: 'turn_end', time: 15 }]
  const next = [{ kind: 'turn_start', time: 20 }, { kind: 'text', role: 'user', text: 'after', time: 21 }, { kind: 'turn_end', time: 25 }]
  const stored = [...buildHistorySeed({ timeline: first }, selection), { type: 'session/end-seed', time: 40 }]
  const call = h.client.call, windows = []
  h.client.call = async (path, args) => {
    if (!path.endsWith('/transcript')) return call(path, args)
    windows.push(args.tail_bytes)
    return { available: true, timeline: args.tail_bytes ? [...first, ...next] : next, history_window: { truncated: true } }
  }
  factory.appendHistory = async (id, build) => {
    assert.equal(id, h.id)
    const added = build(stored) ?? []
    stored.push(...added)
    return added.length
  }
  controller.rename = async input => h.calls.push(['rename', input])
  const [opened, repeated] = await Promise.all([
    importSavedSession(h.ctx, h.client, { ...h.tab, title: 'From CLI' }, { discovered: true }),
    importSavedSession(h.ctx, h.client, h.tab, { localSessionId: h.id, refreshOnly: true }),
  ])
  assert.equal(opened.sessionId, h.id)
  assert.equal(opened.reloaded, true)
  assert.equal(repeated.historyPending, false)
  assert.deepEqual(windows, [undefined, 1024 * 1024, undefined])
  assert.deepEqual(stored.filter(row => row.type === 'user/message').map(row => row.data.content[0].text), ['before', 'after'])
  assert.deepEqual(h.calls.find(row => row[0] === 'rename'), ['rename', { sessionId: h.id, title: 'From CLI' }])
  assert.ok(!h.calls.some(row => ['session', 'seed'].includes(row[0])))
})
test('a takeover reloads the copy the conversation last ran in instead of importing another', async () => {
 const h=importFixture({registered:true}),profiles=h.ctx.get('kodeAgents').profiles,registry=h.ctx.get('workspaceRegistry'),controller=h.ctx.get('sessionController'),factory=h.ctx.get('kodeNativeFactory')
 // Sorted keys: the oldest copy comes first and cannot be brought up to date.
 profiles.bindings={'copy-a-old':{threadId:h.tab.session_id,profile:{id:'kode-codex'}},'copy-b-new':{threadId:h.tab.session_id,profile:{id:'kode-codex'}}};profiles.binding=id=>profiles.bindings[id]
 registry.archivedSessionIds=['copy-a-old','copy-b-new'];const unarchived=[];registry.unarchiveSession=async id=>unarchived.push(id);registry.archiveSession=async()=>{}
 controller.list=async()=>({items:[{sessionId:'copy-a-old',updatedAt:100},{sessionId:'copy-b-new',updatedAt:200}]})
 const time=1767225600000,selection={provider:'kode-agent-kode-codex',model:'m'}
 const stored={'copy-a-old':[{type:'request/header',seq:0,time:time-1e6,data:{header:{config:selection}}}],'copy-b-new':[{type:'turn/start',seq:0,time,data:{turn:1}},{type:'request/header',seq:1,time,data:{header:{config:selection}}},{type:'turn/end',seq:2,time:time+10,data:{turn:1}}]}
 const timeline=[{kind:'turn_end',time:time+5},{kind:'turn_start',time:time+100},{kind:'text',role:'user',text:'later',time:time+101}]
 h.client.call=async(path,update)=>path.endsWith('/transcript')?{available:true,timeline,messages:[]}:{revision:1,value:update?.value??{version:1}}
 factory.appendHistory=async(id,build)=>build(stored[id])?.length??0
 const result=await importSavedSession(h.ctx,h.client,h.tab,{fresh:true})
 assert.equal(result.sessionId,'copy-b-new');assert.equal(result.reloaded,true);assert.deepEqual(unarchived,['copy-b-new'])
 assert.ok(!h.calls.some(row=>row[0]==='seed'),'no fresh copy is imported')
})
test('reopening a closed (archived) conversation unarchives its stored copy', async () => {
 const h=importFixture({registered:true,persisted:true}),profiles=h.ctx.get('kodeAgents').profiles,registry=h.ctx.get('workspaceRegistry')
 profiles.bindings={[h.id]:{threadId:h.tab.session_id,profile:{id:'kode-codex'}}};profiles.binding=id=>profiles.bindings[id]
 registry.archivedSessionIds=[h.id];const unarchived=[];registry.unarchiveSession=async id=>unarchived.push(id)
 const result=await importSavedSession(h.ctx,h.client,h.tab)
 assert.equal(result.sessionId,h.id);assert.deepEqual(unarchived,[h.id])
 assert.ok(!h.calls.some(row=>row[0]==='seed'),'the stored copy is reused, not imported again')
})

test('concurrent imports sharing one unregistered workspace create it once and serialize session-index writes', async () => {
  const cwd = '/srv/shared-project'
  let workspace
  let workspaceCreates = 0
  const attached = []
  const persistedIds = new Set()
  const registry = {
    list: () => workspace ? [{ ...workspace, path: cwd }] : [],
    resolveByPath: async () => workspace,
    create: async path => {
      workspaceCreates++
      await new Promise(resolve => setTimeout(resolve, 20))
      workspace = { id: 'ws-shared', path, attachSession: async id => { attached.push(id) } }
      return workspace
    },
  }
  let revision = 0
  let indexDoc = { version: 1, imports: {} }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: [] }
      if (path.endsWith('/transcript')) {
        await new Promise(resolve => setTimeout(resolve, 10))
        return { available: true, messages: [] }
      }
      if (path.endsWith('/documents/session-index')) {
        if (body) {
          if (body.expected_revision !== revision) throw new Error('configuration changed')
          indexDoc = structuredClone(body.value)
          revision++
        }
        return { revision, value: structuredClone(indexDoc) }
      }
      return { revision: 0, value: { version: 1 } }
    },
  }
  const agent = { selectModel() {}, session: {}, ctx: { sessions: { flush: async () => {} } } }
  const services = {
    workspaceRegistry: registry,
    kodeAgents: { profiles: { list: () => [{ id: 'kode-codex', name: 'codex' }], bindNative: async () => {} }, recordBinding() {} },
    kodeNativeFactory: { importHistory: async () => {} },
    sessionController: {
      list: async () => ({ items: [...persistedIds].map(sessionId => ({ sessionId })) }),
      create: async req => { persistedIds.add(req.sessionId); return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }
  const ctx = { get: key => services[key] }
  const tabs = Array.from({ length: 6 }, (_, i) => ({
    backend_key: 'codex',
    session_id: `thread-${i}`,
    cwd,
    title: `Session ${i}`,
  }))
  const results = await Promise.all(tabs.map(tab => importSavedSession(ctx, client, tab, { fresh: true })))
  assert.equal(workspaceCreates, 1, 'concurrent imports must register the shared workspace only once')
  assert.equal(attached.length, 6)
  assert.equal(Object.keys(indexDoc.imports).length, 6)
  for (const result of results) assert.ok(indexDoc.imports[result.sessionId], `missing import marker for ${result.sessionId}`)
})

test('backendProfile recognizes cursor and antigravity desktop backends', () => {
  const profile = backendProfile('cursor', { command: 'cursor-agent', args: [], enabled: true })
  assert.deepEqual(profile, { id: 'kode-cursor', name: 'cursor', type: 'cursor', executable: 'cursor-agent', args: [] })
  const custom = backendProfile('my-cursor', { command: 'agent', protocol: 'cursor', enabled: true })
  assert.equal(custom?.type, 'cursor')
  const agy = backendProfile('antigravity', { command: 'agy', args: [], enabled: true })
  assert.deepEqual(agy, { id: 'kode-antigravity', name: 'antigravity', type: 'antigravity', executable: 'agy', args: [] })
  const customAgy = backendProfile('my-agy', { command: 'agy', protocol: 'antigravity', enabled: true })
  assert.equal(customAgy?.type, 'antigravity')
})

test('re-imports a fresh copy and retires an existing blank zombie copy of the same native thread', async () => {
  const cwd = '/tmp/cursor-blank-heal'
  const zombieId = 'session-kode-zombie-blank'
  const archived = []
  const bindings = { [zombieId]: { profile: { id: 'kode-cursor', name: 'cursor', type: 'cursor' }, threadId: 'cursor-thread-1' } }
  const items = [{ sessionId: zombieId, blank: true, running: false, updatedAt: 10 }]
  const workspace = { id: 'ws-1', path: cwd, attachSession: async () => {} }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: [] }
      if (path.endsWith('/transcript')) {
        return {
          available: true,
          timeline: [
            { kind: 'text', role: 'user', text: 'hello' },
            { kind: 'text', role: 'agent', text: 'hi there' },
          ],
          messages: [
            { kind: 'text', role: 'user', text: 'hello' },
            { kind: 'text', role: 'agent', text: 'hi there' },
          ],
          history_window: { count: 2, truncated: false },
        }
      }
      return { revision: 1, value: body?.value ?? { version: 1 } }
    },
  }
  const agent = { selectModel() {}, session: {}, ctx: { sessions: { flush: async () => {} } } }
  let importedSeed = null
  const services = {
    workspaceRegistry: {
      archivedSessionIds: archived,
      list: () => [workspace],
      resolveByPath: async () => workspace,
      archiveSession: async id => { archived.push(id) },
      unarchiveSession: async () => {},
    },
    kodeAgents: {
      profiles: {
        list: () => [{ id: 'kode-cursor', name: 'cursor', type: 'cursor' }],
        bindings,
        binding: id => bindings[id],
        bindNative: async (id, profileId, threadId) => {
          bindings[id] = { profile: { id: profileId, name: 'cursor', type: 'cursor' }, threadId }
        },
      },
      recordBinding() {},
    },
    kodeNativeFactory: {
      importHistory: async (id, seed) => { importedSeed = { id, seed } },
      release: async () => {},
    },
    sessionController: {
      list: async () => ({ items }),
      create: async req => { items.push({ sessionId: req.sessionId, blank: false, running: false, updatedAt: 20 }); return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }
  const ctx = { get: key => services[key] }
  const result = await importSavedSession(ctx, client, {
    backend_key: 'cursor',
    session_id: 'cursor-thread-1',
    cwd,
    title: 'Cursor Chat',
  })
  assert.equal(result.imported, true)
  assert.notEqual(result.sessionId, zombieId)
  assert.ok(importedSeed && importedSeed.seed.length > 0, 'fresh copy should receive real history seed')
  assert.ok(archived.includes(zombieId), 'blank zombie copy should be archived')
})

test('reopening a blank copy of an empty native thread keeps its identity', async () => {
  const cwd = '/tmp/cursor-empty', id = 'session-kode-empty'
  const bindings = { [id]: { profile: { id: 'kode-cursor', name: 'cursor', type: 'cursor' }, threadId: 'empty-thread' } }
  const workspace = { id: 'ws-1', path: cwd, attachSession: async () => {} }
  const services = {
    workspaceRegistry: { archivedSessionIds: [], list: () => [workspace], archiveSession: async () => assert.fail('nothing to retire') },
    kodeAgents: { profiles: { list: () => [bindings[id].profile], bindings, binding: key => bindings[key] } },
    kodeNativeFactory: { importHistory: async () => assert.fail('empty history must not create another copy') },
    sessionController: { list: async () => ({ items: [{ sessionId: id, blank: true, running: false, updatedAt: 1 }] }) },
  }
  const client = { call: async path => path.endsWith('/runtime/sessions?live_only=1') ? { sessions: [] }
    : path.endsWith('/transcript') ? { available: true, timeline: [], history_window: { count: 0, truncated: false } }
      : { revision: 1, value: { version: 1 } } }
  const tab = { backend_key: 'cursor', session_id: 'empty-thread', cwd, title: 'Empty' }
  for (let i = 0; i < 2; i++) {
    const result = await importSavedSession({ get: key => services[key] }, client, tab)
    assert.equal(result.sessionId, id); assert.equal(result.imported, false)
  }
})

test('opening the active local DSH owner uses its native composer without importing history', async () => {
  const h = importFixture()
  const owner = 'local-owner'
  const live = { runtime: 'dsh', backend_key: h.tab.backend_key, native_thread_id: h.tab.session_id,
    runtime_session_id: owner, status: 'busy', owner_alive: true }
  const ctx = { get: name => name === 'agents' ? new Map([[owner, {}]]) : h.ctx.get(name) }
  ctx.get('kodeAgents').profiles.binding = id => id === owner ? { threadId: h.tab.session_id } : undefined
  h.client.call = async path => { assert.ok(path.endsWith('/runtime/sessions?live_only=1')); return { sessions: [live] } }
  assert.deepEqual(await importSavedSession(ctx, h.client, h.tab), { sessionId: owner, imported: false })
  assert.deepEqual(await importSavedSession(h.ctx, h.client, h.tab), { sharedSession: live, imported: false })
  live.status = 'idle'
  assert.deepEqual(await importSavedSession(ctx, h.client, h.tab, { refreshOnly: true, localSessionId: owner }), { sessionId: owner, imported: false })
  assert.deepEqual(await importSavedSession(ctx, h.client, h.tab, { refreshOnly: true, localSessionId: 'another-copy' }), { sharedSession: live, imported: false })
  assert.deepEqual(h.calls, [])
})

test('directory admission retrieves the exact Host summary without activating an Agent', async () => {
  const summary = { sessionId: 'handoff', agentAvailable: true, running: false, updatedAt: 123 }
  const directory = new NativeSessionDirectory({ get(name) {
    if (name === 'sessionController') return { list: async () => ({ items: [summary] }) }
  } })
  assert.deepEqual(await directory.open({ sessionId: 'handoff', lookupOnly: true }), { sessionId: 'handoff', summary })
  await assert.rejects(directory.open({ sessionId: 'other', lookupOnly: true }), /找不到此会话/)
})

test('exact directory lookup reads one live or cold native row and respects archive and access state', async () => {
  const signal = new AbortController().signal
  const calls = [], sessions = new Map([['live', { id: 'live' }]])
  const services = {
    sessions, remoteAccess: { allows: ({ kind, id }) => kind === 'session' && id !== 'hidden' },
    workspaceRegistry: { archivedSessionIds: ['cold'] },
    sessionController: {
      list: () => assert.fail('exact lookup must not enumerate sessions'),
      listState: {
        summaryFor: session => ({ sessionId: session.id, agentAvailable: true }),
        summarizeCold: record => ({ sessionId: record.header.id, agentAvailable: false }),
      },
    },
    sessionPersistence: { async stat(id, options) {
      assert.equal(options.signal, signal)
      calls.push(id)
      if (id === 'absent') return
      if (id === 'activated') sessions.set(id, { id })
      return { header: { id, ...(id === 'no-cwd' ? {} : { cwd: '/workspace' }) } }
    } },
  }
  const directory = new NativeSessionDirectory({ get: name => services[name] })
  const lookup = id => directory.open({ sessionId: id, lookupOnly: true }, signal)
  assert.equal((await lookup('live')).summary.agentAvailable, true)
  const cold = await lookup('cold')
  assert.deepEqual(cold, { sessionId: 'cold', summary: { sessionId: 'cold', agentAvailable: false }, archived: true })
  assert.equal((await lookup('activated')).summary.agentAvailable, true)
  for (const id of ['hidden', 'absent', 'no-cwd']) await assert.rejects(lookup(id), /找不到此会话/)
  assert.deepEqual(calls, ['cold', 'activated', 'absent', 'no-cwd'])
})

test('opening a bound sidebar session refreshes its explicit copy without catalog scans or alias ranking', async () => {
  const profile = { id: 'code', type: 'codex', name: 'Codex' }
  const binding = { threadId: 'thread', profile }
  const services = {
    sessions: new Map([['clicked', { id: 'clicked' }]]), remoteAccess: { allows: () => true },
    workspaceRegistry: { archivedSessionIds: [] },
    kodeAgents: { profiles: { bindings: { clicked: binding, newer: binding }, binding: id => id === 'clicked' ? binding : undefined, list: () => [profile] } },
    sessionController: {
      list: () => assert.fail('must not enumerate unrelated sessions or rank alternate copies for this refresh'),
      listState: {
        summaryFor: session => ({ sessionId: session.id, cwd: '/tmp/project', running: false }),
        summarizeCold() {},
      },
    },
  }
  let live = []
  const directory = new NativeSessionDirectory({ get: name => services[name] }, { call: async path => {
    if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: live }
    if (path.endsWith('/documents/agents')) return { value: { desktop_ids: { code: 'code' } } }
    assert.ok(path.endsWith('/session-index'), 'sidebar opens must not enumerate the workbench catalog')
    return { revision: 1, value: {} }
  } })
  assert.deepEqual(await directory.open({ sessionId: 'clicked' }), { sessionId: 'clicked', historyPending: true })
  live = [{ runtime: 'dsh', backend_key: 'code', native_thread_id: 'thread', owner_alive: true, runtime_session_id: 'other-host', status: 'busy' }]
  assert.deepEqual(await directory.open({ sessionId: 'clicked' }), { sharedSession: live[0], imported: false })
})

test('an aborted exact summary lookup does not publish the cold row', async () => {
  const abort = new AbortController()
  const services = {
    sessions: new Map(), remoteAccess: { allows: () => true },
    sessionController: { listState: { summaryFor() {}, summarizeCold: () => assert.fail('aborted read') } },
    sessionPersistence: { async stat(id, { signal }) {
      assert.equal(signal, abort.signal)
      abort.abort(new Error('left Host'))
      return { header: { id, cwd: '/workspace' } }
    } },
  }
  const directory = new NativeSessionDirectory({ get: name => services[name] })
  await assert.rejects(directory.open({ sessionId: 'cold', lookupOnly: true }, abort.signal), /left Host/)
})

test('fresh import retiring a bot main session updates the bot main_session pointer to the new copy', async () => {
  const cwd = '/tmp/bot-home', oldId = 'session-bot-old'
  const archived = []
  const botUpdates = []
  const bindings = {
    [oldId]: { profile: { id: 'kode-cursor', name: 'cursor', type: 'cursor', defaultModel: 'auto' }, threadId: 'cursor-bot-thread' },
  }
  const workspace = { id: 'ws-bot', path: cwd, attachSession: async () => {} }
  const agent = { selectModel() {}, session: { header: { cwd }, snapshotEvents: () => [], requestHeader: () => ({ config: { model: 'auto' } }) }, ctx: { sessions: { flush: async () => {} } } }
  const persisted = new Set([oldId])
  const services = {
    workspaceRegistry: {
      get archivedSessionIds() { return archived },
      list: () => [workspace],
      resolveByPath: async () => workspace,
      archiveSession: async id => { archived.push(id) },
    },
    kodeAgents: {
      profiles: {
        list: () => [bindings[oldId].profile],
        bindings,
        binding: id => bindings[id],
        bindNative: async (id, profileId, threadId) => { bindings[id] = { profile: bindings[oldId].profile, threadId } },
      },
      recordBinding() {},
    },
    kodeNativeFactory: {
      importHistory: async () => {},
      release: async () => {},
    },
    sessionController: {
      list: async () => ({ items: [...persisted].map(sessionId => ({ sessionId, cwd, blank: false, running: false, updatedAt: 1 })) }),
      create: async req => { persisted.add(req.sessionId); return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }
  let indexDoc = { version: 1 }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: [] }
      if (path.endsWith('/transcript')) return { available: true, timeline: [{ role: 'user', text: 'hi' }], history_window: { count: 1, truncated: false } }
      if (path.endsWith('/workbench/bots')) {
        if (body) { botUpdates.push(body); return {} }
        return { bots: [{ id: 'bot-yuzu', main_session: { runtime: 'dsh', session_id: oldId } }] }
      }
      if (path.endsWith('/documents/session-index')) {
        if (body) indexDoc = structuredClone(body.value)
        return { revision: 1, value: structuredClone(indexDoc) }
      }
      return {}
    },
  }
  const result = await importSavedSession(
    { get: key => services[key] },
    client,
    { backend_key: 'cursor', session_id: 'cursor-bot-thread', cwd, title: 'Yuzu PM' },
    { fresh: true },
  )
  assert.ok(archived.includes(oldId))
  assert.deepEqual(botUpdates, [{
    action: 'set_main_session',
    id: 'bot-yuzu',
    session: { runtime: 'dsh', session_id: result.sessionId },
  }])
})


test('cold metadata sync batches catalog and index work, retries conflicts and skips unchanged writes', async () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({
    sessionId: `local-${i}`, cwd: '/project', updatedAt: 1000 + i,
    projections: { values: { title: `Session ${i}` } },
  }))
  const profile = { id: 'builtin-codex', name: 'Codex', type: 'codex' }
  const profiles = { binding: id => ({ profile, threadId: `cli-${id}` }) }
  const controller = { list: async () => ({ items: rows }) }
  let state = { version: 1 }, revision = 0, conflict = true
  const counts = { catalogs: 0, reads: 0, writes: 0 }
  const client = { async call(path, body) {
    if (path.endsWith('/catalog')) { counts.catalogs++; return { agent_ids: { 'builtin-codex': 'codex' } } }
    if (path.endsWith('/workspaces')) return { value: {} }
    assert.ok(path.endsWith('/session-index'))
    if (!body) { counts.reads++; return { value: structuredClone(state), revision } }
    counts.writes++
    if (conflict) {
      conflict = false
      state.unrelatedSetting = 'keep'
      revision++
      throw new Error('configuration changed')
    }
    assert.equal(body.expected_revision, revision)
    revision++
    state = structuredClone(body.value)
    return { value: state, revision }
  } }
  await syncNativeTabs(controller, client, profiles)
  assert.deepEqual(counts, { catalogs: 2, reads: 2, writes: 2 })
  assert.equal(state.unrelatedSetting, 'keep')
  assert.deepEqual(state.native_sessions.map(row => row.dsh_session_id), rows.map(row => row.sessionId))
  await syncNativeTabs(controller, client, profiles)
  assert.deepEqual(counts, { catalogs: 3, reads: 3, writes: 2 }, 'an unchanged restart writes nothing')
})

test('saved sidebar tab reads its own binding without requesting agent mappings or a catalog', async () => {
  const h = importFixture({ cached: true })
  const profile = { id: 'team-profile', type: 'codex' }
  const tab = { backend_key: 'tcodex', agent_id: profile.id, session_id: 'thread', cwd: '/project', title: 'Saved' }
  const dir = new NativeSessionDirectory({ get: () => ({ profiles: { list: () => [profile] } }) }, {
    call: async path => {
      assert.ok(path.endsWith('/documents/session-index'))
      return { value: { native_sessions: [h.tab, tab] } }
    },
  })
  assert.deepEqual(await dir.savedTab(profile, tab.session_id, tab.cwd), tab)
})

test('only overlapping refreshes of the same local copy share its live owner and transcript checks', async () => {
  const h = importFixture({ cached: true })
  const runtime = h.ctx.get('kodeAgents')
  runtime.profiles.bindings = { [h.id]: { threadId: h.tab.session_id, profile: { id: 'kode-codex' } } }
  runtime.profiles.binding = id => runtime.profiles.bindings[id]
  h.ctx.get('kodeNativeFactory').appendHistory = () => assert.fail('unavailable transcript is never imported')
  let owners = 0, transcripts = 0
  const original = h.client.call
  h.client.call = async (path, args) => {
    if (path.endsWith('/runtime/sessions?live_only=1')) owners++
    if (path.endsWith('/transcript')) { transcripts++; return { available: false } }
    return original(path, args)
  }
  const check = () => importSavedSession(h.ctx, h.client, h.tab, { refreshOnly: true, localSessionId: h.id })
  const results = await Promise.all([check(), check(), check()])
  assert.ok(results.every(row => row.sessionId === h.id && row.historyPending))
  assert.deepEqual([owners, transcripts], [1, 1])
  await check()
  assert.deepEqual([owners, transcripts], [2, 2], 'subsequent opens must see current ownership and retry pending history')
})


test('batch reconciliation retains earlier sessions when a later CLI title update is unavailable', async () => {
  const h = fixture(), original = h.client.call
  const ids = ['keep-first', 'fails-next']
  const profiles = { binding: id => ({
    threadId: id,
    profile: id === ids[0] ? { id: 'codex', name: 'codex', type: 'codex' } : { id: 'claude', name: 'claude', type: 'claude' },
  }) }
  h.client.call = async (path, body) => {
    if (path.endsWith('/catalog')) return { agent_ids: { codex: 'codex', claude: 'claude' } }
    if (path.endsWith('/native-title')) throw new Error('native CLI unavailable')
    return original(path, body)
  }
  const controller = { list: async () => ({ items: ids.map(id => ({
    sessionId: id, cwd: '/project', projections: { values: { title: id } },
  })) }) }
  await assert.rejects(syncNativeTabs(controller, h.client, profiles), /native CLI unavailable/)
  assert.deepEqual(h.state().native_sessions.map(tab => tab.dsh_session_id), [ids[0]])
})

test('a Codex rename updates the native thread, open tab and desktop history override together', async () => {
  const h = fixture()
  const agent = { id: 'dsh-id', session: { header: { cwd: '/srv/project' }, requestHeader: () => ({}) } }
  const document = await h.client.call('/api/v1/messaging/workbench/documents/session-index')
  document.value.gui.tabs = [{ backend_key: 'tcodex', session_id: 'native-thread', title: 'Old name' }]
  await h.client.call('/api/v1/messaging/workbench/documents/session-index', { expected_revision: document.revision, value: document.value })
  const renamed = [], options = { syncNativeTitle: true, renameNative: async title => { renamed.push(title); return true } }
  await saveNativeTab(h.client, h.profiles, agent, '新名字', options)
  await saveNativeTab(h.client, h.profiles, agent, '新名字', options)
  assert.deepEqual(renamed, ['新名字'])
  assert.equal(h.state().native_sessions[0].native_title, '新名字')
  assert.equal(h.state().gui.tabs[0].title, '新名字')
  assert.equal(h.state().gui.session_titles['native-thread'], '新名字')
})

test('saved non-JSONL ACP sessions fall back to readSessionHistory instead of failing with unsupported transcript format', async () => {
  const h = importFixture({ registered: true })
  const originalCall = h.client.call
  let replayed = 0
  h.client.call = async (path, body) => {
    if (path.endsWith('/transcript')) throw new Error('kode backend (400): unsupported transcript format')
    return originalCall(path, body)
  }
  h.ctx.get('kodeAgents').adapter = {
    readSessionHistory: async () => {
      replayed++
      return { available: true, messages: [{ role: 'user', text: 'hello' }, { role: 'agent', text: 'world' }] }
    },
  }
  const result = await importSavedSession(h.ctx, h.client, h.tab)
  assert.equal(result.sessionId, h.id)
  assert.equal(result.imported, true)
  assert.equal(result.historyPending, false)
  assert.equal(replayed, 1)
})

test('saved non-JSONL ACP sessions without history replay still open cleanly with historyPending', async () => {
  const h = importFixture({ registered: true })
  const originalCall = h.client.call
  h.client.call = async (path, body) => {
    if (path.endsWith('/transcript')) throw new Error('kode backend (400): unsupported transcript format')
    return originalCall(path, body)
  }
  h.ctx.get('kodeAgents').adapter = {
    readSessionHistory: async () => ({ available: false, messages: [] }),
  }
  const result = await importSavedSession(h.ctx, h.client, h.tab)
  assert.equal(result.sessionId, h.id)
  assert.equal(result.imported, true)
  assert.equal(result.historyPending, true)
})

test('a saved tab with no transcript fails on the first read instead of blocking the boot restore', async () => {
  const calls = []
  const tab = { backend_key: 'tclaude', session_id: 'missing-thread', cwd: '/srv/missing', title: 'Empty' }
  const client = { call: async (path, body) => {
    calls.push([path, body])
    if (path.endsWith('/transcript')) return { available: false, messages: [], timeline: [] }
    throw new Error(`unexpected backend call ${path}`)
  } }
  await assert.rejects(importSavedSession({ get: () => ({}) }, client, tab, { fresh: true }), /Native CLI transcript is unavailable on this Host/)
  assert.deepEqual(calls, [['/api/v1/messaging/workbench/transcript', { backend_key: 'tclaude', session_id: 'missing-thread', cwd: '/srv/missing', limit: 1 }]])
})

test('an available transcript keeps the normal fresh-import path', async () => {
  const h = importFixture({ available: true })
  await importSavedSession(h.ctx, h.client, h.tab, { fresh: true }).catch(() => {})
  // The probe asked without a tail window, then the import walked the published directory.
  const paths = []
  const original = h.client.call
  h.client.call = async (path, body) => { paths.push([path, body]); return original(path, body) }
  await importSavedSession(h.ctx, h.client, h.tab, { fresh: true }).catch(() => {})
  assert.ok(paths.some(([path]) => path === '/api/v1/messaging/runtime/sessions?live_only=1'), 'a real transcript is imported')
  assert.ok(paths.some(([path, body]) => path.endsWith('/transcript') && body?.limit === 1 && !('tail_bytes' in body)), 'the probe uses no tail window')
})

test('an unopened terminal returns to its exact archived DSH copy without requiring history alignment', async () => {
  const h = importFixture({ registered: true, persisted: true, available: false })
  const profiles = h.ctx.get('kodeAgents').profiles
  const registry = h.ctx.get('workspaceRegistry')
  profiles.bindings = { [h.id]: { threadId: h.tab.session_id, profile: { id: 'kode-codex' } } }
  profiles.binding = id => profiles.bindings[id]
  registry.archivedSessionIds = [h.id]
  const unarchived = []
  registry.unarchiveSession = async id => unarchived.push(id)
  const result = await importSavedSession(h.ctx, h.client, { ...h.tab, dsh_session_id: h.id }, { fresh: true, cold: true })
  assert.equal(result.sessionId, h.id)
  assert.deepEqual(unarchived, [h.id])
  assert.ok(!h.calls.some(row => row[0] === 'seed'))
})

test('a legacy built-in Antigravity profile imports through the canonical desktop backend', async () => {
  const h = importFixture({ registered: true })
  h.tab.backend_key = 'antigravity'
  h.ctx.get('kodeAgents').profiles.list = () => [{
    id: 'builtin-antigravity', origin: 'builtin', name: 'Antigravity', type: 'antigravity',
  }]
  const result = await importSavedSession(h.ctx, h.client, h.tab)
  assert.ok(result.sessionId)
  assert.equal(result.imported, true)
})

test('two ordinary conversations keep their own DSH copies over repeated active and cold handoffs', async () => {
  const h = importFixture({ registered: true })
  const profiles = h.ctx.get('kodeAgents').profiles
  const registry = h.ctx.get('workspaceRegistry')
  const controller = h.ctx.get('sessionController')
  const factory = h.ctx.get('kodeNativeFactory')
  const tabs = [
    { ...h.tab, session_id: 'native-a', dsh_session_id: 'ordinary-a' },
    { ...h.tab, session_id: 'native-b', dsh_session_id: 'ordinary-b' },
  ]
  profiles.bindings = Object.fromEntries(tabs.map(tab => [
    tab.dsh_session_id, { threadId: tab.session_id, profile: { id: 'kode-codex' } },
  ]))
  profiles.binding = id => profiles.bindings[id]
  controller.list = async () => ({ items: tabs.map(tab => ({ sessionId: tab.dsh_session_id })) })
  const time = 1767225600000
  h.client.call = async path => path.endsWith('/transcript')
    ? { available: true, timeline: [{ kind: 'turn_end', time: time + 5 }] }
    : { sessions: [] }
  const aligned = []
  factory.appendHistory = async (id, build) => {
    aligned.push(id)
    const events = [
      { type: 'turn/start', time, data: { turn: 1 } },
      { type: 'request/header', time, data: { header: { config: { model: 'test' } } } },
      { type: 'turn/end', time: time + 10, data: { turn: 1 } },
    ]
    return build(events)?.length ?? 0
  }
  const reopened = []
  registry.unarchiveSession = async id => {
    assert.ok(registry.archivedSessionIds.includes(id))
    registry.archivedSessionIds = registry.archivedSessionIds.filter(value => value !== id)
    reopened.push(id)
  }
  registry.archiveSession = async id => assert.fail(`Unexpected retirement of ${id}`)
  for (const cold of [false, true, false]) {
    registry.archivedSessionIds = tabs.map(tab => tab.dsh_session_id)
    const results = await Promise.all(tabs.map(tab => importSavedSession(h.ctx, h.client, tab, { fresh: true, cold })))
    assert.deepEqual(results.map(result => result.sessionId), tabs.map(tab => tab.dsh_session_id))
    assert.deepEqual(registry.archivedSessionIds, [])
  }
  assert.deepEqual(aligned.sort(), ['ordinary-a', 'ordinary-a', 'ordinary-b', 'ordinary-b'])
  assert.deepEqual(reopened.sort(), ['ordinary-a', 'ordinary-a', 'ordinary-a', 'ordinary-b', 'ordinary-b', 'ordinary-b'])
  assert.ok(!h.calls.some(([action]) => action === 'seed' || action === 'session'))
})

test('fresh import of archived antigravity partner main session falls back and rebinds from gui to dsh', async () => {
  const cwd = '/tmp/bot-fish', threadId = 'b72c6704-054d-42fb-b8e1-7f1c72bf753d', oldId = 'session-4cb62778'
  const profile = { id: 'builtin-antigravity', name: 'Antigravity', type: 'antigravity', defaultModel: 'auto' }
  const otherProfile = { id: 'builtin-codex', name: 'Codex', type: 'codex', defaultModel: 'auto' }
  const workspace = { id: 'ws-fish', path: cwd, attachSession: async () => {} }
  const archived = [oldId]
  const bindings = {
    [oldId]: { profile, threadId },
    'other-profile-copy': { profile: otherProfile, threadId },
  }
  const botUpdates = []
  const persisted = new Set([oldId])
  const agent = { selectModel() {}, session: { header: { cwd }, snapshotEvents: () => [], requestHeader: () => ({ config: { model: 'auto' } }) }, ctx: { sessions: { flush: async () => {} } } }
  const services = {
    workspaceRegistry: {
      get archivedSessionIds() { return archived },
      list: () => [workspace],
      resolveByPath: async () => workspace,
      archiveSession: async id => { if (!archived.includes(id)) archived.push(id) },
    },
    kodeAgents: {
      profiles: {
        list: () => [profile, otherProfile],
        bindings,
        binding: id => bindings[id],
        bindNative: async (id, _pid, tid) => { bindings[id] = { profile, threadId: tid } },
      },
      adapter: {
        readSessionHistory: async () => ({ available: true, timeline: [{ role: 'user', text: 'hi fish' }], history_window: { count: 1, truncated: false } }),
      },
      recordBinding() {},
    },
    kodeNativeFactory: { importHistory: async () => {}, appendHistory: async () => 0, release: async () => {} },
    sessionController: {
      list: async () => ({ items: [...persisted].map(sessionId => ({ sessionId, cwd, blank: false, running: false, updatedAt: 1 })) }),
      create: async req => { persisted.add(req.sessionId); return { sessionId: req.sessionId } },
      resolveAgent: async () => ({ agent }),
      rename: async () => {},
    },
  }
  let indexDoc = { version: 1 }
  const client = {
    call: async (path, body) => {
      if (path.endsWith('/runtime/sessions?live_only=1')) return { sessions: [] }
      if (path.endsWith('/transcript')) throw new Error('kode backend (400): unsupported transcript format')
      if (path.endsWith('/documents/session-index')) {
        if (body) indexDoc = structuredClone(body.value)
        return { revision: 1, value: structuredClone(indexDoc) }
      }
      if (path.endsWith('/workbench/bots')) {
        if (body) { botUpdates.push(body); return {} }
        return {
          bots: [
            { id: 'bot-fish', main_session: { runtime: 'gui', session_id: 'gui:56475:2' } },
            { id: 'bot-archived-dsh', main_session: { runtime: 'dsh', session_id: oldId } },
            { id: 'bot-other-profile', main_session: { runtime: 'dsh', session_id: 'other-profile-copy' } },
          ],
          main_aliases: { 'bot-fish': ['gui:56475:2', threadId] },
        }
      }
      return {}
    },
  }
  const result = await importSavedSession(
    { get: key => services[key] },
    client,
    { backend_key: 'antigravity', session_id: threadId, cwd, title: '钓鱼全能' },
    { fresh: true },
  )
  assert.equal(result.imported, true)
  assert.ok(!archived.includes('other-profile-copy'), 'must not archive another profile copy')
  assert.deepEqual(botUpdates, [
    { action: 'set_main_session', id: 'bot-fish', session: { runtime: 'dsh', session_id: result.sessionId } },
    { action: 'set_main_session', id: 'bot-archived-dsh', session: { runtime: 'dsh', session_id: result.sessionId } },
  ])
})
