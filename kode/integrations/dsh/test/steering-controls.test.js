import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readAgentClientSource()
const stylesSource = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
function controls(transport) {
  const h = (type, props, ...children) => ({
    type,
    props: children.length
      ? { ...(props ?? {}), children: children.length === 1 ? children[0] : children }
      : { ...(props ?? {}) },
  })
  const scope = {
    h,
    transport,
    kodeT: text => text,
    textContent: content => typeof content === 'string' ? content : content?.[0]?.text ?? '',
    deliveryStatusLabels: { queued: '已入队', received: '已到达目标节点', delivering: '正在投递', accepted: '已交给目标会话', uncertain: '投递结果待确认', rejected: '已拒绝', expired: '已过期' },
    IconPaperPlaneOutlineRegular: 'IconPaperPlaneOutlineRegular',
    IconMailReadOutlineRegular: 'IconMailReadOutlineRegular',
    useMemo: fn => fn(),
    useEffect: fn => fn(),
    React: {
      Fragment: Symbol.for('react.fragment'),
      isValidElement: node => Boolean(node && typeof node === 'object' && node.type && node.props),
      cloneElement: (node, props, children) => h(node.type, { ...node.props, ...props, children: arguments.length >= 3 ? children : node.props.children }),
    },
  }
  scope.React.cloneElement = (node, props, ...children) => h(node.type, {
    ...node.props,
    ...props,
    children: children.length === 0 ? node.props.children : children.length === 1 ? children[0] : children,
  })
  const between = (from, to) => {
    const start = source.indexOf(from)
    assert.notEqual(start, -1, `missing start marker: ${from}`)
    const end = source.indexOf(to, start)
    assert.notEqual(end, -1, `missing end marker: ${to}`)
    return source.slice(start, end)
  }
  vm.runInNewContext([
    between('  const kodeRelayPattern', '  let namesSnapshot'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function SteeringControls', '  function useDirectory'),
  ].join('\n'), scope)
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

test('mixed queue keeps FIFO and replaces protected row contents with relay lead icon and summary', () => {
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
  assert.deepEqual(rows.map(item => Array.isArray(item) ? item[1].props?.row.id : item), ['a', 'editable', 'c', 'd'])
  assert.deepEqual(rows.map(item => Array.isArray(item) ? item[1].props?.notice : undefined), [false, undefined, true, true])
  assert.deepEqual(rows.map(item => Array.isArray(item) ? item[0].props?.className : undefined), ['kode-queue-lead', undefined, 'kode-queue-lead', 'kode-queue-lead'])
})

test('protected rows swap lead icon to relayIcon (received/reply/sent/replied/notice) and reuse DSH queue actions with edit disabled', async () => {
  const { relayInput } = await import('../src/message-pages.js')
  const Fragment = Symbol.for('react.fragment')
  const Tooltip = 'Tooltip'
  const lead = { type: 'span', props: { className: '_7yHdaG_lead', 'aria-hidden': true, children: { type: 'IconQueueOutlineRegular', props: {} } } }
  const attachments = { type: 'span', props: { className: '_7yHdaG_attachments', children: [{ type: 'img', props: { className: '_7yHdaG_thumb' } }] } }
  const iconFor = { 'queue.edit': 'IconEditOutlineRegular', 'queue.remove': 'IconTrashOutlineRegular', 'queue.steer': 'IconSendOutlineRegular' }
  const makeNativeRow = (row, single, handlers = {}) => ({
    type: 'li',
    key: row.id,
    props: {
      className: '_7yHdaG_row',
      children: [
        single && lead,
        { type: Fragment, props: { children: [attachments, { type: 'span', props: { className: '_7yHdaG_preview', children: 'raw envelope' } }] } },
        { type: 'div', props: { className: '_7yHdaG_actions', children: ['queue.edit', 'queue.remove', 'queue.steer'].map(label =>
          ({
            type: Tooltip,
            props: {
              label,
              disabled: false,
              children: {
                type: 'button',
                props: {
                  type: 'button',
                  className: '_7yHdaG_action',
                  'aria-label': label,
                  onClick: handlers[label] ?? (() => {}),
                  children: { type: iconFor[label], props: { size: 14 } },
                },
              },
            },
          })) } },
      ],
    },
  })

  // 1. Single incoming relay row: replaces native .lead with IconMailReadOutlineRegular, keeps native 3-button actions with edit disabled.
  const fired = []
  const relayRow = relayInput({
    id: 'msg-in',
    source: { node_id: 'local', session_id: 'peer' },
    title: 'Inbound Request',
    content: 'Please review',
  }, 'r1')
  const singleTree = controls()({
    native: () => ({
      type: 'div',
      props: {
        'data-queue-dock': '',
        children: {
          type: 'ul',
          props: {
            children: [makeNativeRow(relayRow, true, {
              'queue.edit': () => fired.push('edit'),
              'queue.remove': () => fired.push('remove'),
              'queue.steer': () => fired.push('steer'),
            })],
          },
        },
      },
    }),
    useProjection: key => key === 'inbox' ? { 'next-turn': [relayRow] } : { type: 'codex' },
    t: key => key,
  })
  const adaptedSingle = singleTree.props.children.props.children[0]
  assert.equal(adaptedSingle.props.className, '_7yHdaG_row kode-queue-row-relay')
  assert.equal(adaptedSingle.props['data-relay-kind'], 'incoming')
  assert.equal(adaptedSingle.props.children.length, 3)

  // Left lead slot keeps DSH _7yHdaG_lead class + kode-queue-lead and renders relayIcon('incoming').
  const leadSlot = adaptedSingle.props.children[0]
  assert.equal(leadSlot.props.className, '_7yHdaG_lead kode-queue-lead')
  assert.equal(leadSlot.props['aria-hidden'], true)
  const leadIcon = leadSlot.props.children
  assert.equal(leadIcon.props.className, 'kode-relay-icon')
  assert.equal(leadIcon.props['data-relay-kind'], 'incoming')
  assert.equal(leadIcon.props.children.type, 'IconMailReadOutlineRegular')

  // Center keeps attachments + preview slot with QueueSummary.
  const fragmentChildren = adaptedSingle.props.children[1].props.children
  assert.equal(fragmentChildren[0], attachments)
  assert.equal(fragmentChildren[1].props.className, '_7yHdaG_preview kode-queue-preview')
  assert.equal(fragmentChildren[1].props.children.props.row, relayRow)
  assert.equal(fragmentChildren[1].props.children.props.notice, false)

  // Right actions reuse native DSH _7yHdaG_actions with exact button order [edit, remove, steer] & SVG icons.
  const actionsWrap = adaptedSingle.props.children[2]
  assert.equal(actionsWrap.props.className, '_7yHdaG_actions')
  const [editTip, removeTip, steerTip] = actionsWrap.props.children
  const [editBtn, removeBtn, steerBtn] = [editTip.props.children, removeTip.props.children, steerTip.props.children]
  assert.deepEqual([editBtn, removeBtn, steerBtn].map(b => b.props['aria-label']), ['queue.edit', 'queue.remove', 'queue.steer'])
  assert.deepEqual([editBtn, removeBtn, steerBtn].map(b => b.props.children.type), ['IconEditOutlineRegular', 'IconTrashOutlineRegular', 'IconSendOutlineRegular'])

  // Edit button is grayed-out and disabled with clear title, Tooltip disabled, and zero click side effects.
  assert.equal(editTip.props.disabled, true)
  assert.equal(editBtn.props.disabled, true)
  assert.equal(editBtn.props['aria-disabled'], 'true')
  assert.match(editBtn.props.className, /_7yHdaG_action/)
  assert.match(editBtn.props.className, /kode-queue-action-disabled/)
  assert.equal(editBtn.props.title, '会话通信消息不支持编辑')
  assert.equal(editBtn.props.onClick, undefined)
  editBtn.props.onClick?.()
  assert.deepEqual(fired, [])

  // Remove and steer remain active and wired to their native handlers on capable Agent.
  assert.equal(removeTip.props.disabled, false)
  assert.equal(removeBtn.props.disabled, undefined)
  removeBtn.props.onClick()
  assert.equal(steerTip.props.disabled, false)
  assert.equal(steerBtn.props.disabled, undefined)
  steerBtn.props.onClick()
  assert.deepEqual(fired, ['remove', 'steer'])

  // 2. Multi-item queue covering incoming reply (with green reply corner badge), sent (paper plane + ring badge),
  //    replied (paper plane), notice (open mail + notice edit tooltip), and regular user row on unsupported Agent.
  const replyRow = relayInput({
    id: 'msg-reply',
    in_reply_to: 'msg-orig',
    source: { node_id: 'local', session_id: 'peer' },
    title: 'Reply Title',
    content: 'Done',
  }, 'r-reply')
  const sentRow = {
    id: 'r-sent',
    direction: 'sent',
    status: 'queued',
    source: { kind: 'agent-message', form: 'relay', direction: 'sent', targetSessionId: 'kode:local:peer', title: 'Outbound Task' },
    content: [{ type: 'text', text: 'Outbound Task' }],
  }
  const repliedRow = {
    id: 'r-replied',
    direction: 'sent',
    reply: true,
    source: { kind: 'agent-message', form: 'relay', direction: 'sent', reply: true, targetSessionId: 'kode:local:peer', title: 'Outbound Reply' },
    content: [{ type: 'text', text: 'Outbound Reply' }],
  }
  const noticeRow = {
    id: 'r-notice',
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kode:local:kode:notice:watch', title: 'CI Passed' },
    content: [{ type: 'text', text: 'CI Passed' }],
  }
  const userRow = { id: 'u1', source: { kind: 'user' } }
  const multiQueue = [replyRow, sentRow, repliedRow, noticeRow, userRow]
  const multiTree = controls()({
    native: () => ({ type: 'ul', props: { children: multiQueue.map(row => makeNativeRow(row, false)) } }),
    useProjection: key => key === 'inbox' ? { 'next-turn': multiQueue } : { type: 'custom' },
    t: key => key,
  })
  const [adaptedReply, adaptedSent, adaptedReplied, adaptedNotice, adaptedUser] = multiTree.props.children

  // Incoming reply row gets inserted .kode-queue-lead with IconMailReadOutlineRegular + reply badge.
  assert.equal(adaptedReply.props.children[0].props.className, 'kode-queue-lead')
  const replyGlyph = adaptedReply.props.children[0].props.children
  assert.equal(replyGlyph.props['data-relay-kind'], 'reply')
  assert.equal(replyGlyph.props.children[0].type, 'IconMailReadOutlineRegular')
  assert.equal(replyGlyph.props.children[1].props['data-badge'], 'reply')

  // Sent row gets IconPaperPlaneOutlineRegular + ring badge.
  const sentGlyph = adaptedSent.props.children[0].props.children
  assert.equal(sentGlyph.props['data-relay-kind'], 'sent')
  assert.equal(sentGlyph.props.children[0].type, 'IconPaperPlaneOutlineRegular')
  assert.equal(sentGlyph.props.children[1].props['data-badge'], 'ring')

  // Replied outbound row gets IconPaperPlaneOutlineRegular without reply-return badge.
  const repliedGlyph = adaptedReplied.props.children[0].props.children
  assert.equal(repliedGlyph.props['data-relay-kind'], 'replied')
  assert.equal(repliedGlyph.props.children.type, 'IconPaperPlaneOutlineRegular')

  // Notice row gets IconMailReadOutlineRegular + notice-specific edit disabled title + steer disabled on unsupported Agent.
  const noticeGlyph = adaptedNotice.props.children[0].props.children
  assert.equal(noticeGlyph.props['data-relay-kind'], 'incoming')
  assert.equal(noticeGlyph.props.children.type, 'IconMailReadOutlineRegular')
  const noticeActions = adaptedNotice.props.children[2].props.children.map(tip => tip.props.children)
  assert.equal(noticeActions[0].props.disabled, true)
  assert.equal(noticeActions[0].props['aria-disabled'], 'true')
  assert.equal(noticeActions[0].props.title, '系统提醒消息不支持编辑')
  assert.equal(noticeActions[1].props.disabled, undefined)
  assert.equal(noticeActions[2].props.disabled, true)
  assert.equal(noticeActions[2].props['aria-disabled'], 'true')

  // User row keeps its actions container, with only steer disabled on unsupported Agent.
  const userActions = adaptedUser.props.children[2].props.children.map(tip => tip.props.children)
  assert.equal(userActions.length, 3)
  assert.equal(userActions[0].props.disabled, undefined)
  assert.equal(userActions[1].props.disabled, undefined)
  assert.equal(userActions[2].props.disabled, true)
})

test('queue summaries show structured source and summary text without readonly pill or full-width space concatenation', async () => {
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
    assert.match(root.text, notice ? /关注.*Review/ : /Parent.*Review/)
    assert.doesNotMatch(root.text, /只读|Kode session message|Long body|\u3000|·/)
    assert.deepEqual(nodes.map(n => n.props?.className), [
      'kode-queue-source',
      'kode-queue-text',
      'kode-queue-summary',
    ])
  }
})

test('session communication cards omit the withdraw button while preserving historical delivery and reply statuses', () => {
  assert.equal(source.includes('function WithdrawMessage'), false)
  const calls = []
  const directory = {
    nodeId: 'local',
    sessions: [{ address: { node_id: 'local', session_id: 'peer' }, title: '评审助手' }],
    error: '',
  }
  const sessions = { list: { subscribe() {}, getSnapshot: () => ({ byId: { sender: { title: '当前会话' }, peer: { title: '评审助手' } } }) } }
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children })
  const between = (from, to) => {
    const start = source.indexOf(from)
    assert.notEqual(start, -1, `missing start marker: ${from}`)
    const end = source.indexOf(to, start)
    assert.notEqual(end, -1, `missing end marker: ${to}`)
    return source.slice(start, end)
  }
  const scope = {
    h,
    kodeT: (key, params) => params ? key.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? '') : key,
    React: { Fragment: 'fragment' },
    useSyncExternalStore: (_sub, get) => get(),
    useState: initial => [initial, () => {}],
    useEffect: fn => fn(),
    useMemo: fn => fn(),
    refreshNames() {},
    namesStore: { subscribe() {}, getSnapshot: () => directory },
    fetchHost: path => { calls.push(path); throw new Error(`unexpected fetchHost(${path})`) },
    textContent: content => typeof content === 'string' ? content : content?.[0]?.text ?? '',
    cardKey: id => id,
    PanelList: 'PanelList',
    SessionPanelRow: 'SessionPanelRow',
    PanelMarkdown: 'PanelMarkdown',
    Failure: 'Failure',
    SessionImages: 'SessionImages',
    RelayEchoVisibility: 'RelayEchoVisibility',
    IconPaperPlaneOutlineRegular: 'plane',
    IconMailReadOutlineRegular: 'mail-read',
    IconChevronDownOutlineRegular: 'chevron',
  }
  vm.runInNewContext([
    between('  const deliveryStatusLabels =', '\n') + '\n',
    between('  function relayTitlePrefix(', '  let namesSnapshot ='),
    between('  function useNames(', '  // Presentation only'),
    between('  const relayKinds = {', '  // Agent prose reads'),
    between('  function relayTime(', '  function HistoricalRelay('),
    between('  function relayKind(', '  function KodeCommunication('),
    between('  function MessagingTool(', '  function SessionWorktreeStatus('),
  ].join('\n'), scope)

  const expand = node => !node || typeof node !== 'object' ? node
    : Array.isArray(node) ? node.map(expand)
    : typeof node.type === 'function' ? expand(node.type(node.props))
    : { ...node, children: expand(node.children) }
  const buttonsOf = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(item => buttonsOf(item, out)); return out }
    if (node.type === 'button') out.push(node)
    buttonsOf(node.children, out)
    return out
  }
  const textOf = node => node == null || node === false ? ''
    : typeof node !== 'object' ? String(node)
    : Array.isArray(node) ? node.map(textOf).join('')
    : textOf(node.children)

  const relays = [
    { id: 'm-wait', direction: 'sent', nodeId: 'local', sessionId: 'peer', title: '待回复请求', content: '请看下', status: 'queued' },
    { id: 'm-ans', direction: 'sent', nodeId: 'local', sessionId: 'peer', title: '已答复请求', content: '已处理', status: 'accepted', answered: true },
    { id: 'm-uncertain', direction: 'sent', nodeId: 'local', sessionId: 'peer', title: '待确认消息', content: '网络抖动', status: 'uncertain' },
    { id: 'm-fail', direction: 'sent', nodeId: 'local', sessionId: 'peer', title: '失败消息', content: '拒绝投递', status: 'rejected' },
  ]
  for (const row of relays) {
    const card = expand(scope.MessagingTool({
      toolName: 'kode_sessions_send',
      phase: 'result',
      sessionId: 'sender',
      sessions,
      useDisclosure: () => ({ expanded: true, setExpanded() {} }),
      useProjection: () => relays,
      block: {
        isError: false,
        args: { text: key => ({ node_id: row.nodeId, session_id: row.sessionId, title: row.title, content: row.content })[key] },
        content: [{ type: 'text', text: JSON.stringify({ message: { id: row.id, status: row.status, created_at: 1700000000000 } }) }],
      },
    }))
    assert.equal(buttonsOf(card).some(btn => /撤回/.test(textOf(btn))), false)
    assert.doesNotMatch(JSON.stringify(card), /撤回消息|无法确认撤回状态/)
  }

  const waitingCard = expand(scope.MessagingTool({
    toolName: 'kode_sessions_send',
    phase: 'result',
    sessionId: 'sender',
    sessions,
    useDisclosure: () => ({ expanded: true, setExpanded() {} }),
    useProjection: () => relays,
    block: {
      isError: false,
      args: { text: key => ({ node_id: 'local', session_id: 'peer', title: '待回复请求', content: '请看下' })[key] },
      content: [{ type: 'text', text: JSON.stringify({ message: { id: 'm-wait', status: 'queued' } }) }],
    },
  }))
  assert.match(JSON.stringify(waitingCard), /等待对方回复，已入队/)

  const panelTree = scope.CommunicationRows({ sessionId: 'sender', sessions, messages: relays })
  const panelList = panelTree.children.find(child => child?.type === 'PanelList')
  const renderedRows = relays.map(row => panelList.props.renderRow(row).props)
  assert.equal(renderedRows.some(entry => /撤回/.test(JSON.stringify(entry))), false)
  assert.match(renderedRows[0].hint, /等待对方回复，已入队/)
  assert.match(renderedRows[1].hint, /已收到回复/)
  assert.match(renderedRows[2].hint, /投递结果待确认，对方可能已收到/)
  assert.match(renderedRows[3].hint, /未送达：已拒绝/)

  const incoming = expand(scope.RelayCard({
    relay: { id: 'r-in', address: 'local/peer', replyTo: 'm-ans', title: '评审结论', content: '通过' },
    nameOf: scope.useNames(sessions),
    sessionId: 'sender',
    useProjection: () => relays,
  }))
  assert.equal(buttonsOf(incoming).some(btn => /撤回/.test(textOf(btn))), false)
  assert.match(JSON.stringify(incoming), /收到对方回复/)
  assert.deepEqual(calls, [])
})

