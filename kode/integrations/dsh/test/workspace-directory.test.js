import test from 'node:test'
import assert from 'node:assert/strict'
import { hostDirectory, hostOperation, registerHostDirectory } from '../src/workspace-directory.js'
import { ProjectHosts } from '../src/project-hosts.js'
const row = (sessionId, provider, extra = {}) => ({ sessionId, cwd: '/work/project', blank: false, updatedAt: 10, running: false, projections: { values: { title: sessionId+' title', modelSelection: { lastUsed: { provider } } } }, ...extra })
function context(withDsh = true) {
  const items = [row('native','deepseek'), row('codex','kode-agent-builtin-codex'), row('archived','kode-agent-builtin-codex'), row('blank','deepseek',{blank:true})]
  const registry = { archivedSessionIds: ['archived'], list: () => [{ id:'workspace',title:'Project',path:'/work/project',sessionIds:items.map(s=>s.sessionId) }] }
  return { get: function(key) { if(key === 'sessionController') return this.sessionController; return key === 'workspaceRegistry' ? registry : key === 'kodeAgents' ? { hasRuntime: type => type !== 'dsh' || withDsh } : undefined }, sessionController: { list: async () => ({ items }), resolveAgent: () => { throw new Error('must not activate') } } }
}
test('directory hides dsh history and blanks, preserves archive metadata, without resuming or deleting sessions',async()=>{
  const ctx=context(false), before=await ctx.sessionController.list({})
  const value=await hostDirectory(ctx)
  assert.deepEqual(value.sessions.map(s=>s.id),['codex','archived'])
  assert.deepEqual(value.hiddenSessionIds,['native','blank'])
  assert.deepEqual(await ctx.sessionController.list({}),before)
  assert.deepEqual((await hostDirectory(context(true))).sessions.map(s=>s.id),['native','codex','archived'])
})

test('cold directory resolves projected, observed, indexed and registered local titles in order', async () => {
  const ctx = context()
  const items = ['projected', 'observed', 'indexed', 'pinned', 'registered', 'remote'].map(sessionId =>
    row(sessionId, 'deepseek', { projections: { values: { title: sessionId === 'projected' ? 'Projection' : '未命名会话' } } }))
  ctx.sessionController.list = async () => ({ items })
  const reads = []
  ctx.sessionController.inspect = async id => {
    reads.push(id)
    return { inheritedEventCount: 0, events: id === 'observed' ? [{ type: 'session/title', data: { title: 'From log' } }] : [{ type: 'user/message' }] }
  }
  const tab = (dsh_session_id, title) => ({ session_id: `native-${dsh_session_id}`, dsh_session_id, title, cwd: '/work/project', backend_key: 'dsh' })
  const index = {
    native_sessions: [tab('observed', 'Older'), tab('indexed', 'Index'), tab('registered', '未命名会话'),
      { ...tab('remote', 'Other host'), endpoint_id: { kind: 'ssh', id: 'other' } }],
    gui: { session_titles: { pinned: 'Pinned' } },
  }
  let requests = 0
  const backendClient = { call: async (path, body, signal) => {
    if (path.endsWith('/node')) return { node_id: 'local' }
    if (path === '/api/v1/messaging/sessions?include_archived=true') {
      requests++
      assert.equal(body, undefined)
      assert.ok(signal instanceof AbortSignal)
      const entry = (node_id, session_id, title) => ({ address: { node_id, session_id }, title })
      return { sessions: [entry('local', 'indexed', 'Older'), entry('local', 'registered', 'Registered'),
        entry('other', 'registered', 'Wrong node'), entry('other', 'remote', 'Wrong node')] }
    }
    return { revision: 1, value: path.endsWith('/session-index') ? index : {} }
  } }
  const first = await hostDirectory(ctx, { backendClient })
  assert.deepEqual(first.sessions.map(row => row.title), ['Projection', 'From log', 'Index', 'Pinned', 'Registered', '未命名会话'])
  assert.equal(requests, 1)
  assert.deepEqual(reads, items.slice(1).map(row => row.sessionId))
  items.splice(4)
  const cached = await hostDirectory(ctx, { backendClient, deferCold: true })
  assert.equal(cached.sessions[1].title, 'From log')
  assert.equal(reads.length, 5)
  assert.equal(requests, 1, 'no registration lookup when all titles are known')
})

