import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanToolResult } from '../src/tool-result.js'

test('tool results omit undefined fields and retain array positions and JSON scalars', () => {
  const result = cleanToolResult({
    delegationTrigger: undefined, available: false, session: { parent: undefined, title: 'Fixture' },
    rows: [undefined, { missing: undefined, count: 0 }, null],
  })
  assert.deepEqual(result, { available: false, session: { title: 'Fixture' }, rows: [null, { count: 0 }, null] })
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
})
