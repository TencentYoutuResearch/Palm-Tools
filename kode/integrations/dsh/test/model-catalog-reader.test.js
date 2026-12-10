import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelCatalogReader } from '../packages/transport/model-catalog.js'
const path = '/api/models/catalog'
const request = (rpcId, signal, method = 'models/catalog') => ({ method: 'POST', signal, body: JSON.stringify({ type: 'client-request', method, rpcId, payload: { args: {} } }) })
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
  await read('/api/session/modelCatalog', request('legacy', undefined, 'session/modelCatalog'), 'ssh', send); assert.equal(calls, 4)
})
test('one discarded caller does not cancel another catalog reader', async () => {
  const read = createModelCatalogReader(), gate = Promise.withResolvers(), stop = new AbortController()
  let signal
  const send = async (_, init) => { signal = init.signal; await gate.promise; return response(JSON.parse(init.body).rpcId) }
  const a = read(path, request('one', stop.signal), 'local', send), b = read(path, request('two'), 'local', send)
  await Promise.resolve(); stop.abort(); await assert.rejects(a, {name:'AbortError'}); assert.equal(signal.aborted, false)
  gate.resolve(); assert.equal((await (await b).json()).rpcId, 'two')
})
test('concurrent identical commands/list and skills/list bursts coalesce per session payload', async () => {
  const read = createModelCatalogReader(), gate = Promise.withResolvers()
  let calls = 0
  const send = async (_, init) => { calls++; await gate.promise; return response(JSON.parse(init.body).rpcId) }
  const reqFor = (method, rpcId, sessionId) => ({ method: 'POST', body: JSON.stringify({ type: 'client-request', method, rpcId, payload: { args: { agentId: sessionId } } }) })
  const c1 = read('/api/commands/list', reqFor('commands/list', 'cmd-1', 's1'), 'local', send)
  const c2 = read('/api/commands/list', reqFor('commands/list', 'cmd-2', 's1'), 'local', send)
  const c3 = read('/api/commands/list', reqFor('commands/list', 'cmd-3', 's2'), 'local', send)
  const k1 = read('/api/skills/list', reqFor('skills/list', 'sk-1', 's1'), 'local', send)
  const k2 = read('/api/skills/list', reqFor('skills/list', 'sk-2', 's1'), 'local', send)
  await Promise.resolve()
  assert.equal(calls, 3, 'same-session commands/list and skills/list share one in-flight call each')
  gate.resolve()
  assert.deepEqual(await Promise.all([c1, c2, c3, k1, k2].map(async p => (await (await p).json()).rpcId)), ['cmd-1', 'cmd-2', 'cmd-3', 'sk-1', 'sk-2'])
})
