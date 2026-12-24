import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { constants, zstdCompressSync } from 'node:zlib'
import { classifyEmptySessions, setupOnlySession, sessionInspector } from '../src/empty-session.js'
import { SESSION_TAIL_MAX_BYTES } from '../src/session-tail.js'

test('cold classification shares the last real title and asynchronously seeds only missing durable checkpoints', async () => {
  const events = ['First', '  Latest ', ' ', '未命名会话'].map((title, seq) => ({ seq, type: 'session/title', data: { title } }))
  const writes = [], disposed = []
  const query = { observeSession: async id => ({
    header: { id }, source: id === 'live' ? 'live' : 'prepared', inheritedEventCount: 1,
    persistedEventCount: id === 'recovery' ? 2 : events.length, events,
    [Symbol.dispose]() { disposed.push(id) },
  }) }
  const projectionCache = {
    cachedSnapshot: header => header.id === 'cached' ? { values: { title: 'Prior' } } : undefined,
    coldSnapshot(header, inherited, log) { writes.push([header.id, inherited, log, disposed.includes(header.id)]) },
  }
  const items = ['cold', 'live', 'recovery', 'cached'].map(sessionId => ({ sessionId, blank: false, updatedAt: 1, title: '未命名会话' }))
  const result = await classifyEmptySessions({}, items, query, { projectionCache })
  assert.ok(result.every(row => row.title === 'Latest'))
  assert.ok(items.every(row => row.title === '未命名会话'))
  assert.deepEqual(writes, [])
  const next = await classifyEmptySessions({}, items, query, { deferCold: true, projectionCache })
  assert.deepEqual(next, result)
  assert.equal(disposed.length, 4, 'the next directory read uses the inspection cache')
  await sessionInspector({}, query, undefined, projectionCache)('cold')
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(writes, [['cold', 1, events, true]])
})

test('cold empty setup is hidden, while unknown, forked and queued histories remain visible',async()=>{
 const items=['empty','message','queued','fork','unreadable'].map(sessionId=>({sessionId,blank:false,running:false}))
 const controller={inspect:async id=>{
  if(id==='unreadable')throw new Error('storage unavailable')
  return{inheritedEventCount:id==='fork'?10:0,events:id==='message'?[{type:'user/message'}]:id==='queued'?[{type:'agent/inbox/spliced'}]:[{type:'permission/preset'},{type:'sandbox/mode'},{type:'approval/policy'}]}
 }}
 const rows=await classifyEmptySessions(controller,items)
 assert.deepEqual(rows.map(row=>row.blank),[true,false,false,false,false])
 assert.equal(setupOnlySession({events:[]}),false,'missing inheritance metadata is unknown')
 assert.equal(setupOnlySession({inheritedEventCount:0,events:[{type:'plugin:future/work'}]}),false)
})


test('restored desktop placeholders remain empty after seed sealing without hiding branches or work', async () => {
 const events = [{type:'permission/preset'}, {type:'sandbox/mode'}, {type:'approval/policy'}, {type:'session/end-seed',data:{}}]
 assert.equal(setupOnlySession({inheritedEventCount:0,events}),true)
 assert.equal(setupOnlySession({inheritedEventCount:0,events:[...events,{type:'session/end-seed',data:{}}]}),true)
 assert.equal(setupOnlySession({inheritedEventCount:1,events}),false)
 assert.equal(setupOnlySession({inheritedEventCount:0,events:[{type:'session/end-seed',data:{inherited:true}}]}),false)
 for(const type of ['user/message','assistant/message','agent/inbox/spliced','plugin:future/work'])
  assert.equal(setupOnlySession({inheritedEventCount:0,events:[...events,{type}]}),false)
 const rows = await classifyEmptySessions({inspect:async()=>({inheritedEventCount:0,events})},[{sessionId:'desktop-placeholder',blank:false,running:false,cwd:'/srv/desktop-profile'}])
 assert.equal(rows[0].blank,true)
})


test('0.2.2 cold query observations hide sealed placeholders and release every retained observation', async () => {
 let disposed=0
 const started=Promise.withResolvers(), resume=Promise.withResolvers()
 const query={async observeSession(id, options){
  assert.equal(options.projectionMode,'none')
  if(id==='unreadable')throw new Error('corrupt')
  if(id==='in-flight') { started.resolve(); await resume.promise }
  return {inheritedEventCount:id==='branch'?1:0,events:id==='message'?[{type:'user/message'}]:[{type:'permission/preset'},{type:'session/end-seed',data:{}}],[Symbol.dispose](){disposed++}}
 }}
 const rows=await classifyEmptySessions({},['empty','branch','message','unreadable'].map(sessionId=>({sessionId,blank:false,running:false})),query)
 assert.deepEqual(rows.map(row=>row.blank),[true,false,false,false]);assert.equal(disposed,3)
 const inspect=sessionInspector({},query)
 await assert.rejects(inspect('empty',AbortSignal.abort(new Error('cancelled'))),/cancelled/)
 assert.equal(disposed,3,'a pre-aborted read never acquires an observation')
 const controller=new AbortController()
 const pending=inspect('in-flight',controller.signal)
 await started.promise
 controller.abort(new Error('cancelled'))
 await assert.rejects(pending,/cancelled/)
 resume.resolve()
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(disposed,4,'aborted reads release the retained observation too')
})

