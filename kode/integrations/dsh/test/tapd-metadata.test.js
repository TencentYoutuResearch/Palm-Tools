import test from 'node:test'
import assert from 'node:assert/strict'
import { createKodeTapdBridge } from '../src/tapd-public.js'
import { createTapdQueryClient, matchTapdId, metadataHandler } from '../src/tapd-metadata.js'

const ref = { workspace: '70139249', type: 'story', id: '166985719' }
const key = '70139249/story/166985719'
const url = 'https://tapd.woa.com/70139249/story_view?id=166985719'
const payload = { data: [{ Story: { id: '1070139249166985719', name: 'Story title', status: 'status_4', v_status: '已上线' } }] }

test('bridge queries visible story status and matches a full response ID to the short reference', async () => {
  const bridge = createKodeTapdBridge({
    status: async () => ({ ready: true }),
    async executeTool({ tool_name, tool_args }) {
      assert.equal(tool_name, 'stories_get')
      assert.deepEqual(tool_args, { workspace_id: ref.workspace, id: ref.id, fields: 'id,name,status,v_status', with_v_status: '1', limit: 1 })
      return payload
    },
  }, { codex: () => assert.fail('direct bridge should win') })
  assert.deepEqual(await bridge.lookupMetadata([ref]), { metadata: { [key]: { title: 'Story title', status: '已上线' } } })
})

test('Codex fallback tries the hub then injects the default TAPD OAuth server config', async () => {
  const bridge = createKodeTapdBridge({
    status: async () => ({ ready: false }),
    executeTool: () => assert.fail('bridge has no configured access'),
  }, {
    hub: { async *reviewCodexServers({ server }) {
      assert.equal(server, 'tapd_taihu')
      yield { tapd_taihu: { command: 'test-mcp' } }
    } },
    codex: (servers, signal, run) => run(args => {
      assert.equal(args.tool_name, 'stories_get')
      assert.equal(signal.aborted, false)
      if (servers.tapd_taihu.command) return { isError: true }
      assert.deepEqual(servers, { tapd_taihu: { url: 'https://mcpgw.knot.woa.com/tapd/', http_headers: {} } })
      return { structuredContent: payload }
    }),
  })
  assert.equal((await bridge.lookupMetadata([ref])).metadata[key].status, '已上线')
})

test('metadata HTTP validates access, coalesces refresh, and applies success and failure TTLs', async () => {
  let requests = 0, now = 0, fail = false
  const handle = metadataHandler({
    sessions: new Map([['s', {}]]), stateOf: () => ({ links: [{ url }] }),
    admit: req => ({ peer: { principal: { kind: req.owner ? 'owner' : 'guest' } } }),
    now: () => now,
    async lookup(refs) {
      requests++
      assert.equal(refs[0].url, url)
      if (fail) throw new Error('unavailable')
      return { [key]: { title: 'Story title' } }
    },
  })
  async function request(query = 'sessionId=s', owner = true, method = 'GET') {
    let status, rows
    await handle({ owner, method, url: '/api/kode/tapd-metadata?' + query }, {
      writeHead: code => { status = code }, end: body => { rows = JSON.parse(body).rows },
    })
    return { status, rows }
  }
  assert.deepEqual(await request('sessionId=s', false), { status: 403, rows: [] })
  assert.deepEqual(await request('sessionId=s', true, 'POST'), { status: 405, rows: [] })
  assert.deepEqual(await request(''), { status: 400, rows: [] })
  assert.deepEqual(await request('sessionId=missing'), { status: 404, rows: [] })
  const success = { status: 200, rows: [{ url, title: 'Story title' }] }
  assert.deepEqual(await Promise.all([request(), request('sessionId=s&refresh=1')]), [success, success])
  assert.equal(requests, 1)
  now = 119999
  assert.deepEqual(await request(), success)
  assert.equal(requests, 1)
  fail = true
  assert.deepEqual(await request('sessionId=s&refresh=1'), { status: 200, rows: [] })
  now += 14999
  await request()
  assert.equal(requests, 2)
  now++
  fail = false
  assert.deepEqual(await request(), success)
  assert.equal(requests, 3)
})

