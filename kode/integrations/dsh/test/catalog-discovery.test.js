import test from 'node:test'
import assert from 'node:assert/strict'
import { CatalogDiscovery } from '../src/catalog-discovery.js'
test('broad model discovery bounds concurrent processes, continues after a failure and clears queued work on stop', async () => {
  const pool = new CatalogDiscovery(2), stop = new AbortController(), gate = Promise.withResolvers(), started=[]
  const job = id => pool.run(async () => { started.push(id); await gate.promise; if(id===1)throw new Error('probe failed'); return id }, stop.signal)
  const first=job(1), second=job(2), third=job(3)
  const bad = assert.rejects(first, /probe failed/)
  await Promise.resolve(); assert.deepEqual(started,[1,2]); gate.resolve()
  await bad; assert.deepEqual(await Promise.all([second,third]), [2,3])
  const other=new CatalogDiscovery(1), release=Promise.withResolvers()
  const running=other.run(()=>release.promise,stop.signal), queued=other.run(()=>assert.fail('started after cancellation'),stop.signal)
  stop.abort(); await assert.rejects(queued,{name:'AbortError'}); release.resolve(); await running.catch(()=>{})
})
