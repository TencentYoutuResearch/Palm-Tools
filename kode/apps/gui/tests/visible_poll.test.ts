import test from 'node:test'
import assert from 'node:assert/strict'
import { visiblePoll } from '../src/lib/visible_poll.ts'

test('native cover and hidden document independently suspend polling, then refresh once', () => {
  let covered = true, calls = 0
  const timers = new Set<number>()
  const document = Object.assign(new EventTarget(), {
    hidden: false, documentElement: { hasAttribute: () => covered },
  })
  const window = Object.assign(new EventTarget(), {
    setInterval() { assert.equal(timers.size, 0); timers.add(1); return 1 },
    clearInterval(id: number) { timers.delete(id) },
  })
  Object.assign(globalThis, { window, document })
  const stop = visiblePoll(() => calls++, 2000, false)
  assert.equal(timers.size, 0)
  covered = false
  window.dispatchEvent(new Event('kode-coverage'))
  assert.equal(calls, 1)
  document.hidden = true
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(timers.size, 0)
  covered = true
  document.hidden = false
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls, 1)
  covered = false
  window.dispatchEvent(new Event('kode-coverage'))
  assert.equal(calls, 2)
  stop()
  window.dispatchEvent(new Event('kode-coverage'))
  assert.equal(timers.size, 0)
})