test('sidebar shows an oversized metadata miss without opening its persisted log', async () => {
 const { hostDirectory } = await import('../src/workspace-directory.js')
 let inspections = 0, stats = 0
 const row = { sessionId: 'large', blank: false, running: false, updatedAt: 100, cwd: '/srv/fixture' }
 const services = {
  workspaceRegistry: { list: () => [], archivedSessionIds: [] },
  sessionController: { list: async () => ({ items: [row] }) },
  sessionPersistence: { stat: async () => { stats++; return { sizeBytes: 11 * 1024 * 1024 } } },
  sessionQuery: { observeSession: async () => { inspections++; throw new Error('must not decode the oversized log') } },
 }
 const ctx = { get: key => services[key] }
 await hostDirectory(ctx, { deferCold: true })
 let sidebar
 for (let attempt = 0; attempt < 20; attempt++) {
  await new Promise(resolve => setImmediate(resolve))
  sidebar = await hostDirectory(ctx, { deferCold: true })
  if (!sidebar.pendingSessionChecks) break
 }
 assert.deepEqual(sidebar.sessions.map(session => session.id), ['large'])
 assert.deepEqual(sidebar.hiddenSessionIds, [])
 assert.equal(stats, 1)
 assert.equal(inspections, 0)
})

test('runtime tail inspection streams oversized zstd history without changing the sidebar miss contract', async t => {
 const root = await mkdtemp(join(tmpdir(), 'kode-session-inspector-tail-'))
 t.after(() => rm(root, { recursive: true, force: true }))
 const path = join(root, 'session.v4.jsonl.zstd')
 const id = 'oversized-tail'
 const header = { id, isSeeded: false }
 const event = (seq, text = `message ${seq}`) => ({
  type: 'user/message', seq, time: 100 + seq,
  data: { id: `m-${seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] },
 })
 const frame = value => zstdCompressSync(Buffer.from(`${JSON.stringify(value)}\n`), {
  params: { [constants.ZSTD_c_checksumFlag]: 1 },
 })
 const events = Array.from({ length: 12 }, (_, seq) => event(seq, `message ${seq} ${'x'.repeat(1024 * 1024)}`))
 await writeFile(path, Buffer.concat([frame({ type: 'session', version: 4, id, createdAt: 1, isSeeded: false, delegationDepth: 0 }), ...events.map(frame)]))
 let info = await stat(path)
 let fullReads = 0
 const query = {
  observeSession: async () => {
   fullReads++
   throw new Error('tail inspection must not call the full-log observer')
  },
 }
 const persistence = {
  stat: async () => ({
   header, sizeBytes: info.size, mtimeMs: info.mtimeMs,
   location: { kind: 'jsonl', path },
  }),
 }
 const inspect = sessionInspector({}, query, persistence)

 const automatic = await inspect(id)
 assert.equal(automatic, null)
 assert.equal(fullReads, 0)

 const tail = await inspect(id, undefined, { tail: true })
 assert.ok(tail)
 assert.equal(tail.events.at(-1).seq, 11)
 assert.ok(tail.events[0].seq > 0)
 assert.equal(tail.tailStartSeq, tail.events[0].seq)
 assert.equal(tail.persistedEventCount, 12)
 assert.ok(tail.tail.retainedBytes <= SESSION_TAIL_MAX_BYTES)
 assert.equal(fullReads, 0)

 const appended = frame(event(12, 'new tail event'))
 await appendFile(path, appended)
 info = await stat(path)
 const next = await inspect(id, undefined, { tail: true })
 assert.equal(next.tail.mode, 'incremental')
 assert.equal(next.events.at(-1).seq, 12)
 assert.equal(next.events.at(-1).data.content[0].text, 'new tail event')
 assert.equal(next.persistedEventCount, 13)
 assert.equal(fullReads, 0)
})

test('host directory hides setup-only sessions with default model selections on a cold metadata miss', async () => {
 const {hostDirectory}=await import('../src/workspace-directory.js')
 const setupEvents = [{type:'permission/preset'}, {type:'sandbox/mode'}, {type:'approval/policy'}]
 const selectedModel = {type:'model/selection'}
 const placeholderIds = ['empty', 'first-account', 'first-official', 'second-account', 'second-official']
 const item = sessionId => ({sessionId,blank:false,running:false})
 const projected = {...item('projected'),projections:{values:{sessionListMetadata:{blank:false}}}}
 const observations = []
 const services={
  workspaceRegistry:{list:()=>[],archivedSessionIds:[]},
  sessionController:{list:async()=>({items:[...placeholderIds.map(item),item('real'),projected]})},
  sessionQuery:{observeSession:async id=>{
   observations.push(id)
   const events = id === 'empty' ? setupEvents : [...setupEvents,selectedModel]
   if (id === 'real') events.push({type:'turn/start'})
   return {inheritedEventCount:0,events,[Symbol.dispose](){}}
  }},
 }
 const result=await hostDirectory({get:key=>services[key]})
 assert.deepEqual(result.hiddenSessionIds,placeholderIds)
 assert.deepEqual(result.sessions.map(row=>row.id).sort(),['projected','real'])
 assert.deepEqual(observations,[...placeholderIds,'real'])
})

test('classifyEmptySessions caches versioned cold rows and invalidates when updatedAt changes', async () => {
 let reads = 0
 const query = {
  observeSession: async id => {
   reads++
   return {
    inheritedEventCount: 0,
    events: id === 'empty' ? [{ type: 'permission/preset' }] : [{ type: 'user/message' }],
    [Symbol.dispose]() {},
   }
  },
 }
 const items = [
  { sessionId: 'empty', blank: false, running: false, updatedAt: 100, cwd: '/tmp/a' },
  { sessionId: 'real', blank: false, running: false, updatedAt: 100, cwd: '/tmp/a' },
 ]
 const first = await classifyEmptySessions({}, items, query)
 assert.deepEqual(first.map(r => r.blank), [true, false])
 assert.equal(reads, 2)
 const second = await classifyEmptySessions({}, items, query)
 assert.deepEqual(second.map(r => r.blank), [true, false])
 assert.equal(reads, 2, 'unchanged rows must hit the empty-session cache')
 const updated = [{ ...items[0], updatedAt: 101 }, items[1]]
 await classifyEmptySessions({}, updated, query)
 assert.equal(reads, 3, 'updated row invalidates only its cache entry')
})

test('sidebar returns verified sessions while versioned cold blankness checks are pending', async () => {
 const { hostDirectory } = await import('../src/workspace-directory.js')
 let release, enter
 const gate = new Promise(resolve => { release = resolve }), entered = new Promise(resolve => { enter = resolve })
 const rows = [
   { sessionId: 'visible', title: 'Ready', blank: false, updatedAt: 100, cwd: '/srv/example' },
   { sessionId: 'draft', blank: false, updatedAt: 100, cwd: '/srv/example' },
   { sessionId: 'real', blank: false, updatedAt: 100, cwd: '/srv/example' },
 ]
 let reads = 0
 const services = { workspaceRegistry: {list: () => [], archivedSessionIds: []}, sessionController: {
   list: async () => ({items:rows}), inspect: async id => { reads++; enter(); await gate; return {inheritedEventCount:0, events:[{type:id==='draft'?'permission/preset':'user/message'}]} }
 } }
 const ctx={get:key=>services[key]}
 const first=await hostDirectory(ctx,{deferCold:true})
 assert.deepEqual(first.sessions.map(row=>row.id),['visible'])
 assert.equal(first.pendingSessionChecks,true)
 assert.deepEqual(first.hiddenSessionIds,['draft','real'])
 await entered
 assert.equal(reads,1,'only one deferred log read is active')
 release()
 let next
 for(let attempt=0;attempt<20;attempt++){
   await new Promise(resolve=>setImmediate(resolve))
   next=await hostDirectory(ctx,{deferCold:true})
   if(!next.pendingSessionChecks)break
 }
 assert.equal(next.pendingSessionChecks,undefined)
 assert.deepEqual(next.sessions.map(row=>row.id),['visible','real'])
 assert.deepEqual(next.hiddenSessionIds,['draft'])
 assert.equal(reads,2)
})

test('cold classification survives Cordis contextual query proxy replacement', async () => {
 const { symbols } = await import('@deepseek-ai/cordis')
 let count=0
 const original={observeSession:async()=>{count++;return {inheritedEventCount:0,events:[{type:'user/message'}],[Symbol.dispose](){}}}}
 const proxy=()=>({[symbols.original]:original,observeSession:(...args)=>original.observeSession(...args)})
 const rows=[{sessionId:'cold-real',blank:false,updatedAt:100,cwd:'/srv/project'}]
 const first=await classifyEmptySessions({},rows,proxy(),{deferCold:true})
 assert.equal(first[0].pendingClassification,true)
 await new Promise(resolve=>setImmediate(resolve))
 const next=await classifyEmptySessions({},rows,proxy(),{deferCold:true})
 assert.equal(next[0].pendingClassification,undefined)
 assert.equal(next[0].blank,false)
 assert.equal(count,1)
})
