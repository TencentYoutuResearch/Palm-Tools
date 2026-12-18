import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { hostBridge } from '../src/lib/host_bridge.ts'

// Vite normally resolves the extensionless imports within src/lib.
const lib = new URL('../src/lib/', import.meta.url).href
const hook = registerHooks({
  resolve(name, context, next) {
    const local = context.parentURL?.startsWith(lib) && name.startsWith('./') && !name.endsWith('.ts')
    return next(local ? name + '.ts' : name, context)
  },
})
const { startEventSubscriptions, startSharedSessionPolling, stopEventSubscriptions } =
  await import('../src/lib/sessions.ts').finally(() => hook.deregister())

test('a failed boot rolls back every listener, shares retries and defers polling until mode selection', async (t) => {
  t.after(stopEventSubscriptions)
  const live = new Set<string>()
  let fail = true
  t.mock.method(hostBridge(), 'listen', async (event: string) => {
    if (fail && event === 'session-exited') throw new Error('bridge unavailable')
    assert.ok(!live.has(event), `duplicate listener for ${event}`)
    live.add(event)
    return () => live.delete(event)
  })
  const timer = t.mock.method(globalThis, 'setInterval', () => 0)
  const clear = t.mock.method(globalThis, 'clearInterval', () => {})
  Object.assign(globalThis, {
    window: Object.assign(new EventTarget(), { setInterval, clearInterval }),
    document: Object.assign(new EventTarget(), { hidden: false, documentElement: { hasAttribute: () => false } }),
  })
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  })
  const first = startEventSubscriptions()
  assert.equal(startEventSubscriptions(), first)
  await assert.rejects(first, /bridge unavailable/)
  assert.equal(live.size, 0)

  fail = false
  await Promise.all([startEventSubscriptions(), startEventSubscriptions()])
  await startEventSubscriptions()
  assert.equal(live.size, 9)
  assert.equal(timer.mock.callCount(), 0)
  startSharedSessionPolling()
  startSharedSessionPolling()
  assert.equal(timer.mock.callCount(), 1)
  stopEventSubscriptions()
  assert.equal(clear.mock.callCount(), 1)
  assert.equal(live.size, 0)
})

test('stopping mid-registration releases the late listener without cancelling the next boot', async (t) => {
  t.after(stopEventSubscriptions)
  const pending = Promise.withResolvers<() => void>()
  const late = t.mock.fn()
  let registrations = 0
  t.mock.method(hostBridge(), 'listen', async () => ++registrations === 1 ? pending.promise : () => {})
  const stopped = startEventSubscriptions()
  stopEventSubscriptions()
  const retry = startEventSubscriptions()
  await retry
  pending.resolve(late)
  await assert.rejects(stopped, { name: 'AbortError' })
  assert.equal(late.mock.callCount(), 1)
  assert.equal(startEventSubscriptions(), retry)
})
