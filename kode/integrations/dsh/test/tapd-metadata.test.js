import test from 'node:test'
import assert from 'node:assert/strict'
import { createKodeTapdBridge } from '../src/tapd-public.js'
import { metadataHandler } from '../src/tapd-metadata.js'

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
