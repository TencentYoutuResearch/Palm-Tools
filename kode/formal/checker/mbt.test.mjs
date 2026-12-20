import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { registerHooks } from 'node:module'
import { cleanToolResult } from '../../integrations/dsh/src/tool-result.js'
import { cases } from './cases.mjs'
import { fixture, traceFile } from './fixtures.mjs'

// Isolate dependencies used by the digest pipeline, outside sanitize().
const digestUrl = new URL('../../integrations/dsh/src/auto-digest.js', import.meta.url).href
const digestDependencies = new Map([
  ['./message-pages.js', 'readRelayEnvelope'],
  ['./native-session-title.js', 'sampleDigest'],
  ['./memory-prompt.js', 'memoryEvent'],
])
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    const name = context.parentURL === digestUrl && digestDependencies.get(specifier)
    if (!name) return nextResolve(specifier, context)
    const source = `export function ${name}() { throw new Error('Unexpected digest pipeline call: ${name}') }`
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true }
  },
})
const { sanitize } = await import(digestUrl).finally(() => hooks.deregister())

for (const [id, config] of Object.entries(cases)) {
  test(`${id} exported traces replay deterministically`, () => {
    const recorded = JSON.parse(readFileSync(traceFile(id), 'utf8'))
    assert.deepEqual(fixture(id, config), recorded)
  })
}

test('digest sanitizer preserves engineering lines through seeded secret insertions', () => {
  let seed = 29573
  const reports = ['Verified src/session.rs', 'Reviewed /workspace/kode/scripts/verify.mjs',
    'Commit e25e6bb3c410f94f31e332d479d23ab27953ae25 passed']
  for (let run = 0; run < 16; run++) {
    const lines = [...reports]
    const markers = []
    for (let step = 0; step < 8; step++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const marker = `synthetic-${run}-${step}-${seed}`
      markers.push(marker)
      const injected = seed % 2
        ? [`private key: ${marker}`]
        : ['-----BEGIN PRIVATE KEY-----', marker, '-----END PRIVATE KEY-----']
      // Insert before an original report, preserving existing PEM blocks.
      lines.splice(lines.indexOf(reports[(seed >>> 1) % reports.length]), 0, ...injected)
      const cleaned = sanitize(lines.join(run % 2 ? '\r\n' : '\n'))
      for (const secret of markers) assert.ok(!cleaned.includes(secret))
      assert.equal(cleaned, reports.join(' '))
    }
  }
})

test('host tool result preserves nested JSON on every mutation and wire round trip', () => {
  const input = { report: { rows: [] }, untouched: null }
  const expected = { report: { rows: [] }, untouched: null }
  const updates = [
    [{ count: 0, skip: undefined }, { count: 0 }],
    [[undefined, null, false], [null, null, false]],
    [{ deep: [{ text: '你好', skip: undefined }, []] }, { deep: [{ text: '你好' }, []] }],
    [[9007199254740993n, -0, NaN, Infinity, -Infinity], ['9007199254740993', '-0', 'NaN', 'Infinity', '-Infinity']],
    [Array(2), [null, null]],
  ]
  for (const [value, expectedValue] of updates) {
    input.report.rows.push(value)
    expected.report.rows.push(expectedValue)
    const before = structuredClone(input)
    const result = cleanToolResult(input)
    assert.deepEqual(result, expected)
    assert.deepEqual(JSON.parse(JSON.stringify(result)), expected)
    assert.deepEqual(input, before)
  }
  assert.equal(cleanToolResult(undefined), null)
})
