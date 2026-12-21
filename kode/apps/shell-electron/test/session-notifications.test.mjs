import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { createBotAttachments } from '../bot-attachments.mjs'
import { createSessionNotifications, sessionArtwork } from '../session-notifications.mjs'

const owner = { view: { webContents: { id: 7 } } }
const data = { key: 'local:turn', sessionId: 'main', host: 'local', kind: 'approval', title: 'Approve', body: 'Review' }
const partner = { id: 'kit', main_session: { session_id: 'main' }, avatar: 'gallery/Kit', backend_key: 'claude' }
const identity = message => message

test('main and aliases use the partner portrait but leave completion to the GUI', async () => {
  const calls = []
  const engine = { async invoke(command) {
    calls.push(command)
    return { bots: [partner], main_aliases: { kit: ['alias'] } }
  } }
  for (const sessionId of ['main', 'alias']) {
    for (const kind of ['approval', 'question']) {
      assert.deepEqual(await sessionArtwork({ ...data, sessionId, kind }, engine, identity),
        { avatar: 'gallery/Kit', bot_agent_type: 'claude' })
    }
    assert.deepEqual(await sessionArtwork({ ...data, sessionId, kind: 'completed' }, engine, assert.fail), { suppressed: true })
  }
  assert.deepEqual(calls, Array(6).fill('list_bots'))
})

test('children and ordinary sessions use the projected portrait or their own agent, never the owner', async () => {
  const engine = { async invoke(command) {
    if (command === 'list_bots') return { bots: [partner], adopted: { child: 'kit' } }
    assert.equal(command, 'shared_runtime_sessions')
    return { sessions: [
      { runtime: 'gui', session_uuid: 'child', avatar_id: 'gallery/other' },
      { runtime: 'dsh', runtime_session_id: 'child', bot_id: 'kit', bot_kind: 'adopted', avatar_id: 'gallery/DeepSeek娘', agent_type: 'codex' },
      { runtime: 'dsh', runtime_session_id: 'task', bot_id: 'kit', bot_kind: 'subtask', avatar_id: 'gallery/Gemini娘', backend_key: 'gemini' },
      { runtime: 'dsh', session_uuid: 'plain', agent_type: 'cursor', avatar_id: '/private/image.png' },
      { runtime: 'dsh', session_uuid: 'profile', backend_key: 'worker', runtime_backend_key: 'dsh:builtin-codex' },
    ] }
  } }
  const lookup = sessionId => sessionArtwork({ ...data, sessionId, kind: 'completed', avatar: '/private/avatar.png' }, engine, identity)
  assert.deepEqual(await lookup('child'), { avatar: 'gallery/DeepSeek娘', bot_agent_type: 'codex' })
  assert.deepEqual(await lookup('task'), { avatar: 'gallery/Gemini娘', bot_agent_type: 'gemini' })
  assert.deepEqual(await lookup('plain'), { avatar: undefined, bot_agent_type: 'cursor' })
  assert.deepEqual(await lookup('profile'), { avatar: undefined, bot_agent_type: 'dsh:builtin-codex' })
  assert.equal(await lookup('unknown'), undefined)
  assert.equal(await sessionArtwork({ ...data, host: 'remote' }, { invoke: assert.fail }, assert.fail), undefined)
  assert.deepEqual(await sessionArtwork({ ...data, agentType: 'codex', avatar: 'gallery/agent' },
    { async invoke() { throw new Error('offline') } }, identity), { avatar: 'gallery/agent', bot_agent_type: 'codex' })
})

