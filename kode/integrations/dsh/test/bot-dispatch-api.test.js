import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBotDispatch, registerBotDispatchApi } from '../src/bot-dispatch-api.js'

function serve() {
  let registered, principalKind = 'owner'
  const calls = []
  const backend = { request: async (...args) => { calls.push(args); return { ok: true } } }
  registerBotDispatchApi({
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { registered = route; return () => {} } },
  }, backend)
  const request = async (method, body) => {
    const res = { statusCode: 0, writeHead(status) { this.statusCode = status }, end(text) { this.body = JSON.parse(text) } }
    const req = { method, async *[Symbol.asyncIterator]() { if (body !== undefined) yield JSON.stringify(body) } }
    await registered.handler(req, res)
    return res
  }
  return { request, calls, setPrincipal: kind => { principalKind = kind } }
}

const chip = '<kode-ref kind="bot" name="GameMaster" id="bot_6b245656e5e34c1b" node="Mac-Studio" node_id="7f9056bb-8bdc-418a-b374-eec52bfbbd74" transport="cloud" session="10" backend="codex" />'

test('only remote bot mentions with a task become dispatches', () => {
  const parsed = parseBotDispatch(`${chip} 帮我分析下这个 bug`)
  assert.equal(parsed.content, '帮我分析下这个 bug')
  assert.equal(parsed.target.name, 'GameMaster')
  assert.equal(parsed.target.nodeId, '7f9056bb-8bdc-418a-b374-eec52bfbbd74')
  assert.equal(parsed.target.session, '10')
  assert.equal(parseBotDispatch(`${chip}   `), null, 'no task text')
  assert.equal(parseBotDispatch(chip.replace('node="Mac-Studio"', 'node="local"') + ' hi'), null, 'local bot stays local')
  assert.equal(parseBotDispatch(chip.replace(' session="10"', '') + ' hi'), null, 'no target session')
  assert.equal(parseBotDispatch('看一下 <kode-ref kind="node" name="Mac-Studio" node_id="x" /> 的状态'), null, 'node references are not bots')
})

test('the dispatch API sends input to the remote node session and reports the result', async () => {
  const { request, calls, setPrincipal } = serve()
  const res = await request('POST', { text: `${chip} 帮我分析下这个 bug` })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.target.name, 'GameMaster')
  assert.deepEqual(calls[0], ['POST', '/api/v1/nodes/7f9056bb-8bdc-418a-b374-eec52bfbbd74/sessions/10/input', { text: '帮我分析下这个 bug' }, undefined])
  assert.equal((await request('POST', { text: '普通消息' })).statusCode, 400)
  assert.equal((await request('GET')).statusCode, 405)
  setPrincipal('guest')
  assert.equal((await request('POST', { text: `${chip} hi` })).statusCode, 403)
})