test('recorded Agent identity and pending model selection keep a native session visible', async () => {
  const ctx = context(false)
  const original = await ctx.sessionController.list({})
  const nativeProfile = row('recorded', 'deepseek')
  nativeProfile.projections.values.kodeAgent = { profileId: 'tclaude', name: 'TClaude', type: 'claude' }
  const pending = row('pending', 'deepseek')
  pending.projections.values.modelSelection = { pending: { provider: 'kode-agent-builtin-codex' } }
  ctx.sessionController.list = async () => ({ items: [...original.items, nativeProfile, pending] })
  const result = await hostDirectory(ctx)
  assert.deepEqual(result.sessions.map(session => session.id), ['codex', 'archived', 'recorded', 'pending'])
  assert.equal(result.sessions.find(session => session.id === 'recorded').agent.id, 'tclaude')
})

test('blank ungrouped runtime placeholders cannot return as saved native conversations',async()=>{
  const ctx=context(),index={native_sessions:[{backend_key:'dsh',session_id:'blank',cwd:'/work/project',transport_kind:'runtime',title:'Old empty placeholder'}]}
  const backendClient={call:async path=>path.endsWith('/node')?{node_id:'fixture-node'}:{revision:1,value:path.endsWith('/session-index')?index:{global:{archivedSessionIds:[],pinnedSessionIds:[]}}}}
  const value=await hostDirectory(ctx,{backendClient})
  assert.ok(value.hiddenSessionIds.includes('blank'))
  assert.equal(value.sessions.some(row=>row.savedTab?.session_id==='blank'),false)
  assert.equal(index.native_sessions.length,1,'the placeholder artifact is retained')
})

test('saved tabs whose CLI never wrote a transcript are not listed',async()=>{
  const ctx=context(),tab=(session_id,title)=>({backend_key:'tclaude',session_id,cwd:'/work/project',transport_kind:'pty',title})
  const index={gui:{tabs:[tab('never-prompted','tab · tclaude'),tab('talked','Real conversation')]}}
  const backendClient={call:async(path,body)=>path.endsWith('/node')?{node_id:'fixture-node'}:path.endsWith('/workbench/transcript')?{messages:[],available:body.session_id==='talked'}:{revision:1,value:path.endsWith('/session-index')?index:{global:{archivedSessionIds:[],pinnedSessionIds:[]}}}}
  const value=await hostDirectory(ctx,{backendClient})
  assert.deepEqual(value.sessions.filter(row=>row.savedTab).map(row=>row.savedTab.session_id),['talked'])
})

test('only conversations Kode has open are listed; closed history comes back through resume',async()=>{
  const ctx=context(),tab=(session_id,title)=>({backend_key:'tclaude',session_id,cwd:'/work/project',transport_kind:'pty',title})
  const index={native_sessions:[tab('closed-earlier','Closed'),tab('open-now','Open')],gui:{tabs:[tab('open-now','Open')]}}
  const backendClient={call:async path=>{
    if(path.endsWith('/node'))return{node_id:'fixture-node'}
    if(path.endsWith('/workbench/transcript'))return{messages:[],available:true}
    if(path.endsWith('/catalog'))return{tabs:index.native_sessions,endpoints:[]}
    return{revision:1,value:path.endsWith('/session-index')?index:{global:{archivedSessionIds:[],pinnedSessionIds:[]}}}
  }}
  assert.deepEqual((await hostDirectory(ctx,{backendClient})).sessions.filter(row=>row.savedTab).map(row=>row.savedTab.session_id),['open-now'])
  const directory=await new ProjectHosts(ctx,{backendClient}).directory()
  assert.deepEqual(directory.hosts[0].sessions.filter(row=>row.nativeThreadId).map(row=>row.nativeThreadId),['open-now'])
})

