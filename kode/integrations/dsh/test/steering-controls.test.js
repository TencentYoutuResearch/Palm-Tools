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

test('protected rows preserve native QueueDock lead icon, attachments and preview slot while stripping actions', () => {
  const Fragment = Symbol.for('react.fragment')
  const lead = { type: 'span', props: { className: '_7yHdaG_lead', 'aria-hidden': true, children: { type: 'svg', props: {} } } }
  const attachments = { type: 'span', props: { className: '_7yHdaG_attachments', children: [{ type: 'img', props: { className: '_7yHdaG_thumb' } }] } }
  const makeNativeRow = (row, single) => ({
    type: 'li',
    key: row.id,
    props: {
      className: '_7yHdaG_row',
      children: [
        single && lead,
        { type: Fragment, props: { children: [attachments, { type: 'span', props: { className: '_7yHdaG_preview', children: 'raw envelope' } }] } },
        { type: 'div', props: { className: '_7yHdaG_actions', children: ['queue.edit', 'queue.remove', 'queue.steer'].map(label =>
          ({ type: 'span', props: { children: { type: 'button', props: { className: '_7yHdaG_action', 'aria-label': label, onClick() {} } } } })) } },
      ],
    },
  })

  const relayRow = { id: 'r1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:node:s' } }
  const singleTree = controls()({
    native: () => ({ type: 'div', props: { 'data-queue-dock': '', children: { type: 'ul', props: { children: [makeNativeRow(relayRow, true)] } } } }),
    useProjection: key => key === 'inbox' ? { 'next-turn': [relayRow] } : { type: 'codex' },
    t: key => key,
  })
  const adaptedSingle = singleTree.props.children.props.children[0]
  assert.equal(adaptedSingle.props.className, '_7yHdaG_row kode-queue-row-readonly')
  assert.equal(adaptedSingle.props.children.length, 2)
  assert.equal(adaptedSingle.props.children[0], lead)
  const fragmentChildren = adaptedSingle.props.children[1].props.children
  assert.equal(fragmentChildren[0], attachments)
  assert.equal(fragmentChildren[1].props.className, '_7yHdaG_preview kode-queue-preview')
  assert.equal(fragmentChildren[1].props.children.props.row, relayRow)
  assert.equal(fragmentChildren[1].props.children.props.notice, false)

  const userRow = { id: 'u1', source: { kind: 'user' } }
  const multiQueue = [relayRow, userRow]
  const multiTree = controls()({
    native: () => ({ type: 'ul', props: { children: multiQueue.map(row => makeNativeRow(row, false)) } }),
    useProjection: key => key === 'inbox' ? { 'next-turn': multiQueue } : { type: 'custom' },
    t: key => key,
  })
  const [adaptedRelay, adaptedUser] = multiTree.props.children
  assert.equal(adaptedRelay.props.children.length, 2)
  assert.equal(adaptedRelay.props.children[0], false)
  assert.equal(adaptedRelay.props.children[1].props.children[1].props.children.props.row, relayRow)
  // User row keeps its actions container, with only steer disabled on unsupported Agent.
  const userActions = adaptedUser.props.children[2].props.children.map(tip => tip.props.children)
  assert.equal(userActions.length, 3)
  assert.equal(userActions[0].props.disabled, undefined)
  assert.equal(userActions[1].props.disabled, undefined)
  assert.equal(userActions[2].props.disabled, true)
})

test('queue summaries show structured source, summary text and readonly pill without full-width space concatenation', async () => {
  const { relayInput } = await import('../src/message-pages.js')
  const nodes = []
  const scope = {
    h: (type, props, ...children) => {
      const node = { type, props, text: children.map(c => typeof c === 'string' ? c : c?.text ?? '').join('') }
      nodes.push(node)
      return node
    },
    useNames: () => () => 'Parent',
    textContent: content => content[0].text,
  }
  vm.runInNewContext(source.slice(source.indexOf('  const kodeRelayPattern'), source.indexOf('  let namesSnapshot'))
    + source.slice(source.indexOf('  function QueueSummary'), source.indexOf('  function useDirectory')), scope)
  for (const notice of [true, false]) {
    nodes.length = 0
    const row = relayInput({ id: 'msg', source: { node_id: 'local', session_id: notice ? 'kode:notice:watch' : 'sender' },
      title: 'Review', content: 'Long body' }, 'item')
    const root = scope.QueueSummary({ row, notice })
    assert.equal(root.props?.className, 'kode-queue-summary')
    assert.match(root.text, notice ? /关注.*Review.*只读/ : /Parent.*Review.*只读/)
    assert.doesNotMatch(root.text, /Kode session message|Long body|\u3000|·/)
    assert.deepEqual(nodes.map(n => n.props?.className), [
      'kode-queue-source',
      'kode-queue-text',
      'kode-queue-readonly',
      'kode-queue-summary',
    ])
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
