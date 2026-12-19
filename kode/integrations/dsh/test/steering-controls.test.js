import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
function controls(transport) {
  const h = (type, props) => ({ type, props })
  const scope = { h, transport, useMemo: fn => fn(), useEffect: fn => fn(), React: {
    isValidElement: node => Boolean(node.type && node.props),
    cloneElement: (node, props, children) => h(node.type, { ...node.props, ...props, children }),
  } }
  vm.runInNewContext(source.slice(source.indexOf('  function SteeringControls'), source.indexOf('  function useDirectory')), scope)
  return scope.SteeringControls
}

test('unsupported Agent disables only the queue steering button without changing edit, remove or content', () => {
  const render = controls(), click = () => {}, text = 'Keep the complete input'
  const original = { type: 'div', props: { children: [
    { type: 'span', props: { children: text } },
    ...['edit', 'remove', 'steer'].map(action => ({ type: 'button', props: { 'aria-label': action, onClick: click } })),
  ] } }
  const tree = render({ native: () => original, useProjection: () => ({ type: 'custom' }), t: key => key.split('.').at(-1) })
  const children = tree.props.children
  assert.equal(children[0].props.children, text)
  assert.equal(children[1].props.onClick, click)
  assert.equal(children[2].props.onClick, click)
  assert.equal(children[3].props.disabled, true)
  assert.equal(children[3].props.onClick, undefined)
  assert.equal(original.props.children[3].props.disabled, undefined)
})

for (const type of ['codex', 'claude', 'cursor', 'codebuddy', 'antigravity']) test(`${type} keeps the original queue controls unchanged`, () => {
  const tree = { type: 'button', props: { 'aria-label': 'steer', onClick() {} } }
  assert.equal(controls()({ native: () => tree, useProjection: () => ({ type }), t: () => 'steer' }), tree)
})

test('the inert composer retains its component and does not invoke a memo component as a function', () => {
  const native = {}, props = { native, seat: 'conversation.composer.bar', useProjection: () => null }
  const view = controls()(props)
  assert.equal(view.type, native)
  assert.equal(view.props.keyboard, undefined)
})

test('unsupported composer coerces steering to queue and blocks empty-draft queue steering without modifying its input', () => {
  const calls = [], input = { draft: 'Unfinished draft', queue: [{ id: 'queued' }], attachmentIds: ['image'] }
  const keyboard = { submit: (...args) => calls.push(args), steerQueue: () => calls.push('steerQueue'), editor: {} }
  const props = { native() {}, keyboard, useProjection: () => ({ type: 'custom' }),
    useInput: select => select(input), useBusyEnter: select => select('steer') }
  const view = controls()(props)
  view.props.keyboard.submit('steer', 'enter')
  view.props.keyboard.submit('queue', 'click')
  view.props.keyboard.steerQueue()
  assert.deepEqual(calls, [['queue', 'enter'], ['queue', 'click']])
  assert.equal(view.props.keyboard.editor, keyboard.editor)
  assert.equal(view.props.useBusyEnter(value => value), 'queue')
  assert.equal(view.props.useInput(value => value.draft), input.draft)
  assert.equal(view.props.useInput(value => value.attachmentIds), input.attachmentIds)
  assert.equal(view.props.useInput(value => value.queue).length, 0)
  assert.equal(input.queue.length, 1)
  const codex = controls()({ ...props, useProjection: () => ({ type: 'codex' }) })
  assert.equal(codex.props.keyboard, keyboard)
  assert.equal(codex.props.useInput, props.useInput)
})

test('composer delegates attachment intake to the current transport', () => {
  const file = { name: 'project' }, directories = new Set([file])
  const desktop = { intake(add, files, dirs, mounted) {
    assert.ok(mounted())
    assert.equal(dirs, directories)
    return add(files)
  } }
  const view = controls({ desktop })({ native: {}, sessionId: 'one', seat: 'conversation.composer.bar',
    useProjection: () => null, addFiles: files => files[0] })
  assert.equal(view.props.addFiles([file], directories), file)
})