test('federated catalog does not re-add placeholders hidden by the host directory',async()=>{
  const ctx=context(),blankTab={backend_key:'dsh',session_id:'blank',cwd:'/work/project',transport_kind:'runtime'}
  const backendClient={call:async path=>{
    if(path.endsWith('/node'))return{node_id:'fixture-node'}
    if(path.endsWith('/catalog'))return{tabs:[blankTab],endpoints:[]}
    return{revision:1,value:path.endsWith('/session-index')?{native_sessions:[]}:{global:{archivedSessionIds:[],pinnedSessionIds:[]}}}
  }}
  const manager=new ProjectHosts(ctx,{backendClient})
  const directory=await manager.directory()
  assert.ok(directory.hosts[0].hiddenSessionIds.includes('blank'))
  assert.equal(directory.hosts[0].sessions.some(row=>row.nativeThreadId==='blank'),false)
})
test('aggregate preserves host identity with duplicate session IDs and isolates offline hosts',async()=>{
  const manager=new ProjectHosts(context(false),{})
  manager.hosts=[{id:'remote',name:'Build'},{id:'offline',name:'Offline'}]
  manager.portals.set('remote',{directory:async()=>({sessions:[{id:'codex',title:'Remote review'}],workspaces:[]})})
  manager.connect=async id=>{ if(id==='offline')throw new Error('down');return manager.portals.get(id) }
  const first=await manager.directory('remote')
  assert.equal(first.hosts[1].status,'connecting')
  await Promise.all(manager.directoryJobs.values())
  const result=await manager.directory('remote')
  assert.equal(result.current,'remote')
  assert.equal(result.hosts[0].sessions[0].id,'codex')
  assert.equal(result.hosts[1].sessions[0].id,'codex')
  assert.equal(result.hosts[1].sessions[0].title,'Remote review')
  assert.equal(result.hosts[2].status,'offline')
})
test('cold directory endpoint denies non-owner and never leaks transcript content',async()=>{
  const ctx=context();let route
  ctx.webServer={register:r=>{route=r}}
  ctx.connection={admit:()=>({peer:{principal:{kind:'guest'}}})}
  registerHostDirectory(ctx,{})
  let status,body
  const res={writeHead:s=>{status=s},end:b=>{body=JSON.parse(b)}}
  await route.handler({method:'GET'},res);assert.equal(status,403)
  ctx.connection.admit=()=>({peer:{principal:{kind:'owner'}}})
  await route.handler({method:'GET'},res);assert.equal(status,200);assert.ok(body.sessions.length)
  assert.doesNotMatch(JSON.stringify(body),/token|content|transcript/)
})

test('directory mutations route only allowlisted actions and never escalate archive permissions', async () => {
  const calls = [], ctx = { get: () => ({ archiveSession: input => calls.push(input), rename: input => calls.push(input) }) }
  await hostOperation(ctx, { operation: 'archive-session', args: { sessionId: 'remote', stopActivity: true } })
  await hostOperation(ctx, { operation: 'rename-workspace', args: { workspaceId: 'project', title: 'Renamed', path: '/unrelated' } })
  assert.deepEqual(calls, [{ sessionId: 'remote' }, { workspaceId: 'project', title: 'Renamed' }])
  await assert.rejects(hostOperation(ctx, { operation: 'destroy', args: {} }), /未知目录操作/)
})

test('open saved tabs in an unregistered directory still appear under a synthesized workspace entry', async () => {
  const ctx = context()
  const unregisteredTab = { backend_key: 'tclaude', session_id: 'kode-thread-1', cwd: '/Users/example/Projects/kode', transport_kind: 'pty', title: 'Kode session' }
  const index = { gui: { tabs: [unregisteredTab] } }
  const backendClient = {
    call: async path => {
      if (path.endsWith('/node')) return { node_id: 'fixture-node' }
      if (path.endsWith('/workbench/transcript')) return { messages: [], available: true }
      return { revision: 1, value: path.endsWith('/session-index') ? index : { global: { archivedSessionIds: [], pinnedSessionIds: [] } } }
    },
  }
  const result = await hostDirectory(ctx, { backendClient })
  const ws = result.workspaces.find(w => w.path === '/Users/example/Projects/kode')
  assert.ok(ws, 'expected synthesized workspace for unregistered saved tab cwd')
  assert.equal(ws.title, 'kode')
  assert.equal(ws.sessionIds.length, 1)
  assert.ok(result.sessions.some(s => s.id === ws.sessionIds[0] && s.savedTab?.session_id === 'kode-thread-1'))
})


