import test from 'node:test'
import assert from 'node:assert/strict'
import { LEGACY_PEER_NOTICE, parseBotDispatch, registerBotDispatchApi } from '../src/bot-dispatch-api.js'

const chip = '<kode-ref kind="bot" name="GameMaster" id="bot_6b245656e5e34c1b" node="Mac-Studio" node_id="7f9056bb-8bdc-418a-b374-eec52bfbbd74" transport="cloud" session="10" msession="kode:codex:019a-thread" backend="codex" />'
const NODE = '7f9056bb-8bdc-418a-b374-eec52bfbbd74'

function serve(nodes) {
  let registered, principalKind = 'owner'
  const calls = []
  const backend = {
    request: async (...args) => { calls.push(['request', ...args]); return { ok: true } },
    call: async (path, body) => {
      calls.push(['call', path, body])
      if (path.endsWith('/cancellation')) return body ? { state: 'requested' } : { cancellation: { state: 'queued_removed' } }
      if (path === '/api/v1/nodes') return { nodes }
      if (path === `/api/v1/nodes/${NODE}/sessions`) return { sessions: [{ id: 10, messaging_session_id: 'kode:codex:listed' }] }
      if (path === '/api/v1/messaging/messages') return { id: 'msg-1', status: 'queued' }
      if (path.startsWith('/api/v1/messaging/messages/msg-1/progress')) return { id: 'msg-1', state: 'delivered', status: 'received' }
      return { ok: true }
    },
  }
  registerBotDispatchApi({
    connection: { admit: () => ({ peer: { principal: { kind: principalKind } } }) },
    webServer: { register: route => { registered = route; return () => {} } },
  }, backend, id => id === 'sender' ? backend : null)
  const request = async (method, body, url = '/api/kode/dispatch') => {
    const res = { statusCode: 0, writeHead(status) { this.statusCode = status }, end(text) { this.body = JSON.parse(text) } }
    const req = { method, url, async *[Symbol.asyncIterator]() { if (body !== undefined) yield JSON.stringify(body) } }
    await registered.handler(req, res)
    return res
  }
  return { request, calls, route: () => registered, setPrincipal: kind => { principalKind = kind } }
}

const cloudNode = { node_id: NODE, is_local: false, preferred_transport: 'cloud', messaging_node_id: NODE }

test('only remote bot mentions with a task become dispatches', () => {
  const parsed = parseBotDispatch(`${chip} 帮我分析下这个 bug`)
  assert.equal(parsed.content, '帮我分析下这个 bug')
  assert.equal(parsed.target.name, 'GameMaster')
  assert.equal(parsed.target.nodeId, NODE)
  assert.equal(parsed.target.session, '10')
  assert.equal(parsed.target.messagingSession, 'kode:codex:019a-thread')
  assert.equal(parseBotDispatch(`${chip}   `), null, 'no task text')
  assert.equal(parseBotDispatch(chip.replace('node="Mac-Studio"', 'node="local"') + ' hi'), null, 'local bot stays local')
  assert.equal(parseBotDispatch(chip.replace(' session="10"', '') + ' hi'), null, 'no target session')
  assert.equal(parseBotDispatch('看一下 <kode-ref kind="node" name="Mac-Studio" node_id="x" /> 的状态'), null, 'node references are not bots')
})

