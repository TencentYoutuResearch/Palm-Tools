import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { deliveryInputId } from '../src/delivery-tracker.js'
import { relayInput } from '../src/message-pages.js'
import { archiveDshSession, installSessionCleanup } from '../src/session-archive.js'

const input = (id, seq = 1) => ({
  type: 'user/message', seq, time: seq * 10,
  data: relayInput({
    id, source: { node_id: 'local', session_id: 'other' },
    content: 'Complete report', in_reply_to: 'task',
  }, deliveryInputId(id)),
})
const end = (seq, kind = 'completed') => ({ type: 'turn/end', seq, time: seq * 10, data: { reason: { kind } } })
const agent = (id, events = []) => ({
  id, status: 'idle', inbox: { nextTurn: [], nextStep: [] },
  session: { id, snapshotEvents: (offset = 0) => events.filter(event => event.seq >= offset) },
})

test('archive uses the reversible registry operation and checks activity again before it writes', async () => {
  const ctx = new Context(), archived = [], pinned = [], agents = new Map()
  const child = agent('child', [input('assignment'), end(3)])
  agents.set(child.id, child)
  ctx.provide('agents', agents)
  const registry = {
    archivedSessionIds: archived, pinnedSessionIds: pinned,
    async archiveSession(id, options) {
      assert.equal(options, undefined)
      const activity = await ctx.waterfall('workspace/session-activity', { sessionId: id }, async () => [])
      if (activity.length) throw Object.assign(new Error('active'), { activity })
      archived.push(id)
    },
  }
  ctx.provide('workspaceRegistry', registry)
  const proof = { automatic: true, assignment_id: 'assignment', reply_at: 20 }
  pinned.push(child.id)
  assert.deepEqual(await archiveDshSession(ctx, child.id, proof), { archived: false, skipped: 'pinned' })
  pinned.pop()
  child.inbox.nextTurn.push({ id: 'new-work' })
  await assert.rejects(archiveDshSession(ctx, child.id), /active work or queued input/)
  child.inbox.nextTurn.pop()

  const off = ctx.on('workspace/session-activity', async (_request, next) => {
    const activity = await next()
    child.inbox.nextStep.push({ id: 'new-work' })
    return activity
  })
  assert.deepEqual(await archiveDshSession(ctx, child.id, proof), { archived: false, skipped: 'busy' })
  assert.deepEqual(archived, [])
  off()
  child.inbox.nextStep.pop()
  assert.deepEqual(await archiveDshSession(ctx, child.id, proof), { archived: true })
  assert.deepEqual(archived, [child.id])
  assert.deepEqual(child.session.snapshotEvents(), [input('assignment'), end(3)])
  assert.deepEqual(await archiveDshSession(ctx, child.id, proof), { archived: true })
  assert.deepEqual(archived, [child.id])
})

test('a cold conversation with durable queued input is never resumed or archived', async () => {
  const ctx = new Context()
  ctx.provide('sessionController', { inspect: async () => ({ events: [{
    type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted: [{ id: 'queued' }] },
  }] }) })
  ctx.provide('workspaceRegistry', { archiveSession() { assert.fail('must not archive queued work') } })
  await assert.rejects(archiveDshSession(ctx, 'cold'), /queued input/)
})

test('automatic archive does not decode an oversized cold history', async () => {
  const ctx = new Context(), archived = []
  let reads = 0
  ctx.provide('sessionPersistence', { stat: async () => ({ sizeBytes: 11 * 1024 * 1024 }) })
  ctx.provide('sessionController', { inspect: async () => { reads++; return { events: [input('assignment'), end(3)] } } })
  ctx.provide('workspaceRegistry', { archiveSession: async id => { archived.push(id) } })
  const proof = { automatic: true, assignment_id: 'assignment', reply_at: 20 }
  assert.deepEqual(await archiveDshSession(ctx, 'cold', proof), { archived: false, skipped: 'pending' })
  assert.equal(reads, 0)
  assert.deepEqual(await archiveDshSession(ctx, 'cold'), { archived: true })
  assert.deepEqual(archived, ['cold'])
  assert.equal(reads, 1)
})

test('sweeps after a successful parent turn and only for reports delivered before its end', async t => {
  const ctx = new Context()
  const events = [input('delivered'), input('after-turn', 8)]
  const parent = agent('parent', events)
  const long = input('preview', 2)
  long.data.content[0].text += '\n[Message preview. Read the remainder with kode_sessions_message_read'
  events.splice(1, 0, long)
  let enabled = false, previewCalls = 0
  const archives = []
  const entry = { agent: parent, stop: new AbortController(), cleanupReads: new Map([['read', 2], ['late-read', 8]]), client: { async call() {
    previewCalls++
    return { enabled, candidates: ['after-turn', 'unread', 'preview', 'read', 'late-read', 'delivered'].map(id => ({ address: { node_id: 'local', session_id: id }, reply_id: id })) }
  } } }
  const dispose = installSessionCleanup(ctx, { async call(_path, body) { archives.push(body); return { archived: true } } }, id => id === parent.id ? entry : undefined)
  t.after(dispose)
  const emit = event => ctx.emit('session/event', parent.session, event)
  const idle = () => ctx.emit('agent/status', { agent: parent, status: 'idle' })
  emit(end(3, 'aborted')); idle(); await setImmediate()
  assert.equal(previewCalls, 0)
  emit(end(4)); await setImmediate()
  assert.equal(previewCalls, 0)
  idle(); await setImmediate()
  assert.equal(previewCalls, 1)
  assert.deepEqual(archives, [])
  enabled = true
  parent.inbox.nextStep.push({})
  emit(end(5)); idle(); await setImmediate()
  assert.deepEqual(archives, [])
  parent.inbox.nextStep.pop()
  emit(end(6)); idle(); await setImmediate()
  assert.deepEqual(archives.map(row => [row.parent, row.target.session_id, row.reply_id]), [
    ['parent', 'read', 'read'], ['parent', 'delivered', 'delivered'],
  ])
})
