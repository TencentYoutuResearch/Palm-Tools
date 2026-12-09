import test from 'node:test'
import assert from 'node:assert/strict'
import { readSessionList } from '../src/session-list-read.js'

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
