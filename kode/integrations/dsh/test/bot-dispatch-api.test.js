import test from 'node:test'
import assert from 'node:assert/strict'
import { parseBotDispatch, registerBotDispatchApi } from '../src/bot-dispatch-api.js'

function serve() {
  let registered, principalKind = 'owner'
  const calls = []
  const backend = {
    request: async (...args) => { calls.push(args); return { ok: true } },
    call: async (path, body) => {
      calls.push(['call', path, body])
      return path === '/api/v1/nodes' ? { nodes: [{ is_local: true, node_id: 'local-1' }] } : { ok: true }
    },
  }
  registerBotDispatchApi({
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { registered = route; return () => {} } },
  }, backend, { timer: async () => {}, deadline: 0 })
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
  const res = await request('POST', { text: `${chip} 帮我分析下这个 bug`, source_session: 'session-1' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.ok, true)
  assert.equal(res.body.target.name, 'GameMaster')
  const delivered = calls.find(row => row[0] === 'POST' && row[1].endsWith('/sessions/10/input'))
  assert.ok(delivered)
  assert.equal(delivered[1], '/api/v1/nodes/7f9056bb-8bdc-418a-b374-eec52bfbbd74/sessions/10/input')
  assert.match(delivered[2].text, /帮我分析下这个 bug/)
  assert.equal((await request('POST', { text: '普通消息', source_session: 'session-1' })).statusCode, 400)
  assert.equal((await request('GET')).statusCode, 405)
  setPrincipal('guest')
  assert.equal((await request('POST', { text: `${chip} hi`, source_session: 'session-1' })).statusCode, 403)
})

test('the dispatch envelope carries a Kode reply contract and the answer is relayed back', async () => {
  const { dispatchEnvelope, finalAssistantText, registerBotDispatchApi } = await import('../src/bot-dispatch-api.js')
  const { relayPattern } = await import('../src/relay-pattern.js')
  const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const envelope = dispatchEnvelope({ messageId: id, sourceNode: 'local-1', sourceSession: 'session-1', title: '派发给 X', content: '走查一下 UI' })
  const match = relayPattern.exec(envelope)
  assert.ok(match, 'the remote transcript recognizes the relay envelope')
  assert.equal(match[1], id)
  assert.equal(match[6], id)
  assert.equal(finalAssistantText([{ ts: 1, payload: { role: 'assistant', text: '短' } }], 0), null)
  assert.equal(finalAssistantText([
    { ts: 10, payload: { role: 'assistant', streaming: true, text: '正在处理很长很长的一段文字' } },
    { ts: 20, payload: { role: 'assistant', text: '走查结论：有 6 处细节需要修' } },
  ], 5), '走查结论：有 6 处细节需要修')

  const calls = []
  let registered
  const backend = {
    async call(path, body) {
      calls.push(['call', path, body])
      if (path === '/api/v1/nodes') return { nodes: [{ is_local: true, node_id: 'local-1' }] }
      if (path.endsWith('/history')) return { events: [{ ts: Date.now() + 1000, payload: { role: 'assistant', text: '走查结论：有 6 处细节需要修' } }] }
      return { ok: true }
    },
    async request(...args) { calls.push(['request', ...args]); return { ok: true } },
  }
  registerBotDispatchApi({
    connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    webServer: { register: route => { registered = route; return () => {} } },
  }, backend, { timer: async () => {}, deadline: 1 })
  const res = { statusCode: 0, writeHead(status) { this.statusCode = status }, end(text) { this.body = JSON.parse(text) } }
  const req = { method: 'POST', async *[Symbol.asyncIterator]() { yield JSON.stringify({ text: `${chip} 走查一下 UI`, source_session: 'session-1' }) } }
  await registered.handler(req, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.reply_contract, true)
  const delivered = calls.find(row => row[0] === 'request' && row[2].endsWith('/input'))
  assert.ok(delivered)
  assert.match(delivered[3].text, new RegExp(`in_reply_to=${res.body.message_id}`))
  await new Promise(resolve => setTimeout(resolve, 30))
  const reply = calls.find(row => row[0] === 'call' && row[1] === '/api/v1/messaging/messages')
  assert.ok(reply, 'the remote answer is relayed into the requesting conversation')
  assert.deepEqual(reply[2].target, { node_id: 'local-1', session_id: 'session-1' })
  assert.match(reply[2].content, /6 处细节/)
})