test('accelerated Enter skips relays and reports without losing later user rows', async () => {
  const calls = []
  const queue = [
    { id: 'relay', source: { kind: 'agent-message', form: 'relay' } },
    { id: 'one', source: { kind: 'user' } },
    { id: 'notice', source: { kind: 'agent-message', reportKind: 'system' } },
    { id: 'two', source: { kind: 'retry' } },
  ]
  const session = {
    projections: { faceOf: () => ({ getSnapshot: () => ({ 'next-turn': queue }) }) },
    updateQueue: async (id, action) => { calls.push([id, action.kind]); return { ok: true } },
  }
  const view = controls()({ native() {}, sessionId: 'sender', keyboard: {}, queueSessions: { binding: () => ({ session }) },
    useInput: select => select({ queue }), useProjection: () => ({ type: 'codex' }) })
  assert.deepEqual(view.props.useInput(input => input.queue.map(row => row.id)), ['one', 'two'])
  await view.props.keyboard.steerQueue()
  assert.deepEqual(calls, [['one', 'steer'], ['two', 'steer']])
})

test('mixed queue keeps FIFO and replaces protected row contents and controls', () => {
  const queue = [
    { id: 'a', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:node:s' } },
    { id: 'b', source: { kind: 'user' } },
    { id: 'c', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:node:kode:notice:watch' } },
    { id: 'd', source: { kind: 'agent-message', reportKind: 'subtask' } },
  ]
  const tree = controls()({ native: () => ({ type: 'ul', props: { children: queue.map(row =>
    ({ type: 'li', key: row.id, props: { children: 'editable' } })) } }),
    useProjection: key => key === 'inbox' ? { 'next-turn': queue } : { type: 'codex' }, t: key => key })
  const rows = tree.props.children.map(row => row.props.children)
  assert.deepEqual(rows.map(item => item.props?.row.id ?? item), ['a', 'editable', 'c', 'd'])
  assert.deepEqual(rows.map(item => item.props?.notice), [false, undefined, true, true])
})

test('queue summaries show peer and notice titles without the transport envelope', async () => {
  const { relayInput } = await import('../src/message-pages.js')
  const scope = {
    h: (_, props, ...children) => children.join(''),
    useNames: () => () => 'Parent',
    textContent: content => content[0].text,
  }
  vm.runInNewContext(source.slice(source.indexOf('  const kodeRelayPattern'), source.indexOf('  let namesSnapshot'))
    + source.slice(source.indexOf('  function QueueSummary'), source.indexOf('  function useDirectory')), scope)
  for (const notice of [true, false]) {
    const row = relayInput({ id: 'msg', source: { node_id: 'local', session_id: notice ? 'kode:notice:watch' : 'sender' },
      title: 'Review', content: 'Long body' }, 'item')
    const display = scope.QueueSummary({ row, notice })
    assert.match(display, notice ? /关注.*Review/ : /Parent.*Review/)
    assert.doesNotMatch(display, /Kode session message|Long body/)
  }
})

test('withdrawal UI confirms with the user and only reports success after removal', async () => {
  const calls = []
  let current = 'loading', effect, confirmed = false
  const scope = {
    h: (type, props, label) => ({ type, props, label }),
    useState: initial => initial === 'loading' ? [current, value => { current = value }] : ['', () => {}],
    useEffect: fn => { effect = fn },
    kodeT: key => key, confirm: () => confirmed,
    fetchHost: async (path, options) => {
      calls.push([path, JSON.parse(options.body)])
      return { ok: true, state: calls.length === 1 ? null : 'requested' }
    },
    parseHostJson: response => response,
    clearTimeout, setTimeout,
  }
  vm.runInNewContext(source.slice(source.indexOf('  function WithdrawMessage'), source.indexOf('  function MessagingTool(')), scope)
  const render = () => scope.WithdrawMessage({ id: 'msg', sessionId: 'sender' })
  render()
  effect()
  await new Promise(resolve => setImmediate(resolve))
  const button = render()
  button.props.onClick()
  assert.equal(current, null)
  confirmed = true
  button.props.onClick()
  render()
  effect()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls[1], ['/api/kode/dispatch/cancellation', { message_id: 'msg', source_session: 'sender', request: true }])
  assert.equal(render().label, '撤回请求处理中')
  current = 'cancel_unconfirmed'
  assert.match(render().label, /未确认/)
  current = 'queued_removed'
  assert.equal(render().label, '已撤回')
})
