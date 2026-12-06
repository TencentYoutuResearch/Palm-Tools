import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelUsageHistory } from '../src/lib/model_usage_history.ts'

test('all-period history is cached for the day and concurrent scans coalesce', async () => {
  let day = 'day-one'
  let scans = 0
  let snapshot = 0
  const history = createModelUsageHistory(async () => ++scans, (value) => { snapshot = value }, () => day)
  assert.equal(history.needsRefresh(), true)
  const first = history.load()
  assert.equal(history.load(), first)
  assert.equal(await first, 1)
  assert.equal(snapshot, 1)
  assert.equal(history.needsRefresh(), false)
  assert.equal(history.needsRefresh(true), true)
  await history.load()
  assert.equal(scans, 2)
  day = 'day-two'
  assert.equal(history.needsRefresh(), true)
  await history.load()
  assert.equal(snapshot, 3)
})

test('failed scans do not mark the day fresh and can be retried', async () => {
  let scans = 0
  const history = createModelUsageHistory(async () => {
    if (++scans === 1) throw new Error('offline')
    return scans
  }, () => {}, () => 'day')
  await assert.rejects(history.load(), /offline/)
  assert.equal(history.needsRefresh(), true)
  assert.equal(await history.load(), 2)
  assert.equal(history.needsRefresh(), false)
})
