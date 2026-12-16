import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'

const schemaStub = `
  const schema = {
    regex: () => schema,
    min: () => schema,
    max: () => schema,
    optional: () => schema,
    nullable: () => schema,
    extend: () => schema,
    safeParse: value => ({ success: true, data: value }),
    parse: value => value,
  }
  export const z = {
    string: () => schema,
    object: () => schema,
    record: () => schema,
    array: () => schema,
    enum: () => schema,
    number: () => schema,
    boolean: () => schema,
  }
`

const sessionStoreStub = `
  export function appendPluginRecord() {}
  export function foldSurface(state) { return state }
  export function validateSessionLog() { return [] }
`

const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'zod') return nextResolve(`data:text/javascript,${encodeURIComponent(schemaStub)}`, context)
    if (specifier === '@deepseek-ai/dsh-session') {
      return nextResolve(`data:text/javascript,${encodeURIComponent('export const SessionStore = undefined')}`, context)
    }
    if (specifier === '@deepseek-ai/dsh-session-store') {
      return nextResolve(`data:text/javascript,${encodeURIComponent(sessionStoreStub)}`, context)
    }
    if (specifier === '@wecom/aibot-node-sdk') {
      return nextResolve(`data:text/javascript,${encodeURIComponent('export class WSClient {}')}`, context)
    }
    if (specifier === '@deepseek-ai/dsh-llm') {
      return nextResolve(`data:text/javascript,${encodeURIComponent('export class BlockAssembler {}')}`, context)
    }
    return nextResolve(specifier, context)
  },
})
test.after(() => hooks.deregister())

const { WeComBridge } = await import('../src/wecom-bridge.js')

test('WeComBridge forwards each live event once to public listeners without changing mention handling', async () => {
  const backendCalls = []
  const bridge = new WeComBridge({
    async call(path, body) {
      backendCalls.push({ path, body })
      return { ok: true }
    },
  }, {
    logger: { warn() {}, info() {}, error() {}, debug() {} },
  })
  bridge.acceptMention = async event => event.chat_id !== 'blocked'
  const received = []
  const stop = bridge.onMessage((event, frame) => received.push({ event, frame }))
  const frame = { body: { create_time: 1796958048 } }
  const event = {
    bot_id: 'aib-local',
    chat_id: 'room-1',
    chat_type: 'group',
    msg_id: 'm-1',
    sender: 'alice',
    content: '你好',
    msg_type: 'text',
  }
  try {
    await bridge.publishMention(event, frame)
    await bridge.publishMention(event, frame)
    await bridge.publishMention({ ...event, chat_id: 'blocked', msg_id: 'm-2' }, frame)
    assert.equal(received.length, 2)
    assert.equal(received[0].frame, frame)
    assert.equal(received[0].event.msg_id, 'm-1')
    assert.equal(received[1].event.msg_id, 'm-2')
    assert.equal(backendCalls.length, 1)
    assert.equal(backendCalls[0].path, '/api/v1/messaging/workbench/events')
    assert.equal(backendCalls[0].body.topic, 'wecom/mention')
  } finally {
    stop()
    bridge.stop()
  }
})
