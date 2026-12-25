import test from 'node:test'
import assert from 'node:assert/strict'
import { NativeAgentDriver } from '../src/native-agent-driver.js'
import { installQueueSteering } from '../src/queue-steering.js'

function fixture(supported = true) {
  const message = { id: 'queued', source: { kind: 'user' }, content: [{ type: 'text', text: 'Keep this input' }] }
  const rows = [message], nextStep = [], events = []
  const agent = {
    status: 'running', runtime: { adapter: { supportsSteering: () => supported } },
    assertSteeringAvailable: NativeAgentDriver.prototype.assertSteeringAvailable,
    steer: NativeAgentDriver.prototype.steer,
    send(input, target) { nextStep.push(input); events.push('accepted') },
    scheduleSteering() {},
    inbox: { nextTurn: rows, nextStep, splice(target, index, count, inserted = []) { events.push(inserted.length ? 'restored' : 'removed'); rows.splice(index, count, ...inserted) } },
  }
  const controller = { calls: 0, async updateQueue() { this.calls++; return { upstream: true } } }
  const original = controller.updateQueue
  const dispose = installQueueSteering({ agents: { get: () => agent } }, controller)
  return { message, agent, controller, original, dispose, events, request: { sessionId: 'session', itemId: 'queued', action: { kind: 'steer' } } }
}

test('unsupported native steering retains the exact queued message without cancellation', async () => {
  const f = fixture(false)
  await assert.rejects(f.controller.updateQueue(f.request), /不支持原生中途插入/)
  assert.equal(f.agent.inbox.nextTurn[0], f.message)
  assert.equal(f.agent.inbox.nextStep.length, 0)
  assert.deepEqual(f.events, [])
  assert.equal(f.controller.calls, 0)
})

test('successful steering removes before admission to keep every durable prefix valid', async () => {
  const f = fixture()
  assert.deepEqual(await f.controller.updateQueue(f.request), { accepted: true })
  assert.deepEqual(f.events, ['removed', 'accepted'])
  assert.equal(f.agent.inbox.nextTurn.length, 0)
  assert.deepEqual(f.agent.inbox.nextStep, [f.message])
  await f.controller.updateQueue(f.request)
  assert.equal(f.agent.inbox.nextStep.length, 1)
  assert.equal(f.controller.calls, 1)
})

test('a native admission exception keeps the original queue order and content', async () => {
  const f = fixture()
  f.agent.steer = () => { throw new Error('admission failed') }
  await assert.rejects(f.controller.updateQueue(f.request), /admission failed/)
  assert.deepEqual(f.agent.inbox.nextTurn, [f.message])
  assert.deepEqual(f.events, ['removed', 'restored'])
})

test('other queue operations and idle agents retain upstream admission checks and teardown restores the controller', async () => {
  const f = fixture()
  await f.controller.updateQueue({ ...f.request, action: { kind: 'remove' } })
  f.agent.status = 'idle'
  await f.controller.updateQueue(f.request)
  assert.equal(f.controller.calls, 2)
  f.dispose()
  assert.equal(f.controller.updateQueue, f.original)
})

test('hooks controller.commands.updateQueue so gateway-captured remote methods still use native steering validation', async () => {
  const f = fixture(false)
  f.dispose()
  const commands = { calls: 0, async updateQueue() { this.calls++; return { upstream: true } } }
  const controller = { commands, updateQueue(request) { return this.commands.updateQueue(request) } }
  const captured = controller.updateQueue.bind(controller)
  const dispose = installQueueSteering({ agents: { get: () => f.agent } }, controller)
  await assert.rejects(captured(f.request), /不支持原生中途插入/)
  assert.equal(commands.calls, 0)
  dispose()
  assert.deepEqual(await captured(f.request), { upstream: true })
  assert.equal(commands.calls, 1)
})

test('relay and notice inputs reject edit while allowing remove and steering validation, including restored agents', async () => {
  for (const source of [
    { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:node:session' },
    { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:node:kode:notice:watch' },
    ...['watch', 'subtask', 'system'].map(reportKind => ({ kind: 'agent-message', form: 'relay', reportKind })),
  ]) {
    const f = fixture()
    f.message.source = source
    await assert.rejects(f.controller.updateQueue({ ...f.request, action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } }), /不支持编辑/)
    assert.equal(f.controller.calls, 0)

    // Remove passes through to the session controller cleanly.
    assert.deepEqual(await f.controller.updateQueue({ ...f.request, action: { kind: 'remove' } }), { upstream: true })
    assert.equal(f.controller.calls, 1)

    // Steer validates steering support before moving relay from next-turn to next-step.
    f.agent.runtime.adapter.supportsSteering = () => false
    await assert.rejects(f.controller.updateQueue({ ...f.request, action: { kind: 'steer' } }), /不支持原生中途插入/)
    assert.equal(f.agent.inbox.nextStep.length, 0)
    f.agent.runtime.adapter.supportsSteering = () => true
    assert.deepEqual(await f.controller.updateQueue({ ...f.request, action: { kind: 'steer' } }), { accepted: true })
    assert.deepEqual(f.agent.inbox.nextStep, [f.message])

    // Restored agents keep edit blocked and allow remove.
    f.dispose()
    f.controller.resolveAgent = async () => f.agent
    installQueueSteering({ agents: { get: () => undefined } }, f.controller)
    await assert.rejects(f.controller.updateQueue({ ...f.request, action: { kind: 'edit', content: [{ type: 'text', text: 'edited' }] } }), /不支持编辑/)
    assert.deepEqual(await f.controller.updateQueue({ ...f.request, action: { kind: 'remove' } }), { upstream: true })
    assert.equal(f.controller.calls, 2)
  }
})

test('user and retry rows keep edit, remove and native steering', async () => {
  for (const kind of ['user', 'retry']) {
    const f = fixture()
    f.message.source = { kind }
    for (const action of ['edit', 'remove']) await f.controller.updateQueue({ ...f.request, action: { kind: action } })
    assert.equal(f.controller.calls, 2)
    await f.controller.updateQueue(f.request)
    assert.deepEqual(f.agent.inbox.nextStep, [f.message])
  }
})
