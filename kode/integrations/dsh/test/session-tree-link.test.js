import test from 'node:test'
import assert from 'node:assert/strict'
import { assignCreatedSession, linkCreatedSession } from '../src/session-tree-link.js'

const prefix = '/api/v1/messaging/'
function harness(created) {
  const calls = []
  const signal = { aborted: false }
  const admin = { call: async (path, body, usedSignal) => { assert.equal(usedSignal, signal); calls.push({ path, body }); return {} } }
  return { calls, signal, run: () => linkCreatedSession({
    admin, prefix, nodeId: 'node-local', callerId: 'session-caller', created, signal,
  }) }
}

test('a helper without a task is linked to its creator', async () => {
  const { calls, run } = harness({ title: 'Feat-Helper', agent: 'Worker', model: 'fixture-model', address: { node_id: 'node-local', session_id: 'session-helper' } })
  assert.equal(await run(), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, `${prefix}session-tools/call`)
  assert.equal(calls[0].body.caller_session, 'session-caller')
  assert.equal(calls[0].body.name, 'kode_sessions_link')
  assert.deepEqual(calls[0].body.arguments, {
    node_id: 'node-local', session_id: 'session-helper', kind: 'helper', title: 'Feat-Helper', agent: 'Worker', model: 'fixture-model',
  })
})

test('a remote child is left to the node that owns it', async () => {
  const { calls, run } = harness({ title: 'Feat-Remote', address: { node_id: 'node-b', session_id: 'session-remote' } })
  assert.equal(await run(), false)
  assert.deepEqual(calls, [])
})

test('a rejected local assignment archives the session before any workspace or tree write', async () => {
  const calls = []
  const failure = new Error('assignment aborted')
  await assert.rejects(assignCreatedSession({
    created: { address: { node_id: 'local', session_id: 'session-child' } },
    nodeId: 'local',
    send: async () => { throw failure },
    archive: async id => calls.push(['archive', id]),
    attach: async () => calls.push(['attach']),
    admin: { call: async () => calls.push(['link']) },
  }), error => error === failure)
  assert.deepEqual(calls, [['archive', 'session-child']])
})

test('a link failure preserves the accepted assignment', async () => {
  const calls = []
  const failure = new Error('link failed')
  await assert.rejects(assignCreatedSession({
    created: { address: { node_id: 'local', session_id: 'session-child' } },
    nodeId: 'local', prefix, callerId: 'parent',
    send: async () => { calls.push('send'); return { id: 'assignment' } },
    archive: async () => calls.push('archive'),
    attach: async () => calls.push('attach'),
    admin: { call: async path => { calls.push(path); throw failure } },
  }), error => error === failure)
  assert.deepEqual(calls, ['send', 'attach', prefix + 'session-tools/call'])
})
