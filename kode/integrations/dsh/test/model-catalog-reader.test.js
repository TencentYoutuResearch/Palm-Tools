import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelCatalogReader } from '../packages/transport/model-catalog.js'
const path = '/api/session/modelCatalog'
const request = (rpcId, signal) => ({ method: 'POST', signal, body: JSON.stringify({ type: 'client-request', method: 'session/modelCatalog', rpcId, payload: { args: {} } }) })
const response = rpcId => new Response(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value: { groups: [] } } }))
test('concurrent identical native model catalog calls use one connection and preserve RPC identities', async () => {
  const read = createModelCatalogReader(), gate = Promise.withResolvers()
  let calls = 0
  const send = async (_, init) => { calls++; await gate.promise; return response(JSON.parse(init.body).rpcId) }
  const a = read(path, request('one'), 'local', send), b = read(path, request('two'), 'local', send), c = read(path, request('three'), 'ssh', send)
  await Promise.resolve(); assert.equal(calls, 2)
  gate.resolve()
  assert.deepEqual(await Promise.all([a,b,c].map(async p => (await (await p).json()).rpcId)), ['one','two','three'])
  await read(path, request('new'), 'local', send); assert.equal(calls, 3, 'not a stale cache')
})
test('one discarded caller does not cancel another catalog reader', async () => {
  const read = createModelCatalogReader(), gate = Promise.withResolvers(), stop = new AbortController()
  let signal
  const send = async (_, init) => { signal = init.signal; await gate.promise; return response(JSON.parse(init.body).rpcId) }
  const a = read(path, request('one', stop.signal), 'local', send), b = read(path, request('two'), 'local', send)
  await Promise.resolve(); stop.abort(); await assert.rejects(a, {name:'AbortError'}); assert.equal(signal.aborted, false)
  gate.resolve(); assert.equal((await (await b).json()).rpcId, 'two')
})
