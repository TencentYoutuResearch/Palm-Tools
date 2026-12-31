import test from 'node:test'
import assert from 'node:assert/strict'
import { usageRecord } from '../src/dsh-usage-recorder.js'
test('disjoint native usage excludes external agents',()=>{
  const event={type:'assistant/message',time:1700000000000,data:{message:{id:'id',source:{provider:'native',model:'example'}},usage:{inputTokens:10,outputTokens:5,cacheReadTokens:3,cacheWriteTokens:2,reasoningTokens:1}}}
  assert.deepEqual(usageRecord(event),{backend:'dsh',model:'example',generation_id:'id',timestamp:1700000000000,input_tokens:15,output_tokens:6,cached_tokens:5,total_tokens:21})
  assert.equal(usageRecord(event,'session-7').session_id,'session-7')
  event.data.message.source.provider='kode-agent-codex'
  assert.equal(usageRecord(event),null)
})

test('recorder persists one generation and skips missing usage', async () => {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { registerDshUsageRecorder } = await import('../src/dsh-usage-recorder.js')
  const dir = await mkdtemp(join(tmpdir(), 'kode-usage-fixture-'))
  try {
    let listener
    registerDshUsageRecorder({on(_type,fn){listener=fn;return ()=>{}},logger:{warn(){}}},dir)
    const event = { type:'assistant/message', time:1700000000000,data:{message:{id:'same',source:{provider:'native',model:'test'}},usage:{inputTokens:3,outputTokens:1}}}
    listener(null,event);listener(null,event);listener(null,{type:'assistant/message'})
    let raw
    for(let i=0;i<30;i++) {
      try {raw=await readFile(join(dir,'dsh.jsonl'),'utf8');if(raw.endsWith('\n'))break} catch {}
      await new Promise(r=>setTimeout(r,10))
    }
    assert.equal(raw.trim().split('\n').length,1)
    assert.equal(JSON.parse(raw).total_tokens,4)
  } finally {await rm(dir,{recursive:true,force:true})}
})