const CHROME_PATH = resolveChrome()

function extractKodeCss(rawStylesJs) {
  const start = rawStylesJs.indexOf('style.textContent = `')
  assert.ok(start >= 0, 'styles.js defines style.textContent template literal')
  const bodyStart = start + 'style.textContent = `'.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart)
  return rawStylesJs.slice(bodyStart, bodyEnd)
}

test('headless Chrome: relay queue bar renders relay lead icons and DSH queue actions with grayed disabled edit across light and dark themes', { skip: !CHROME_PATH }, async () => {
  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-dsh-relay-queue-chrome-'))
  const chrome = spawn(CHROME_PATH, [
    ...headlessArgs,
    '--no-sandbox',
    '--disable-gpu',
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let ws
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Chrome DevTools startup timeout')), 15000)
      let stderr = ''
      chrome.stderr.on('data', chunk => {
        stderr += chunk.toString()
        const match = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
        if (match) {
          clearTimeout(timeout)
          resolve(match[1])
        }
      })
      chrome.on('exit', code => {
        clearTimeout(timeout)
        reject(new Error(`Chrome exited early (${code}): ${stderr}`))
      })
    })

    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl, 'found Chrome page target')

    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })

    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 960, height: 640, deviceScaleFactor: 2, mobile: false })

    const kodeCss = extractKodeCss(stylesSource)
    const mailSvg = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M2 6.5L7.4 2.45C7.75 2.18 8.24 2.18 8.6 2.45L14 6.5V12.5C14 13.05 13.55 13.5 13 13.5H3C2.45 13.5 2 13.05 2 12.5V6.5Z"/><path d="M2.5 7L8 10.5L13.5 7"/></svg>'
    const planeSvg = '<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M13.5 2.5L2.5 7.2L7 9L8.8 13.5L13.5 2.5Z"/></svg>'
    const editSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8.86 2.2H4.2C3.1 2.2 2.2 3.1 2.2 4.2V11.8C2.2 12.9 3.1 13.8 4.2 13.8H11.8C12.9 13.8 13.8 12.9 13.8 11.8V7.9"/><path d="M7.78 8.24L13.89 2.14"/></svg>'
    const trashSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M3 4.5H13M6 4.5V3H10V4.5M5 4.5L5.5 13H10.5L11 4.5"/></svg>'
    const sendSvg = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2"><path d="M8 14V2.5M3 7.2L8 2.2L13 7.2"/></svg>'

    const rowHtml = (id, kind, iconSvg, badge, sourceText, text) => `
      <li class="_q_row kode-queue-row-relay" data-row-id="${id}" data-relay-kind="${kind}">
        <span class="_q_lead kode-queue-lead" aria-hidden="true">
          <span class="kode-relay-icon" data-relay-kind="${kind}" aria-hidden="true">${iconSvg}${badge ? `<i class="kode-relay-badge" data-badge="${badge}"></i>` : ''}</span>
        </span>
        <span class="_q_preview kode-queue-preview">
          <span class="kode-queue-summary">
            <span class="kode-queue-source">${sourceText}</span>
            <span class="kode-queue-text">${text}</span>
          </span>
        </span>
        <div class="_q_actions">
          <button type="button" class="_q_action kode-queue-action-disabled" data-action="edit" aria-label="编辑排队消息" aria-disabled="true" disabled title="会话通信消息不支持编辑">${editSvg}</button>
          <button type="button" class="_q_action" data-action="remove" aria-label="删除排队消息">${trashSvg}</button>
          <button type="button" class="_q_action" data-action="steer" aria-label="插话发送">${sendSvg}</button>
        </div>
      </li>`

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root {
    --dsw-specific-menu: #f7f8fa;
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-border-l1: rgba(15,23,42,0.12);
    --dsw-alias-interactive-bg-hover: rgba(15,23,42,0.06);
    --dsw-alias-label-primary: #111827;
    --dsw-alias-label-primary-dimmed: #374151;
    --dsw-alias-label-secondary: #4b5563;
    --dsw-alias-label-tertiary: #6b7280;
    --dsw-radius-xs: 4px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 12px;
    --dsw-font-xs-13: 400 13px/20px Inter, -apple-system, BlinkMacSystemFont, sans-serif;
    --dsw-font-family: -apple-system, BlinkMacSystemFont, sans-serif;
  }
  body[data-ds-dark-theme] {
    --dsw-specific-menu: #24262b;
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-layer-1: #1c1d21;
    --dsw-alias-border-l1: rgba(255,255,255,0.12);
    --dsw-alias-interactive-bg-hover: rgba(255,255,255,0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-primary-dimmed: #cbd1d8;
    --dsw-alias-label-secondary: #a2aab4;
    --dsw-alias-label-tertiary: #7e8590;
  }
  body { margin: 24px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family); }
  /* Exact DSH QueueDock.module.css layout rules */
  ._q_dock { box-sizing: border-box; width: 640px; margin: 0 auto; padding: 0 8px; }
  ._q_panel { position: relative; isolation: isolate; overflow: hidden; width: 100%; padding: 2px 0; border-radius: var(--dsw-radius-lg) var(--dsw-radius-lg) 0 0; }
  ._q_panel::before { position: absolute; z-index: -1; inset: 0; border-radius: inherit; background: var(--dsw-specific-menu); content: ''; pointer-events: none; }
  ._q_panel::after { position: absolute; inset: 0; border: 0.5px solid var(--dsw-alias-border-l1); border-bottom: none; border-radius: inherit; content: ''; pointer-events: none; }
  ._q_list { max-height: 180px; overflow-y: auto; margin: 0; padding: 0; list-style: none; }
  ._q_row { box-sizing: border-box; display: flex; align-items: center; gap: 10px; width: 100%; min-height: 36px; padding: 4px 5px 4px 12px; border-radius: var(--dsw-radius-md); }
  ._q_row + ._q_row { box-shadow: inset 0 1px 0 var(--dsw-alias-border-l1); }
  ._q_lead { display: grid; flex: none; place-items: center; color: var(--dsw-alias-label-tertiary); }
  ._q_preview { flex: 1 1 auto; min-width: 0; font: var(--dsw-font-xs-13); color: var(--dsw-alias-label-primary-dimmed); }
  ._q_actions { display: flex; flex: none; align-items: center; gap: 8px; }
  ._q_action { display: grid; flex: none; place-items: center; width: 28px; height: 28px; padding: 0; border: none; border-radius: 999px; background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; }
  ._q_action:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
  ._q_action:disabled { cursor: default; opacity: 0.45; }
  ${kodeCss}