function fixture() {
  const clicks = [], notes = [], removed = [], submitted = []
  let receive
  class Notification extends EventEmitter {
    static isSupported() { return true }
    constructor(options) { super(); this.options = options }
    show() { notes.push(this); this.emit('show') }
    close() { this.emit('close') }
  }
  const attachments = createBotAttachments({
    configure(callback) { receive = callback },
    show(id, _title, _body, _path, _subtitle, _group, _silent, token) { submitted.push({ id, token }); return true },
    close(id) { removed.push(id) },
  })
  const prepare = () => ({ icon: { toPNG: () => Buffer.from('png') }, attachments })
  const service = createSessionNotifications(Notification, (owner, key) => clicks.push([owner, key]))
  const emit = ({ id, token }, kind) => receive(id, kind, token)
  return { service, prepare, receive: emit, clicks, notes, removed, submitted }
}

test('attachments route the original owner/key, including after native rejection and fallback', async () => {
  const { service, prepare, receive, submitted, clicks, notes } = fixture()
  for (const outcome of ['submitted', 'failed']) {
    const delivery = service.notify(owner, data, prepare)
    await new Promise(resolve => setImmediate(resolve))
    const id = submitted.at(-1)
    receive(id, outcome)
    assert.deepEqual(await delivery, { status: 'shown' })
    if (outcome === 'submitted') {
      assert.equal(notes.length, 0)
      receive(id, 'click')
      receive(id, 'click')
    } else {
      assert.equal(notes.length, 1)
      assert.equal(notes[0].options.title, data.title)
      notes[0].emit('click')
    }
  }
  assert.deepEqual(clicks, [[owner, data.key], [owner, data.key]])
})

test('resolve, replacement or teardown cancels in-flight and delivered attachments without a stale fallback', async () => {
  const { service, prepare, receive, submitted, removed, clicks, notes } = fixture()
  const lookup = Promise.withResolvers()
  const first = service.notify(owner, data, () => lookup.promise)
  await service.notify(owner, { key: data.key, close: true }, assert.fail)
  lookup.resolve(prepare())
  assert.deepEqual(await first, { status: 'suppressed' })
  assert.deepEqual(submitted, [])

  const replaced = service.notify(owner, data, prepare)
  await new Promise(resolve => setImmediate(resolve))
  const latest = service.notify(owner, data, prepare)
  await new Promise(resolve => setImmediate(resolve))
  receive(submitted[0], 'submitted')
  receive(submitted[1], 'submitted')
  assert.deepEqual(await replaced, { status: 'suppressed' })
  assert.deepEqual(await latest, { status: 'shown' })
  service.closeOwner(owner)
  assert.deepEqual(removed, Array(3).fill(submitted[0].id))
  receive(submitted[1], 'click')
  receive(submitted[0], 'failed')
  assert.deepEqual(clicks, [])
  assert.deepEqual(notes, [])
})

test('suppressed reports do not show, missing artwork retains ordinary notification delivery', async () => {
  const { service, notes, clicks } = fixture()
  assert.deepEqual(await service.notify(owner, data, () => ({ suppressed: true })), { status: 'suppressed' })
  assert.equal(notes.length, 0)
  assert.deepEqual(await service.notify(owner, data), { status: 'shown' })
  assert.deepEqual(notes[0].options, {
    title: data.title, body: data.body, silent: false, id: 'session:[7,null]:' + data.key,
  })
  notes[0].emit('click')
  assert.deepEqual(clicks, [[owner, data.key]])
})

test('session notices forward metadata and close only matching notices owned by the caller', async () => {
  const { service, notes, clicks } = fixture()
  const other = { view: { webContents: { id: 8 } } }
  const payload = { ...data, id: 'approval-1', group: 'thread', subtitle: 'Kit', silent: true }
  await service.notify(owner, payload)
  await service.notify(other, payload)
  await service.notify(owner, { group: 'thread', close: true })
  assert.equal(notes[0].options.silent, true)
  assert.equal(notes[0].options.threadIdentifier, 'session:[7,null]:thread')
  notes[0].emit('click')
  notes[1].emit('click')
  assert.deepEqual(clicks, [[other, data.key]])
  await service.notify(owner, payload)
  await service.notify(owner, { id: 'approval-1', close: true })
  notes[2].emit('click')
  assert.equal(clicks.length, 1)
})