test('sidebar directory shares the session index and probes transcripts only for additional rows', async () => {
  const ctx = context(), calls = []
  const extra = Array.from({ length: 6 }, (_, i) => `sidebar-extra-${i}`)
  let activeProbes = 0, peakProbes = 0
  let tabs = []
  const backendClient = { async call(path, body) {
    calls.push({ path, body })
    if (path.endsWith('/session-index')) return { revision: 1, value: { gui: { tabs } } }
    if (path.endsWith('/workspaces')) return { revision: 0, value: null }
    if (path.endsWith('/catalog')) return { tabs, endpoints: [] }
    if (path.endsWith('/node')) return { node_id: 'here' }
    if (path.endsWith('/transcript')) {
      peakProbes = Math.max(peakProbes, ++activeProbes)
      await new Promise(resolve => setTimeout(resolve, 10))
      activeProbes--
      return { available: true }
    }
    throw Object.assign(new Error(path), { status: 404 })
  } }
  const manager = new ProjectHosts(ctx, { backendClient })
  await manager.directory('local', { deferCold: true })
  assert.equal(calls.filter(x => x.path.endsWith('/session-index')).length, 1)
  assert.ok(!calls.some(x => x.path.endsWith('/catalog')))
  calls.length = 0
  tabs = ['codex', 'blank', ...extra].map(session_id => ({
    backend_key: 'fixture', session_id, cwd: '/work/project', transport_kind: 'runtime',
  }))
  const first = await manager.directory('local', { deferCold: true })
  assert.equal(first.hosts[0].pendingSessionChecks,true)
  assert.ok(!first.hosts[0].sessions.some(row => extra.includes(row.nativeThreadId)), 'unverified aliases do not block the confirmed index')
  let hosts, reads = 1
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    ;({ hosts } = await manager.directory('local', { deferCold: true }))
    reads++
    if (!hosts[0].pendingSessionChecks) break
  }
  assert.equal(hosts[0].pendingSessionChecks,undefined)
  assert.ok(extra.every(id => hosts[0].sessions.some(row => row.nativeThreadId === id)))
  assert.ok(!hosts[0].sessions.some(row => row.nativeThreadId === 'blank'))
  assert.deepEqual(calls.filter(x => x.path.endsWith('/transcript')).map(x => x.body.session_id), extra)
  assert.equal(peakProbes, 4)
  assert.equal(calls.filter(x => x.path.endsWith('/session-index')).length, reads)
  assert.ok(!calls.some(x => x.path.includes('/catalog')))
})

test('deferred sidebar transcript checks cap concurrency at four', async () => {
  const ctx = context()
  const tabs = Array.from({ length: 10 }, (_, idx) => ({
    backend_key: 'fixture',
    session_id: `extra-${idx}`,
    cwd: '/work/project',
    transport_kind: 'runtime',
  }))
  let active = 0
  let peak = 0
  const waiters = []
  const backendClient = {
    async call(path) {
      if (path.endsWith('/session-index')) return { revision: 1, value: { gui: { tabs } } }
      if (path.endsWith('/workspaces')) return { revision: 0, value: null }
      if (path.endsWith('/node')) return { node_id: 'here' }
      if (path.endsWith('/transcript')) {
        active += 1
        peak = Math.max(peak, active)
        await new Promise(resolve => waiters.push(resolve))
        active -= 1
        return { available: true }
      }
      throw Object.assign(new Error(path), { status: 404 })
    },
  }
  const manager = new ProjectHosts(ctx, { backendClient })
  const first = await manager.directory('local', { deferCold: true })
  assert.equal(first.hosts[0].pendingSessionChecks, true)
  for (let i = 0; i < 40 && waiters.length < 4; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(peak, 4, 'deferred transcript checks should cap concurrency at 4')
  let drained = 0
  for (let i = 0; i < 60 && drained < tabs.length; i++) {
    while (waiters.length) {
      waiters.shift()()
      drained += 1
    }
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(drained, tabs.length)
  let settled
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 10))
    settled = await manager.directory('local', { deferCold: true })
    if (!settled.hosts[0].pendingSessionChecks) break
  }
  assert.equal(settled.hosts[0].pendingSessionChecks, undefined)
  assert.equal(peak, 4)
})

