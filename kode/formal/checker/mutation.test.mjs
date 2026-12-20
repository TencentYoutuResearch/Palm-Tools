import assert from 'node:assert/strict'
import { test } from 'node:test'
import { explore } from './bfs.mjs'
import { cases } from './cases.mjs'

for (const [id, { model, mutation, invariant, shortest }] of Object.entries(cases)) {
  test(`${id} rejects ${mutation} with a shortest counterexample`, t => {
    assert.deepEqual(explore(model).violations, [])
    const counterexample = explore(model, mutation).violations.find(result => result.invariant === invariant)
    assert.ok(counterexample)
    t.diagnostic(JSON.stringify(counterexample))
    assert.deepEqual(counterexample.trace.map(step => step.action), ['Init', ...shortest])
  })
}
