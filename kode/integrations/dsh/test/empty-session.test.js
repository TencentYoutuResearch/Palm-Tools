import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyEmptySessions, setupOnlySession, sessionInspector } from '../src/empty-session.js'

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
 const query={async observeSession(id, options){
  assert.equal(options.projectionMode,'none')
  if(id==='unreadable')throw new Error('corrupt')
  return {inheritedEventCount:id==='branch'?1:0,events:id==='message'?[{type:'user/message'}]:[{type:'permission/preset'},{type:'session/end-seed',data:{}}],[Symbol.dispose](){disposed++}}
 }}
 const rows=await classifyEmptySessions({},['empty','branch','message','unreadable'].map(sessionId=>({sessionId,blank:false,running:false})),query)
 assert.deepEqual(rows.map(row=>row.blank),[true,false,false,false]);assert.equal(disposed,3)
 const controller=new AbortController()
 const inspect=sessionInspector({},query)
 controller.abort(new Error('cancelled'))
 await assert.rejects(inspect('empty',controller.signal),/cancelled/)
 assert.equal(disposed,4,'aborted reads release the retained observation too')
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
