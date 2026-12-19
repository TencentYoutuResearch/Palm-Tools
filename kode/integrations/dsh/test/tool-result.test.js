import test from 'node:test'
import assert from 'node:assert/strict'
import { isJsonValue } from '@deepseek-ai/dsh-util-values'
import { cleanToolResult } from '../src/tool-result.js'

test('tool results omit undefined fields and retain array positions and JSON scalars', () => {
  const result = cleanToolResult({
    delegationTrigger: undefined, available: false, session: { parent: undefined, title: 'Fixture' },
    rows: [undefined, { missing: undefined, count: 0 }, null],
  })
  assert.deepEqual(result, { available: false, session: { title: 'Fixture' }, rows: [null, { count: 0 }, null] })
  assert.deepEqual(result, JSON.parse(JSON.stringify(result)))
})

test('seeded sparse and nested tool values round-trip through strict JSON', () => {
  let seed = 0x4b4f4445
  for (let index = 0; index < 256; index++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    const big = (BigInt(seed) << 53n) + BigInt(index)
    let raw = [, undefined, null, {}, 0, seed + .5, big]
    let expected = [null, null, null, {}, 0, seed + .5, big.toString()]
    for (let depth = 0; depth < 1 + seed % 12; depth++) {
      raw = { missing: undefined, next: raw }
      expected = { next: expected }
    }
    const result = cleanToolResult(raw)
    assert.ok(isJsonValue(result))
    assert.deepEqual(result, expected)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expected)
  }
  assert.equal(cleanToolResult(undefined), null)
  const special = cleanToolResult([-0, NaN, Infinity, -Infinity, Number.MAX_VALUE])
  assert.ok(isJsonValue(special))
  assert.deepEqual(special, ['-0', 'NaN', 'Infinity', '-Infinity', Number.MAX_VALUE])
})
