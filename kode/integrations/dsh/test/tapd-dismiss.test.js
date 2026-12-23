import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { initialTapd, reduceTapd } from '../src/tapd-activity.js'
import { tapdDismissHandler } from '../src/tapd-dismiss.js'

test('owner dismissal persists a Kode record and retries historical removals', async () => {
  const url = 'https://www.tapd.cn/70139249/bugtrace/bugs/view?bug_id=167745959'
  const alias = 'https://tapd.woa.com/70139249/bug_view?id=167745959'
  const session = {}
  const records = []
  let state = { ...initialTapd(), links: [{ url, devices: [] }] }
  let flushes = 0
  const handler = tapdDismissHandler({
    sessions: { get: id => id === 's' ? session : undefined, flush: async () => { flushes++ } },
    stateOf: () => state,
    admit: req => ({ peer: { principal: { kind: req.owner ? 'owner' : 'guest' } } }),
    append(target, type, data) {
      assert.equal(target, session)
      records.push({ type, data })
      state = reduceTapd(state, { type, data })
    },
  })
  async function request(value, owner = true) {
    let status, body
    const req = Object.assign(Readable.from([JSON.stringify({ sessionId: 's', url: value })]), {
      owner, method: 'POST', headers: { 'content-type': 'application/json' },
    })
    await handler(req, { writeHead: code => { status = code }, end: data => { body = JSON.parse(data) } })
    return { status, body }
  }
  assert.equal((await request(url, false)).status, 403)
  assert.equal((await request('https://example.test/')).status, 400)
  const removed = { status: 200, body: { removed: true } }
  assert.deepEqual(await request(alias), removed)
  assert.deepEqual(await request(url), removed)
  assert.deepEqual(records, [{ type: 'plugin:kode/tapd-dismiss', data: { url } }])
  state = reduceTapd(initialTapd(), { type: 'plugin:palm-device/tapd-dismiss', data: { url } })
  assert.deepEqual(await request(alias), removed)
  assert.equal(flushes, 3)

  // Historical workspace/id dismissed entry in state still satisfies retry without 404
  state = { ...initialTapd(), dismissed: ['70139249/167745959'], links: [] }
  assert.deepEqual(await request(alias), removed)
  assert.equal(flushes, 4)

  // Dismissing bug 123 does not hide or short-circuit story 123 in the same workspace
  const bug123 = 'https://tapd.woa.com/70139249/bug/detail/123'
  const story123 = 'https://tapd.woa.com/70139249/story/detail/123'
  state = { ...initialTapd(), links: [{ url: bug123, devices: [] }, { url: story123, devices: [] }] }
  assert.deepEqual(await request(bug123), removed)
  assert.deepEqual(state.links.map(item => item.url), [story123])
  assert.deepEqual(state.dismissed, ['70139249/bug/123'])
  assert.deepEqual(await request(story123), removed)
  assert.deepEqual(state.links, [])
  assert.deepEqual(state.dismissed, ['70139249/bug/123', '70139249/story/123'])
})
