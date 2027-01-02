import test from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { prepareTestSession } from './session-fixture.js'
import { validateStoredEvents } from '@deepseek-ai/dsh-session-persistence'
import ProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { projectRemoteEventRequest } from '@deepseek-ai/dsh-api-gateway/stream-protocol'
import { installRuntimeInteractions, questionAnswer, rememberDelegationAskPolicy } from '../src/runtime-interactions.js'

async function fixture(policy = 'ask') {
  const ctx = new Context(); const projections = await ctx.plugin(ProjectionRegistry); const sessions = await ctx.plugin(SessionStore), approval = await ctx.plugin(ApprovalService, { policy })
  const session = prepareTestSession(ctx.sessions, 'interaction-test'); const detach = ctx.sessions.enter(session); ctx.sessions.announce(session)
  session.append('turn/start', { turn: 1 }); session.append('step/start', { turn: 1, step: 1 })
  const agent = { id: session.id, session, ctx }
  const questions = { ctx, assertLiveRoot() {}, ask: UserQuestionService.prototype.ask }
  ctx.provide('userQuestions', questions)
  const bridge = { mobileEnabled: true, pending: new Map() }, dispose = installRuntimeInteractions(ctx, bridge)
  return { ctx, session, agent, bridge, async close() { dispose(); detach(); await approval.dispose(); await sessions.dispose(); await projections.dispose() } }
}
async function pending(bridge) {
  for (let count = 0; count < 100; count++) { if (bridge.pending.size) return [...bridge.pending.entries()][0]; await new Promise(resolve => setImmediate(resolve)) }
  throw new Error('No mobile interaction was published')
}

test('mobile approval preserves the real dsh policy and its audit outcome', async () => {
  const h = await fixture()
  try {
    const controller = new AbortController(), original = Object.freeze({ agent: h.agent, toolName: 'shell', reason: 'Run the requested check', signal: controller.signal })
    const outcome = h.ctx.approval.request(original)
    const [id, request] = await pending(h.bridge)
    assert.equal(request.sessionId, h.agent.id)
    request.answer({ response: { optionId: 'allowed-once' } })
    assert.equal(await outcome, 'allowed-once'); assert.equal(original.signal, controller.signal); assert.equal(controller.signal.aborted, false)
    assert.equal(h.session.snapshotEvents().findLast(event => event.type === 'approval/decided').data.outcome, 'allowed-once')
    assert.equal(h.session.snapshotEvents().findLast(event => event.type === 'plugin:kode/shared-interaction').data.state, 'closed')
    assert.ok(!h.bridge.pending.has(id))
    assert.ok(h.session.snapshotEvents().filter(event => event.type === 'plugin:kode/shared-interaction').every(event => event.ignorable === true))
    assert.doesNotThrow(() => validateStoredEvents(h.session.header, structuredClone(h.session.snapshotEvents())))
  } finally { await h.close() }
  const confined = await fixture('never')
  try { assert.equal(await confined.ctx.approval.request({ agent: confined.agent, toolName: 'shell' }), 'rejected'); assert.equal(confined.bridge.pending.size, 0) }
  finally { await confined.close() }
})

test('the existing dsh UI may win, and the competing mobile card is withdrawn', async () => {
  const h = await fixture()
  try {
    h.ctx.on('approval/request', () => 'rejected')
    assert.equal(await h.ctx.approval.request({ agent: h.agent, toolName: 'shell' }), 'rejected')
    assert.equal(h.bridge.pending.size, 0)
  } finally { await h.close() }
})

test('mobile questions survive the real service request copy and return structured answers', async () => {
  const h = await fixture()
  try {
    const original = Object.freeze({ agent: h.agent, questions: [{ id: 'choice', question: 'Choose a target', options: [{ label: 'Local' }, { label: 'Remote' }] }, { id: 'detail', question: 'Add detail' }] })
    const outcome = h.ctx.userQuestions.ask(original)
    const [, request] = await pending(h.bridge)
    assert.throws(() => request.answer({ response: { action: 'accept', content: { choice: 'Local' } } }), /Answer required/)
    request.answer({ response: { action: 'accept', content: { choice: 'Remote', detail: 'Use the test Host' } } })
    assert.deepEqual(await outcome, { answers: [{ id: 'choice', selected: ['Remote'] }, { id: 'detail', selected: [], custom: 'Use the test Host' }] })
    assert.equal(original.signal, undefined); assert.equal(h.bridge.pending.size, 0)
  } finally { await h.close() }
  assert.throws(() => questionAnswer([{ id: 'one' }], { action: 'cancel' }), /cancelled/)
})

test('a disconnected local approval UI leaves the shared card answerable', async () => {
  const h = await fixture()
  try {
    h.ctx.on('approval/request', () => { throw new Error('UI disconnected') })
    const outcome = h.ctx.approval.request({ agent: h.agent, toolName: 'shell' })
    const [id, request] = await pending(h.bridge)
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(h.bridge.pending.has(id))
    request.answer({ response: { optionId: 'rejected' } })
    assert.equal(await outcome, 'rejected')
  } finally { await h.close() }
})

test('downstream DSH gateway receives pure JSON requests without ownership symbols so sidebar pending status works', async () => {
  const h = await fixture()
  try {
    let projectedApproval, projectedQuestion
    h.ctx.on('approval/request', request => {
      projectedApproval = projectRemoteEventRequest(request, h.agent)
      return 'allowed-once'
    })
    h.ctx.on('user-questions/request', request => {
      projectedQuestion = projectRemoteEventRequest(request, h.agent)
      return { answers: [{ id: 'q1', selected: ['Yes'] }] }
    })
    const approvalOutcome = await h.ctx.approval.request({
      agent: h.agent,
      toolName: 'kode_native_command',
      reason: 'python3 tapd_mcp.py',
      displayReason: undefined,
    })
    assert.equal(approvalOutcome, 'allowed-once')
    assert.deepEqual({ ...projectedApproval.request }, { toolName: 'kode_native_command', reason: 'python3 tapd_mcp.py' })
    assert.ok(projectedApproval.signal instanceof AbortSignal)

    const questionOutcome = await h.ctx.userQuestions.ask({
      agent: h.agent,
      callId: undefined,
      questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    })
    assert.deepEqual(questionOutcome, { answers: [{ id: 'q1', selected: ['Yes'] }] })
    assert.deepEqual({ ...projectedQuestion.request }, {
      questions: [{ id: 'q1', question: 'Proceed?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    })
    assert.ok(projectedQuestion.signal instanceof AbortSignal)
  } finally { await h.close() }
})

test('background asks settle without opening an interactive card', { timeout: 1000 }, async () => {
  const h = await fixture()
  try {
    const escalations = []
    h.ctx.provide('kodeMessagingTools', {
      escalateAsk: async (agent, reason) => escalations.push({ agent, reason }),
    })
    h.ctx.on('approval/request', () => new Promise(() => {}))
    for (const onAsk of ['FailFast', 'EscalateToInbox']) {
      rememberDelegationAskPolicy(h.session, { onAsk })
      assert.equal(await h.ctx.approval.request({ agent: h.agent, toolName: 'shell' }), 'rejected')
      assert.equal(h.bridge.pending.size, 0)
      assert.equal(escalations.length, onAsk === 'FailFast' ? 0 : 1)
    }
    assert.equal(escalations[0].agent, h.agent)
    assert.match(escalations[0].reason, /ask the parent session/)
  } finally { await h.close() }
})
