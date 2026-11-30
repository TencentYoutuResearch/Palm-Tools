import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { dismissHandler } from '../src/review-dismiss.js'

test('owner removal flushes the selected session; retries are idempotent and inaccessible rows cannot be removed',async () => {
  const url='https://github.com/team/repo/pull/1', session={id:'selected'}, state={reviews:[{url}], dismissedReviews:[]}
  let writes=0, flushes=0
  const handler=dismissHandler({
    sessions:{get:id => id===session.id ? session : undefined,flush:async s=>{assert.equal(s,session);flushes++}},
    stateOf:s=>{assert.equal(s,session);return state},
    append(s,type,data){assert.equal(s,session);assert.equal(data.url,url);writes++;state.reviews=[];state.dismissedReviews.push(url.replace('https://',''))},
  })
  async function post(id,kind='owner',link=url) {
    const req=Readable.from([JSON.stringify({sessionId:id,url:link})])
    req.method='POST';req.headers={'content-type':'application/json'}
    let status
    await handler(req,{writeHead:code=>{status=code},end(){}},{principal:{kind}})
    return status
  }
  assert.equal(await post('selected','guest'),403)
  assert.equal(await post('other'),404)
  assert.equal(await post('selected','owner',url+'9'),404)
  assert.equal(await post('selected'),200)
  assert.equal(await post('selected'),200)
  assert.deepEqual([writes,flushes],[1,2])
})
