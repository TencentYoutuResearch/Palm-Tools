import assert from 'node:assert/strict'
import test from 'node:test'

import { createDiagLogger, errorText, formatDetail } from '../src/lib/diag_log.ts'

test('detail keeps short values readable and cuts long ones', () => {
  assert.equal(formatDetail(undefined), '')
  assert.equal(formatDetail({ skipped: undefined, gone: null, empty: '' }), '')
  assert.equal(formatDetail({ to: 'view', count: 3, announce: true }), 'to=view count=3 announce=true')
  // Whitespace would blur where one pair ends, so those values are quoted.
  assert.equal(formatDetail({ error: 'did not come online' }), 'error="did not come online"')
  assert.equal(formatDetail({ list: [{ id: 1 }, { id: 2 }] }), 'list=[{"id":1},{"id":2}]')
  const cut = formatDetail({ text: 'x'.repeat(400) })
  assert.ok(cut.endsWith('…') && cut.length < 330, cut)
})

test('errors become one readable line whatever they are', () => {
  assert.equal(errorText(new Error('no runtime')), 'no runtime')
  assert.equal(errorText(new RangeError()), 'RangeError')
  assert.equal(errorText('plain'), 'plain')
  assert.equal(errorText({ code: 42 }), '{"code":42}')
  assert.equal(errorText(undefined), 'undefined')
})

test('lines are batched, timestamped and flushed before a report', async () => {
  const batches: string[][] = []
  const logger = createDiagLogger(async (lines) => { batches.push(lines) }, () => '12:00:00.000')
  logger.log('info', 'switch', 'switching', { to: 'view' })
  logger.log('error', 'dsh', 'starting the view runtime failed', { error: 'no node' })
  assert.equal(logger.pending(), 2)
  assert.equal(batches.length, 0, 'nothing is sent line by line')
  await logger.flush()
  assert.deepEqual(batches, [['INFO 12:00:00.000 [switch] switching to=view', 'ERROR 12:00:00.000 [dsh] starting the view runtime failed error="no node"']])
  assert.equal(logger.pending(), 0)
  await logger.flush()
  assert.equal(batches.length, 1, 'an empty flush sends nothing')
})

test('a burst goes out at once and a failed write is not fatal', async () => {
  let writes = 0
  const warned: unknown[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { warned.push(args) }
  try {
    const logger = createDiagLogger(async () => { writes++; throw new Error('ipc is down') })
    for (let index = 0; index < 20; index += 1) logger.log('info', 'dsh', `line ${index}`)
    await logger.flush()
    assert.equal(writes, 1, 'twenty lines left in one call')
    assert.equal(logger.pending(), 0, 'a failed write does not bring the lines back')
    assert.equal(warned.length, 1)
  } finally {
    console.warn = original
  }
})

test('the timer sends what is left shortly after the last line', async () => {
  const batches: string[][] = []
  const logger = createDiagLogger(async (lines) => { batches.push(lines) })
  logger.log('info', 'switch', 'one line')
  await new Promise((resolve) => setTimeout(resolve, 700))
  assert.deepEqual(batches, [[batches[0]?.[0]]])
  assert.match(batches[0][0], /^INFO \d\d:\d\d:\d\d\.\d{3} \[switch\] one line$/)
})
