import test from 'node:test'
import assert from 'node:assert/strict'
import { relayInput } from '../src/message-pages.js'
import { buildHistorySeed,renumberNativeTurns,encodeHistoryArtifact } from '../src/native-history.js'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { createTestSession } from './session-fixture.js'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import {mkdtemp,writeFile,readdir,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {Context} from '@deepseek-ai/cordis'
const selection={provider:'kode-agent-example',model:'example-model'}
const time=Date.parse('2026-01-01T00:00:00Z')
const timeline=[{kind:'turn_start',time},{kind:'text',role:'user',text:'Check cwd',time:time+1000},{kind:'text',role:'agent',text:'Checking.',time:time+2000},{kind:'tool_call',call_id:'one',name:'exec_command',arguments:{cmd:'pwd'},time:time+3000},{kind:'tool_call',call_id:'two',name:'exec_command',arguments:{cmd:'git status'},time:time+4000},{kind:'tool_result',call_id:'two',text:'clean',time:time+5000},{kind:'tool_result',call_id:'one',text:'/srv/project',time:time+6000},{kind:'text',role:'agent',text:'All done.',time:time+40000},{kind:'turn_end',reason:'completed',time:time+45000}]
test('historical seed preserves original duration and native tool lifecycles without inference',()=>{
 const events=buildHistorySeed({timeline},selection)
 assert.equal(events.find(e=>e.type==='turn/end').time-events.find(e=>e.type==='turn/start').time,45000)
 assert.equal(events.filter(e=>e.type==='tool/call').length,2);assert.equal(events.filter(e=>e.type==='tool/result').length,2)
 assert.equal(events.find(e=>e.type==='tool/call').data.arguments,'{"cmd":"pwd"}')
 assert.ok(events.every(e=>!e.data.interrupted));assert.equal(events.at(-1).data.reason.kind,'completed')
 assert.doesNotThrow(()=>createTestSession('history-fixture',events))
})
test('real interruption stays aborted and a mid-tool window does not invent orphan results',()=>{
 const events=buildHistorySeed({timeline:[{kind:'tool_result',call_id:'outside-window',text:'omitted',time},...timeline.slice(0,4),{kind:'turn_end',reason:'aborted',time:time+10000}]},selection)
 assert.equal(events.at(-1).data.reason.kind,'aborted')
 assert.equal(events.filter(e=>e.type==='tool/result').length,1)
 assert.match(events.find(e=>e.type==='tool/result').data.message.content[0].text,/未记录/)
 assert.doesNotThrow(()=>createTestSession('interrupted-history',events))
})
test('turn repair follows log order and preserves all message IDs, times and seq references',()=>{
 const events=[{type:'turn/start',seq:0,time,data:{turn:1}},{type:'turn/end',seq:1,time:time+1,data:{turn:1}},{type:'turn/start',seq:2,time:time+90000,data:{turn:1}},{type:'assistant/message',seq:3,time:time+100000,data:{turn:1,step:1,message:{id:'original-id'}}}]
 const repaired=renumberNativeTurns(events)
 assert.deepEqual(repaired.map(e=>e.data.turn),[1,1,2,2]);assert.equal(repaired[3].data.message.id,'original-id');assert.equal(repaired[3].seq,3);assert.equal(repaired[3].time,time+100000);assert.equal(events[3].data.turn,1)
})
test('history including parallel native tools satisfies the released reader relationships',{skip:!process.env.KODE_TEST_DSH_NODE_MODULES},async()=>{
 const {assertReleasedV4Relationships}=await import(pathToFileURL(join(process.env.KODE_TEST_DSH_NODE_MODULES,'@deepseek-ai/dsh-session-format-v3-to-v4/lib/index.js')))
 const events=buildHistorySeed({timeline},selection),session=createTestSession('released-history',events)
 assert.doesNotThrow(()=>assertReleasedV4Relationships({header:session.header,inheritedEventCount:0,events},KNOWN_SESSION_EVENT_TYPES))
})
test('repaired artifacts are discoverable and readable by the actual released persistence backend',{skip:!process.env.KODE_TEST_DSH_NODE_MODULES},async()=>{
 const Jsonl=await import(pathToFileURL(join(process.env.KODE_TEST_DSH_NODE_MODULES,'@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js')))
 const root=await mkdtemp(join(tmpdir(),'kode-history-artifact-')),ctx=new Context()
 await ctx.plugin(SessionStore)
 const id='history-file-fixture',events=buildHistorySeed({timeline},selection),session=createTestSession(id,events)
 const fiber=await ctx.plugin(Jsonl,{root})
 try{
  const created=await ctx.sessionPersistence.create(session.header);await created.flush();await created.close()
  const buckets=(await readdir(root,{withFileTypes:true})).filter(row=>row.isDirectory())
  const path=join(root,buckets[0].name,id)
  await writeFile(join(path,'session.v4.jsonl.zstd'),encodeHistoryArtifact({type:'session',...session.header},events))
  const listed=await ctx.sessionPersistence.list();assert.equal(listed[0].header.id,id)
  const handle=await ctx.sessionPersistence.open(id,'read')
  try{const stored=await handle.read();assert.equal(stored.events.length,events.length);assert.equal(stored.events[0].time,time)}finally{await handle.close()}
 }finally{await fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('imported peer envelopes retain relay attribution and ordinary user text stays editable', () => {
  const incoming = relayInput({ id: 'message-1', source: { node_id: 'worker.example', session_id: 'session-child' }, in_reply_to: 'request-1', content: 'Verification complete' }, 'input-1')
  const text = incoming.content[0].text
  const events = buildHistorySeed({ messages: [{ kind: 'text', role: 'user', text, time }, { kind: 'text', role: 'user', text: 'Please explain this prefix: Kode session message', time }] }, selection)
  const users = events.filter(event => event.type === 'user/message')
  assert.deepEqual(users[0].data.source, incoming.source)
  assert.equal(users[0].data.content[0].text, text)
  assert.equal(users[1].data.source.kind, 'user')
  assert.doesNotThrow(() => createTestSession('relay-history', events))
})
test('native delta appends only newer turns, as a valid continuation, and refuses unplaceable windows',async()=>{
 const {assertReleasedV4Relationships}=await import('@deepseek-ai/dsh-session-format-v3-to-v4')
 const {nativeDelta}=await import('../src/native-history.js')
 const stored=buildHistorySeed({timeline},selection),end=time+45000
 const terminal=[{kind:'turn_end',reason:'completed',time:end+10},{kind:'turn_start',time:end+60000},{kind:'text',role:'user',text:'From terminal',time:end+61000},{kind:'text',role:'agent',text:'Terminal reply',time:end+62000},{kind:'turn_end',reason:'completed',time:end+63000}]
 const delta=nativeDelta([...timeline,...terminal],stored)
 assert.equal(delta.lastTurn,1);assert.equal(delta.rows[0].kind,'turn_start')
 const added=buildHistorySeed({timeline:delta.rows},selection,{firstTurn:delta.lastTurn+1})
 assert.equal(added.find(e=>e.type==='request/header').data.reason,'resume')
 const combined=[...stored,...added].map((event,seq)=>({...event,seq}))
 assert.deepEqual(combined.filter(e=>e.type==='turn/start').map(e=>e.data.turn),[1,2])
 const ids=combined.filter(e=>e.data?.message?.id).map(e=>e.data.message.id);assert.equal(new Set(ids).size,ids.length)
 const session=createTestSession('continued',combined)
 assert.doesNotThrow(()=>assertReleasedV4Relationships({header:session.header,events:session.snapshotEvents(),inheritedEventCount:0},KNOWN_SESSION_EVENT_TYPES))
 assert.deepEqual(nativeDelta(timeline,stored).rows,[],'nothing new')
 assert.equal(nativeDelta(terminal.slice(1),stored),null,'window does not reach the stored conversation')
 assert.equal(nativeDelta([...timeline,{kind:'text',role:'agent',text:'mid-turn',time:end+5000}],stored),null,'would start mid-turn')
 assert.equal(nativeDelta(timeline,[]),null,'no stored times')
})

test('delta repairs the remainder of a verified truncated turn and ignores later metadata', async () => {
  const { nativeDelta } = await import('../src/native-history.js')
  const partial = timeline.slice(0, 7)
  const stored = buildHistorySeed({ timeline: partial }, selection)
  stored.push({ type: 'session/end-seed', time: time + 200_000 })
  const newer = [
    { kind: 'turn_start', time: time + 60_000 },
    { kind: 'text', role: 'user', text: 'CLI follow-up', time: time + 60_001 },
    { kind: 'text', role: 'agent', text: 'CLI answer', time: time + 60_002 },
    { kind: 'turn_end', time: time + 60_003 },
    { kind: 'turn_start', time: time + 70_000 },
    { kind: 'text', role: 'user', text: 'Still running', time: time + 70_001 },
  ]
  const complete = [...timeline, ...newer]
  const delta = nativeDelta(complete, stored)
  assert.equal(delta.rows[0].text, 'All done.')
  const appended = buildHistorySeed({ timeline: delta.rows }, selection, { firstTurn: delta.lastTurn + 1 })
  assert.deepEqual(appended.filter(e => e.type === 'user/message').map(e => e.data.content[0].text), ['CLI follow-up'])
  assert.deepEqual(appended.filter(e => e.type === 'turn/end').map(e => e.data.turn), [2, 3])
  assert.deepEqual(nativeDelta(complete, [...stored, ...appended]).rows, [])
  const altered = complete.map(row => row.call_id === 'one' && row.kind === 'tool_result' ? { ...row, text: 'mismatched tool result' } : row)
  assert.equal(nativeDelta(altered, stored), null)
})

test('an unmarked native turn still running is held back until its answer is the last record', async () => {
  const { nativeDelta } = await import('../src/native-history.js')
  const first = [{ kind: 'text', role: 'user', text: 'Install it', time: time + 1000 }, { kind: 'text', role: 'agent', text: 'Installing in the background.', time: time + 2000 }]
  const stored = buildHistorySeed({ timeline: first }, selection)
  // Claude logs carry no turn markers; a finished background task starts a turn by itself.
  const running = [...first,
    { kind: 'text', role: 'user', text: '<task-notification>done</task-notification>', time: time + 60_000 },
    { kind: 'tool_call', call_id: 'log', name: 'Bash', arguments: { command: 'tail install.log' }, time: time + 61_000 },
    { kind: 'tool_result', call_id: 'log', text: 'exit 0', time: time + 62_000 },
    { kind: 'text', role: 'agent', text: 'Installed. Running the tests:', time: time + 63_000 },
    { kind: 'tool_call', call_id: 'test', name: 'Bash', arguments: { command: 'pnpm test' }, time: time + 64_000 },
    { kind: 'tool_result', call_id: 'test', text: '2 failed', time: time + 65_000 }]
  assert.deepEqual(nativeDelta(running, stored).rows, [], 'a turn whose last record is a tool result is still running')
  assert.deepEqual(nativeDelta(running.slice(0, -1), stored).rows, [], 'an unanswered tool call is still running')
  const finished = [...running, { kind: 'text', role: 'agent', text: 'Two tests fail before any change.', time: time + 70_000 }]
  const delta = nativeDelta(finished, stored)
  assert.deepEqual(delta.rows.map(row => row.kind), ['text', 'tool_call', 'tool_result', 'text', 'tool_call', 'tool_result', 'text'])
  const appended = buildHistorySeed({ timeline: delta.rows }, selection, { firstTurn: delta.lastTurn + 1 })
  assert.doesNotThrow(() => createTestSession('autonomous-turn', [...stored, ...appended.map((event, index) => ({ ...event, seq: stored.length + index }))]))
  const next = [...finished, { kind: 'text', role: 'user', text: 'Fix them', time: time + 80_000 }, { kind: 'text', role: 'agent', text: 'Fixed.', time: time + 81_000 },
    { kind: 'text', role: 'user', text: 'Deploy', time: time + 90_000 }, { kind: 'tool_call', call_id: 'deploy', name: 'Bash', arguments: {}, time: time + 91_000 }]
  assert.deepEqual(nativeDelta(next, stored).rows.filter(row => row.role === 'user').map(row => row.text), ['<task-notification>done</task-notification>', 'Fix them'], 'finished turns before the running one still arrive')
})
