import test from 'node:test'
import assert from 'node:assert/strict'
import { hostDirectory, hostOperation } from '../src/workspace-directory.js'
import { importedSessionId, savedSessionOperation } from '../src/saved-session-state.js'
const tab={backend_key:'removed-tclaude',session_id:'old-thread',cwd:'/srv/project',title:'Old conversation',env:{API_KEY:'must-not-leak'}}
function backend(){
 const documents={'session-index':{version:1,native_sessions:[tab],gui:{tabs:[tab]}},workspaces:{version:2,tables:{workspaces:{project:{title:'Project',path:'/srv/project',sessionIds:[]}}},global:{initialized:true,workspaceIds:['project'],archivedSessionIds:[],pinnedSessionIds:[]}}},revisions={}
 return{documents,async call(path,body){if(path.endsWith('/native-title'))return{supported:false};if(path.endsWith('/node'))return{node_id:'example-node'};const key=path.split('/').at(-1);if(!body)return{revision:revisions[key]??0,value:structuredClone(documents[key])};assert.equal(body.expected_revision,revisions[key]??0);documents[key]=structuredClone(body.value);return{revision:revisions[key]=(revisions[key]??0)+1,value:structuredClone(documents[key])}}}
}
test('removed Agent tabs can pin, archive and unarchive without an adapter, transcript import or runtime',async()=>{
 const client=backend(),calls=[]
 const ctx={get:function(name){if(name==='sessionController')return this.sessionController;return name==='workspaceRegistry'?{archivedSessionIds:[],pinnedSessionIds:[],list:()=>[{id:'project',title:'Project',path:'/srv/project',sessionIds:[]}]}:undefined},sessionController:{list:async()=>({items:[]}),resolveAgent:()=>{throw new Error('must not resume')}}}
 const input={nativeSession:{backend_key:tab.backend_key,session_id:tab.session_id},args:{sessionId:'saved:example'}}
 for(const operation of ['pin-session','archive-session'])await hostOperation(ctx,{...input,operation},{backendClient:client})
 const id=importedSessionId(tab)
 assert.deepEqual(client.documents.workspaces.global.archivedSessionIds,[id]);assert.deepEqual(client.documents.workspaces.global.pinnedSessionIds,[])
 let directory=await hostDirectory(ctx,{backendClient:client}),saved=directory.sessions[0]
 assert.match(saved.id,/^saved:/);assert.ok(directory.archivedSessionIds.includes(saved.id));assert.doesNotMatch(JSON.stringify(directory),/must-not-leak|API_KEY|env/)
 assert.ok(directory.workspaces[0].sessionIds.includes(saved.id))
 await savedSessionOperation(client,{...input,operation:'unarchive-session'})
 directory=await hostDirectory(ctx,{backendClient:client});assert.deepEqual(directory.archivedSessionIds,[])
 assert.equal(client.documents['session-index'].native_sessions[0].session_id,tab.session_id)
 assert.equal(client.documents['session-index'].native_sessions[0].dsh_session_id,id)
 await savedSessionOperation(client,{...input,operation:'session-avatar',args:{avatarId:'gallery/example'}})
 assert.equal(client.documents['session-index'].native_sessions[0].avatar_id,'gallery/example')
 assert.deepEqual(client.documents.workspaces.global.archivedSessionIds,[],'changing a legacy avatar must not alter archive state')
 await assert.rejects(savedSessionOperation(client,{...input,nativeSession:{backend_key:'another-host',session_id:tab.session_id},operation:'archive-session'}),/当前主机没有/)
 assert.deepEqual(calls,[])
})

import { savedSessionTime, savedImportIdentity } from '../src/saved-session-state.js'
test('missing saved timestamps are unknown rather than epoch; valid UUIDv7 supplies its creation time',()=>{
 assert.equal(savedSessionTime({updatedAt:0,session_id:'legacy-id'}),null)
 assert.equal(savedSessionTime({updated_at:1700000000}),1700000000000)
 assert.equal(savedSessionTime({created_at:'2024-01-01T00:00:00Z'}),Date.parse('2024-01-01T00:00:00Z'))
 const id='01900000-0000-7000-8000-000000000001';assert.equal(savedSessionTime({session_id:id}),parseInt('019000000000',16))
 assert.equal(savedSessionTime({session_id:'01900000-0000-4000-8000-000000000001'}),null)
})
test('registered saved IDs are preserved rather than replaced with a newly derived hash',()=>{
 assert.equal(savedImportIdentity({session_id:'thread',backend_key:'codex',dsh_session_id:'registered'},'p',{}),'registered')
 assert.equal(savedImportIdentity({session_id:'thread',backend_key:'codex'},'p',{'other-profile':{threadId:'thread',profile:{id:'other'}},'matching':{threadId:'thread',profile:{id:'p'}}}),'matching')
})

