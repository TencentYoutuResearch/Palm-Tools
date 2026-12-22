import test from 'node:test'
import assert from 'node:assert/strict'
import { installSessionListCache, invalidateSessionList, readSessionList } from '../src/session-list-read.js'

test('startup index consumers share an in-flight read, not a stale cache', async () => {
  let calls = 0, resolve
  const controller = { list: async () => { calls++; return new Promise(r => { resolve = r }) } }
  const a = readSessionList(controller), b = readSessionList(controller), c = readSessionList(controller)
  await Promise.resolve()
  assert.equal(calls, 1)
  resolve({ items: [{ sessionId: 'first' }] })
  assert.deepEqual(await Promise.all([a,b,c]), Array(3).fill({ items: [{ sessionId: 'first' }] }))
  const next = readSessionList(controller)
  await Promise.resolve()
  assert.equal(calls, 2)
  resolve({ items: [] })
  assert.deepEqual(await next, { items: [] })
})

test('one canceled caller does not cancel another reader', async () => {
  let resolve, underlying
  const controller = { list: async (_, signal) => { underlying = signal; return new Promise(r => { resolve = r }) } }
  const stop = new AbortController()
  const a = readSessionList(controller, stop.signal), b = readSessionList(controller)
  await Promise.resolve()
  stop.abort(new Error('caller canceled'))
  await assert.rejects(a, /caller canceled/)
  assert.equal(underlying.aborted, false)
  resolve({ items: [] })
  assert.deepEqual(await b, { items: [] })
})

test('contextual proxies of the same mounted owner controller share cold reads', async () => {
  const { symbols } = await import('@deepseek-ai/cordis')
  let calls = 0, release
  const original = { list: async () => { calls++; return new Promise(r => { release = r }) } }
  const proxy = () => ({ [symbols.original]: original, list: (...args) => original.list(...args) })
  const a=readSessionList(proxy()), b=readSessionList(proxy())
  await Promise.resolve()
  assert.equal(calls,1)
  release({items:[]}); await Promise.all([a,b])
})

test('installSessionListCache reuses warm snapshots for POST /api/session/list and honours invalidation', async () => {
  let scans = 0
  const state = {
    async list() {
      scans += 1
      return [
        { sessionId: 's1', hidden: false },
        { sessionId: 's2', hidden: true },
      ]
    },
  }
  const controller = {
    listState: state,
    ctx: { remoteAccess: { allows: (peer, item) => peer?.role === 'owner' || !item.hidden } },
    async list(peer) {
      const items = await this.listState.list()
      return { items: items.filter(item => this.ctx.remoteAccess.allows(peer, item)) }
    },
  }

  const dispose = installSessionListCache(controller, { maxAgeMs: 5000 })
  try {
    // First read via readSessionList warms the cache.
    const first = await readSessionList(controller, undefined, { source: 'runtime:startup' })
    assert.equal(first.items.length, 2)
    assert.equal(scans, 1)

    // Subsequent controller.list() calls (as in POST /api/session/list) reuse
    // the warm snapshot while keeping per-caller remoteAccess filtering intact.
    const ownerView = await controller.list({ role: 'owner' })
    const guestView = await controller.list({ role: 'guest' })
    assert.equal(ownerView.items.length, 2)
    assert.equal(guestView.items.length, 1)
    assert.equal(guestView.items[0].sessionId, 's1')
    assert.equal(scans, 1, 'warm listState snapshot should be reused without rescanning')

    // Invalidating clears the snapshot so the next read rescans.
    invalidateSessionList(controller)
    const afterInvalidate = await controller.list({ role: 'owner' })
    assert.equal(afterInvalidate.items.length, 2)
    assert.equal(scans, 2)
  } finally {
    dispose()
  }
})