test('deferred sidebar transcript checks batch via transcripts/check when supported', async () => {
  const ctx = context()
  const tabs = Array.from({ length: 10 }, (_, idx) => ({
    backend_key: 'codex',
    session_id: `batch-${idx}`,
    cwd: '/work/project',
    transport_kind: 'runtime',
  }))
  const calls = []
  const backendClient = {
    async call(path, body) {
      calls.push({ path, body })
      if (path.endsWith('/session-index')) return { revision: 1, value: { gui: { tabs } } }
      if (path.endsWith('/workspaces')) return { revision: 0, value: null }
      if (path.endsWith('/node')) return { node_id: 'here' }
      if (path.endsWith('/transcripts/check')) {
        assert.ok(body.tabs.every(t => typeof t.backend_key === 'string' && typeof t.session_id === 'string' && typeof t.cwd === 'string'))
        return { available: body.tabs.map((_, idx) => idx % 2 === 0) }
      }
      throw new Error(`unexpected call: ${path}`)
    },
  }
  const manager = new ProjectHosts(ctx, { backendClient })
  const first = await manager.directory('local', { deferCold: true })
  assert.equal(first.hosts[0].pendingSessionChecks, true)
  let settled
  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setImmediate(resolve))
    settled = await manager.directory('local', { deferCold: true })
    if (!settled.hosts[0].pendingSessionChecks) break
  }
  assert.equal(settled.hosts[0].pendingSessionChecks, undefined)
  const batchCalls = calls.filter(c => c.path.endsWith('/transcripts/check'))
  assert.equal(batchCalls.length, 1, 'all 10 tabs should resolve in a single batch call')
  assert.equal(batchCalls[0].body.tabs.length, 10)
  assert.equal(calls.filter(c => c.path.endsWith('/transcript')).length, 0)
  const listedIds = settled.hosts[0].sessions.map(s => s.nativeThreadId).filter(Boolean).sort()
  assert.deepEqual(listedIds, ['batch-0', 'batch-2', 'batch-4', 'batch-6', 'batch-8'])
})

test('fillMissingTitles requests /api/v1/messaging/sessions?include_archived=true so archived session titles do not degrade to fallback', async () => {
  const archivedId = 'archived-session-1'
  const ctx = context(true)
  ctx.sessionController.list = async () => ({
    items: [row(archivedId, 'deepseek', { projections: { values: { title: '未命名会话', modelSelection: { lastUsed: { provider: 'deepseek' } } } } })],
  })
  const calls = []
  const backendClient = {
    async call(path) {
      calls.push(path)
      if (path.endsWith('/session-index')) return { revision: 1, value: { gui: { tabs: [] } } }
      if (path.endsWith('/workspaces')) return { revision: 1, value: { global: { archivedSessionIds: [archivedId], pinnedSessionIds: [] } } }
      if (path.endsWith('/node')) return { node_id: 'here' }
      if (path === '/api/v1/messaging/sessions?include_archived=true') {
        return {
          sessions: [
            { address: { node_id: 'here', session_id: archivedId }, title: '历史归档会话真实标题', online: false },
          ],
        }
      }
      throw new Error(`unexpected call: ${path}`)
    },
  }
  const dir = await hostDirectory(ctx, { backendClient })
  assert.ok(calls.includes('/api/v1/messaging/sessions?include_archived=true'))
  const found = dir.sessions.find(s => s.id === archivedId)
  assert.equal(found?.title, '历史归档会话真实标题')
})