test('archive and unarchive of a saved shared conversation use its original dsh identity',async()=>{
 const client=backend();client.documents['session-index'].native_sessions[0]={...tab,dsh_session_id:'session-original',transport_kind:'runtime'}
 const input={nativeSession:{backend_key:tab.backend_key,session_id:tab.session_id}}
 await savedSessionOperation(client,{...input,operation:'archive-session'})
 assert.deepEqual(client.documents.workspaces.global.archivedSessionIds,['session-original'])
 await savedSessionOperation(client,{...input,operation:'unarchive-session'})
 assert.deepEqual(client.documents.workspaces.global.archivedSessionIds,[])
})

test('a closed archived terminal returns to the sidebar with the same saved identity', async () => {
  const client = backend()
  const ctx = { get: name => name === 'sessionController'
    ? { list: async () => ({ items: [] }) }
    : name === 'workspaceRegistry' ? { archivedSessionIds: [], list: () => [] } : undefined }
  const config = { backendClient: client }
  // A terminal that was never imported has a derived archive ID.
  const id = importedSessionId(tab)
  client.documents['session-index'].gui.tabs = []
  assert.deepEqual((await hostDirectory(ctx, config)).sessions, [])
  client.documents.workspaces.global.archivedSessionIds = [id]

  const archived = await hostDirectory(ctx, config)
  const [saved] = archived.sessions
  assert.equal(saved.nativeThreadId, tab.session_id)
  assert.deepEqual(archived.archivedSessionIds, [id, saved.id])
  await hostOperation(ctx, {
    operation: 'unarchive-session',
    nativeSession: { backend_key: tab.backend_key, session_id: tab.session_id },
  }, config)
  const restored = await hostDirectory(ctx, config)
  assert.deepEqual(restored.archivedSessionIds, [])
  assert.deepEqual(restored.sessions.map(row => [row.id, row.nativeThreadId]), [[saved.id, tab.session_id]])
  assert.equal(client.documents['session-index'].gui.tabs[0].dsh_session_id, id)
})

test('legacy runtime snapshots without dsh IDs archive the actual owner instead of a new alias',async()=>{
 const client=backend();client.documents['session-index'].native_sessions[0]={...tab,transport_kind:'runtime'}
 const call=client.call.bind(client);client.call=async(path,body)=>path.endsWith('/runtime/sessions?runtime=dsh')?{sessions:[{runtime:'dsh',runtime_session_id:'session-original',native_thread_id:tab.session_id,backend_key:tab.backend_key}]}:call(path,body)
 await savedSessionOperation(client,{nativeSession:{backend_key:tab.backend_key,session_id:tab.session_id},operation:'archive-session'})
 assert.deepEqual(client.documents.workspaces.global.archivedSessionIds,['session-original'])
 assert.equal(client.documents['session-index'].native_sessions[0].dsh_session_id,'session-original')
})

test('the view opens and closes conversations in Kode\'s shared open list without touching terminals', async () => {
 const { updateOpenTabs } = await import('../src/saved-session-state.js')
 const client=backend(),gui=client.documents['session-index'].gui
 gui.tabs=[{backend_key:'codex',session_id:'thread-a',dsh_session_id:'session-a',transport_kind:'runtime',cwd:'/srv/project'},{backend_key:'codex',session_id:'thread-b',dsh_session_id:'session-b',transport_kind:'pty',cwd:'/srv/project'}]
 const opened={backend_key:'codex',session_id:'thread-c',dsh_session_id:'session-c',transport_kind:'runtime',cwd:'/srv/project'}
 assert.equal(await updateOpenTabs(client,{open:[opened],closed:['session-a','session-b']}),true)
 // session-b is a Kode terminal now; archiving its view copy leaves its tab.
 assert.deepEqual(client.documents['session-index'].gui.tabs.map(tab=>tab.session_id),['thread-b','thread-c'])
 assert.equal(await updateOpenTabs(client,{open:[opened],closed:['session-a']}),false,'nothing to write the second time')
})