</style>
</head>
<body>
  <div class="_q_dock" data-queue-dock="">
    <div class="_q_panel" id="panel">
      <ul class="_q_list">
        ${rowHtml('in', 'incoming', mailSvg, '', '评审助手', '请帮忙检查排队条样式与禁用态')}
        ${rowHtml('reply', 'reply', mailSvg, 'reply', '子任务 Agent', '汇报：构建与单测已通过')}
        ${rowHtml('sent', 'sent', planeSvg, 'ring', '远端伙伴', '派发任务：验证暗色主题图标对齐')}
      </ul>
    </div>
  </div>
  <script>
    window.__clicks = [];
    document.querySelectorAll('button._q_action').forEach(btn => {
      btn.addEventListener('click', () => {
        window.__clicks.push(btn.closest('li').dataset.rowId + ':' + btn.dataset.action);
      });
    });
  </script>
</body>
</html>`

    const loaded = new Promise(resolve => {
      const onMsg = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.method === 'Page.loadEventFired') {
          ws.removeEventListener('message', onMsg)
          resolve()
        }
      }
      ws.addEventListener('message', onMsg)
    })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await Promise.race([loaded, new Promise(r => setTimeout(r, 300))])

    const evalJs = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    for (const dark of [false, true]) {
      await evalJs(`(() => {
        if (${dark}) document.body.setAttribute('data-ds-dark-theme', '');
        else document.body.removeAttribute('data-ds-dark-theme');
        window.__clicks = [];
      })()`)
      await new Promise(r => setTimeout(r, 60))

      const audit = await evalJs(`(() => {
        const panel = document.getElementById('panel').getBoundingClientRect();
        const dockText = document.querySelector('[data-queue-dock]').textContent;
        const rows = [...document.querySelectorAll('[data-queue-dock] li[data-row-id]')].map(li => {
          const rowRect = li.getBoundingClientRect();
          const lead = li.querySelector('.kode-queue-lead');
          const leadRect = lead.getBoundingClientRect();
          const icon = lead.querySelector('.kode-relay-icon');
          const badge = icon.querySelector('.kode-relay-badge');
          const buttons = [...li.querySelectorAll('._q_actions button._q_action')].map(btn => {
            const rect = btn.getBoundingClientRect();
            const cs = getComputedStyle(btn);
            const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            return {
              action: btn.dataset.action,
              disabled: btn.disabled,
              ariaDisabled: btn.getAttribute('aria-disabled'),
              title: btn.title,
              opacity: Number(cs.opacity),
              cursor: cs.cursor,
              width: rect.width,
              height: rect.height,
              left: rect.left,
              right: rect.right,
              centerY: rect.top + rect.height / 2,
              insidePanel: rect.left >= panel.left - 0.5 && rect.right <= panel.right + 0.5,
              hitSelf: Boolean(hit && (hit === btn || btn.contains(hit))),
            };
          });
          return {
            id: li.dataset.rowId,
            kind: icon.dataset.relayKind,
            leadWidth: leadRect.width,
            leadHeight: leadRect.height,
            leadInsideRow: leadRect.left >= rowRect.left && leadRect.right <= rowRect.right,
            rowCenterY: rowRect.top + rowRect.height / 2,
            leadCenterY: leadRect.top + leadRect.height / 2,
            badgeKind: badge?.dataset.badge ?? null,
            badgeBg: badge ? getComputedStyle(badge).backgroundColor : null,
            buttons,
          };
        });
        return { hasReadonlyText: /只读/.test(dockText), rows };
      })()`)

      assert.equal(audit.hasReadonlyText, false, `dark=${dark}: must not render 只读 text`)
      assert.equal(audit.rows.length, 3)

      for (const row of audit.rows) {
        assert.equal(row.leadWidth, 16, `dark=${dark} ${row.id}: lead width is 16px`)
        assert.equal(row.leadHeight, 16, `dark=${dark} ${row.id}: lead height is 16px`)
        assert.equal(row.leadInsideRow, true, `dark=${dark} ${row.id}: lead fits inside row`)
        assert.ok(Math.abs(row.leadCenterY - row.rowCenterY) <= 1.5, `dark=${dark} ${row.id}: lead vertically centered`)
        assert.deepEqual(row.buttons.map(b => b.action), ['edit', 'remove', 'steer'])

        const [editBtn, removeBtn, steerBtn] = row.buttons
        for (const btn of row.buttons) {
          assert.equal(btn.width, 28, `dark=${dark} ${row.id} ${btn.action}: 28px width`)
          assert.equal(btn.height, 28, `dark=${dark} ${row.id} ${btn.action}: 28px height`)
          assert.equal(btn.insidePanel, true, `dark=${dark} ${row.id} ${btn.action}: inside panel`)
          assert.ok(Math.abs(btn.centerY - row.rowCenterY) <= 1.5, `dark=${dark} ${row.id} ${btn.action}: vertically centered`)
        }
        assert.ok(Math.abs((removeBtn.left - editBtn.right) - 8) <= 0.5, `dark=${dark}: 8px gap edit->remove`)
        assert.ok(Math.abs((steerBtn.left - removeBtn.right) - 8) <= 0.5, `dark=${dark}: 8px gap remove->steer`)

        // Grayed-out disabled edit button assertions.
        assert.equal(editBtn.disabled, true)
        assert.equal(editBtn.ariaDisabled, 'true')
        assert.equal(editBtn.title, '会话通信消息不支持编辑')
        assert.ok(editBtn.opacity <= 0.45 && editBtn.opacity >= 0.3, `dark=${dark}: edit button grayed out (opacity=${editBtn.opacity})`)
        assert.equal(editBtn.cursor, 'not-allowed')

        // Active remove & steer button assertions.
        for (const active of [removeBtn, steerBtn]) {
          assert.equal(active.disabled, false)
          assert.equal(active.opacity, 1)
          assert.equal(active.cursor, 'pointer')
          assert.equal(active.hitSelf, true)
        }
      }

      // Reply badge theme color adapts between light and dark themes.
      const replyRow = audit.rows.find(r => r.id === 'reply')
      assert.equal(replyRow.badgeKind, 'reply')
      assert.equal(replyRow.badgeBg, dark ? 'rgb(63, 185, 80)' : 'rgb(26, 127, 55)')

      // Real CDP clicks on the first row's edit, remove, and steer buttons.
      const firstButtons = audit.rows[0].buttons
      for (const btn of firstButtons) {
        const cx = btn.left + btn.width / 2
        const cy = btn.centerY
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1 })
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1 })
      }
      const clicks = await evalJs('window.__clicks')
      assert.deepEqual(clicks, ['in:remove', 'in:steer'], `dark=${dark}: edit click is no-op while remove & steer fire`)
    }
  } finally {
    try { ws?.close() } catch {}
    chrome.kill('SIGKILL')
    await rm(userDataDir, { recursive: true, force: true })
  }
})