test('refresh=1 bypasses the 120s metadata cache immediately and forwards refresh flag to lookup', async () => {
  let calls = 0
  const refreshFlags = []
  let currentStatus = '开发中'
  const handle = metadataHandler({
    sessions: new Map([['s', {}]]),
    stateOf: () => ({ links: [{ url }] }),
    admit: () => ({ peer: { principal: { kind: 'owner' } } }),
    now: () => 1_000,
    async lookup(_refs, options) {
      calls++
      refreshFlags.push(Boolean(options?.refresh))
      return { [key]: { title: 'Story title', status: currentStatus } }
    },
  })
  async function request(query = 'sessionId=s') {
    let rows
    await handle({ method: 'GET', url: '/api/kode/tapd-metadata?' + query }, {
      writeHead() {},
      end: body => { rows = JSON.parse(body).rows },
    })
    return rows
  }
  assert.deepEqual(await request(), [{ url, title: 'Story title', status: '开发中' }])
  currentStatus = '已上线'
  // Without refresh=1 within 120s TTL: serves cached status
  assert.deepEqual(await request(), [{ url, title: 'Story title', status: '开发中' }])
  assert.equal(calls, 1)
  // With refresh=1 within 120s TTL: bypasses cache and returns updated status
  assert.deepEqual(await request('sessionId=s&refresh=1'), [{ url, title: 'Story title', status: '已上线' }])
  assert.equal(calls, 2)
  assert.deepEqual(refreshFlags, [false, true])
})

test('matchTapdId enforces canonical workspace+shortId rules and rejects suffix collisions or ambiguity', () => {
  const ws = '70139249'
  // 123 never mis-matches ...0099123
  const only99123 = new Map([['11701392490099123', { title: 'Ticket 99123' }]])
  assert.equal(matchTapdId(only99123, '123', ws), undefined)
  assert.deepEqual(matchTapdId(only99123, '99123', ws), { title: 'Ticket 99123' })

  // Both ...0000123 and ...0099123 present: 123 hits ...0000123, never ...0099123
  const both = new Map([
    ['11701392490000123', { title: 'Ticket 123' }],
    ['11701392490099123', { title: 'Ticket 99123' }],
  ])
  assert.deepEqual(matchTapdId(both, '123', ws), { title: 'Ticket 123' })
  assert.deepEqual(matchTapdId(both, '99123', ws), { title: 'Ticket 99123' })

  // Foreign workspace long ID or invalid prefix never matches
  const foreign = new Map([
    ['11999999990000123', { title: 'Other WS' }],
    ['12701392490000123', { title: 'Bad Prefix' }],
  ])
  assert.equal(matchTapdId(foreign, '123', ws), undefined)

  // Ambiguous duplicate canonical candidates miss instead of mis-matching
  const ambiguous = new Map([
    ['10701392490000123', { title: 'Candidate A' }],
    ['11701392490000123', { title: 'Candidate B' }],
  ])
  assert.equal(matchTapdId(ambiguous, '123', ws), undefined)
})

test('createTapdQueryClient aborts direct TapdBridge signal on directTimeoutMs before falling back', async () => {
  let receivedSignal
  const query = createTapdQueryClient({
    directTimeoutMs: 25,
    tapd: {
      status: async () => ({ ready: true }),
      executeTool(_args, signal) {
        receivedSignal = signal
        return new Promise(() => {})
      },
    },
    codex: async () => ({ data: [{ Story: { id: '1070139249166985719', name: 'Fallback' } }] }),
  })
  const result = await query({ tool_name: 'stories_get', tool_args: { workspace_id: '70139249', id: '166985719' } })
  assert.ok(receivedSignal, 'direct signal passed to tapd.executeTool')
  assert.equal(receivedSignal.aborted, true, 'direct signal aborted on timeout')
  assert.equal(result.data[0].Story.name, 'Fallback')
})