test('a dispatch is a session message the remote can answer with in_reply_to', async () => {
  const { request, calls, route, setPrincipal } = serve([{ node_id: 'local-1', is_local: true, messaging_node_id: 'local-1' }, cloudNode])
  assert.equal(route().kind, 'prefix')
  const res = await request('POST', { text: `${chip} 帮我分析下这个 bug`, source_session: 'session-1' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.transport, 'messaging')
  assert.equal(res.body.reply_contract, true)
  assert.equal(res.body.message_id, 'msg-1')
  assert.equal(res.body.state, 'queued')
  const sent = calls.find(row => row[1] === '/api/v1/messaging/messages')
  assert.deepEqual(sent[2].target, { node_id: NODE, session_id: 'kode:codex:019a-thread' })
  assert.equal(sent[2].source, 'session-1')
  assert.equal(sent[2].content, '帮我分析下这个 bug')
  assert.equal(sent[2].title, '派发给 Mac-Studio / GameMaster')
  assert.match(sent[2].idempotency_key, /^dispatch\./)
  assert.ok(!calls.some(row => row[0] === 'request'), 'no plain input when a messaging route exists')
  assert.ok(!calls.some(row => String(row[1]).endsWith('/history')), 'the remote transcript is never polled')
  assert.ok(!JSON.stringify(calls).includes('kode:notice:'), 'no forged notice identity')

  const progress = await request('GET', undefined, '/api/kode/dispatch/progress?id=msg-1&seen=queued')
  assert.equal(progress.statusCode, 200)
  assert.equal(progress.body.state, 'delivered')
  assert.ok(calls.some(row => row[1] === '/api/v1/messaging/messages/msg-1/progress?wait=20&seen=queued'))
  assert.equal((await request('GET', undefined, '/api/kode/dispatch/progress?id=../x')).statusCode, 400)

  assert.equal((await request('POST', { text: '普通消息', source_session: 'session-1' })).statusCode, 400)
  assert.equal((await request('GET')).statusCode, 405)
  setPrincipal('guest')
  assert.equal((await request('POST', { text: `${chip} hi`, source_session: 'session-1' })).statusCode, 403)
})

test('a chip without msession resolves the remote session from the node listing', async () => {
  const { request, calls } = serve([cloudNode])
  const res = await request('POST', { text: `${chip.replace(' msession="kode:codex:019a-thread"', '')} 跑一下`, source_session: 'session-1' })
  assert.equal(res.body.transport, 'messaging')
  const sent = calls.find(row => row[1] === '/api/v1/messaging/messages')
  assert.equal(sent[2].target.session_id, 'kode:codex:listed')
})

test('an older remote Kode receives plain input and the caller is told no report can return', async () => {
  const { request, calls } = serve([{ node_id: NODE, is_local: false, preferred_transport: 'cloud' }])
  const res = await request('POST', { text: `${chip} 走查一下 UI`, source_session: 'session-1' })
  assert.equal(res.statusCode, 200)
  assert.equal(res.body.degraded, true)
  assert.equal(res.body.reply_contract, false)
  assert.equal(res.body.notice, LEGACY_PEER_NOTICE)
  assert.equal(LEGACY_PEER_NOTICE, '对方 Kode 版本过旧，无法自动回报')
  const delivered = calls.find(row => row[0] === 'request')
  assert.equal(delivered[2], `/api/v1/nodes/${NODE}/sessions/10/input`)
  assert.match(delivered[3].text, /走查一下 UI/)
  assert.doesNotMatch(delivered[3].text, /in_reply_to/, 'no reply contract the remote cannot honor')
  assert.ok(!calls.some(row => row[1] === '/api/v1/messaging/messages'))
})

test('withdrawal requires an owner and a sender client and shares the MCP cancellation endpoint', async () => {
  const { request, calls, setPrincipal } = serve([])
  const path = '/api/kode/dispatch/cancellation'
  const body = { source_session: 'sender', message_id: 'msg-1', request: true }
  assert.equal((await request('POST', { ...body, source_session: 'unknown' }, path)).statusCode, 403)
  assert.deepEqual((await request('POST', body, path)).body, { state: 'requested' })
  assert.deepEqual(calls, [['call', '/api/v1/messaging/messages/msg-1/cancellation', {}]])
  setPrincipal('guest')
  assert.equal((await request('POST', body, path)).statusCode, 403)
  assert.equal(calls.length, 1)
})

test('withdrawal status reads the persisted result without requesting cancellation again', async () => {
  const { request, calls } = serve([])
  const body = { source_session: 'sender', message_id: 'msg-1', request: false }
  const result = await request('POST', body, '/api/kode/dispatch/cancellation')
  assert.deepEqual(result.body, { state: 'queued_removed' })
  assert.deepEqual(calls, [['call', '/api/v1/messaging/messages/msg-1/cancellation', undefined]])
})
