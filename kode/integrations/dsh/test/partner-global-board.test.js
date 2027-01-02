import { readSection } from '../scripts/client-section.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'

const source = new URL('../src/agent-client/', import.meta.url)
const [board, statusSource, styles, uiPrimitivesSource] = await Promise.all(
  ['bot-board.js', 'bot-status.js', 'styles.js', 'ui-primitives.js'].map(file => readSection(file)),
)
const bots = Array.from({ length: 6 }, (_, i) => ({ id: `b${i}`, name: `Partner ${i}` }))
const task = (bot, status, extra = {}) => ({ id: `${bot}-${status}`, bot, status, kind: 'task', title: `Task for ${bot}`, ...extra })
const hasClass = name => node => node.props.className?.split(' ').includes(name)
const flat = node => Array.isArray(node)
  ? node.flatMap(flat)
  : (node && typeof node === 'object' ? [node, ...(node.children ?? []).flatMap(flat)] : [])

function harness(watchData) {
  const slots = [], chats = [], sessions = []
  let cursor = 0
  const scope = {
    h: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
    kodeT: (key, params) => key.replace(/\{(\w+)\}/g, (_, name) => params[name]),
    useState(initial) {
      const index = cursor++
      if (!(index in slots)) slots[index] = typeof initial === 'function' ? initial() : initial
      return [slots[index], value => { slots[index] = value }]
    },
    useEffect() {},
    useWatches: () => ({ data: watchData }),
    pendingBadges: { question: true },
    TASK_STATUS_OPTIONS: [],
    botsSnapshot: { data: null },
    BotAvatar: 'avatar', Button: 'button', SelectField: 'select', Failure: 'failure',
    Input: ({ icon, className, ...rest }) => scope.h('span', { className }, icon, scope.h('input', rest)),
    KodeTextarea: props => scope.h('textarea', props),
    KodeSearchInput: ({ value = '', onChange, placeholder, label, className }) => scope.h('span', { className: `kode-search-input${className ? ` ${className}` : ''}` },
      scope.h('input', { type: 'search', value, placeholder, 'aria-label': label, onChange: event => onChange?.(event.target.value, event) })),
    IconSearchOutlineRegular: 'search', IconPlusOutlineRegular: 'plus', IconCloseOutlineRegular: 'close',
    WorkspaceAccessDetails: 'workspace-details',
    shortTime: String,
  }
  vm.runInNewContext([uiPrimitivesSource, statusSource, board].join('\n'), scope)
  const expand = node => {
    if (!node || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map(expand)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    return { ...node, children: (node.children ?? []).map(expand) }
  }
  return {
    scope, chats, sessions,
    render(props = {}) {
      cursor = 0
      const view = scope.BotsKanbanBoard({
        data: { bots }, variant: 'global', onOpenBotChat: bot => chats.push(bot.id),
        onOpenSession: id => sessions.push(id), ...props,
      })
      const tree = expand(view)
      return { tree, nodes: flat(tree) }
    },
  }
}

test('summaries combine inbox and pending sessions, and exclude runs covered by tasks', () => {
  const bot = { ...bots[0], main_session_id: 'attention', notification_unread: 2, last_active_at: 42 }
  const watches = {
    unseen: { b0: 3 },
    tasks: [task('b0', 'needs_user', { session_uuid: 'attention' }), task('b0', 'in_progress', { session_uuid: 'work' })],
    runs: [
      { bot: 'b0', status: 'needs_user', session_uuid: 'attention' },
      { bot: 'b0', status: 'running', session_uuid: 'work' },
      { bot: 'b0', status: 'starting', session_uuid: 'extra' },
    ],
  }
  const { scope } = harness(watches)
  const statuses = new Map(['attention', 'nearby'].map(id => [id, { pendingInteraction: { kind: 'question' } }]))
  const [summary] = scope.partnerBoardSummaries([{ ...bot, home: '/partner' }], watches, statuses, { nearby: { cwd: '/partner' } })
  assert.deepEqual([summary.attentionCount, summary.inProgressCount, summary.unreadCount, summary.lastActiveAt], [2, 2, 3, 42])
})

test('avatar and card filters toggle, the chat button is a sibling, and column stacks cap at four', () => {
  const { render, chats, sessions } = harness({
    tasks: [...bots.map(({ id }) => task(id, 'in_progress')), task('b0', 'in_progress', { id: 'duplicate' })],
    runs: [{ id: 'pending', bot: 'b0', status: 'needs_user', session_uuid: 'session' }],
  })
  let { nodes } = render()
  assert.equal(nodes.filter(hasClass('kode-kanban-col')).length, 4)
  const toolbar = nodes.find(n => n.props.role === 'toolbar')
  const avatarItem = toolbar.children.find(hasClass('kode-partner-board-avatar-item'))
  assert.deepEqual(avatarItem.children.map(n => n.type), ['button', 'button'])
  assert.ok(avatarItem.children.every(button => !flat(button).slice(1).some(n => n.type === 'button')))
  avatarItem.children[1].props.onClick()
  assert.deepEqual(chats, ['b0'])
  const stacks = nodes.filter(hasClass('kode-partner-board-col-avatars'))
  assert.ok(stacks.some(stack => stack.children.some(n => n?.children?.includes('+2'))))
  nodes.find(n => n.type === 'button' && n.children.includes('去处理')).props.onClick()
  assert.deepEqual(sessions, ['session'])
  avatarItem.children[0].props.onClick()
  ;({ nodes } = render())
  assert.equal(nodes.filter(hasClass('kode-kanban-card')).length, 3)
  const active = nodes.find(n => n.props['aria-pressed'] === true)
  assert.match(active.props['aria-label'], /Partner 0/)
  active.props.onClick()
  ;({ nodes } = render())
  assert.equal(nodes.filter(hasClass('kode-kanban-card')).length, 8)
  nodes.find(hasClass('kode-partner-board-card-filter')).props.onClick()
  assert.equal(render().nodes.filter(hasClass('kode-kanban-card')).length, 3)
})

test('search and zero tasks retain the four columns and avatar strip', () => {
  const { render } = harness({ tasks: [task('b0', 'in_progress')] })
  render().nodes.find(n => n.type === 'input' && n.props.type === 'search').props.onChange({ target: { value: 'no match' } })
  for (const { nodes } of [render(), harness({ tasks: [] }).render()]) {
    assert.equal(nodes.filter(hasClass('kode-kanban-empty')).length, 4)
    assert.ok(nodes.find(hasClass('kode-partner-board-strip')))
  }
})

test('remote boards default to read-only and hide all task mutations', () => {
  const watchData = { tasks: [
    task('b0', 'in_progress'),
    task('b0', 'needs_user', { kind: 'plan' }),
    task('b1', 'needs_user', { kind: 'outbound', payload: { content: 'Draft' } }),
    task('b2', 'needs_user', { payload: { workspace_access: {} } }),
  ] }
  const { tree, nodes } = harness({ tasks: [task('b4', 'done')] }).render({ host: 'ssh-test', watchData })
  assert.equal(tree.props['data-device-scope'], 'remote')
  for (const name of ['kode-kanban-add', 'kode-task-remove', 'kode-inbox-note', 'kode-partner-board-chat-btn']) {
    assert.equal(nodes.some(hasClass(name)), false, name)
  }
  assert.equal(nodes.some(n => n.type === 'select' || (n.type === 'button' && !n.props.onClick)), false)
  assert.equal(nodes.filter(hasClass('kode-kanban-card')).length, 4)
  assert.equal(nodes.find(n => n.type === 'textarea').props.readOnly, true)
})

test('board styles use theme tokens, responsive columns, and reduced motion', () => {
  assert.match(styles, /\.kode-partner-board-filter\{[^}]*var\(--dsw-alias-bg-module-platform\)/)
  assert.match(styles, /\.kode-partner-board-strip\{[^}]*overflow-x:auto;scrollbar-width:none/)
  assert.match(styles, /\.kode-partner-board button:focus-visible\{[^}]*var\(--dsw-focus-ring-color/)
  for (const width of [900, 620]) assert.ok(styles.includes(`@media (max-width:${width}px){.kode-partner-board .kode-kanban-grid`))
  assert.match(styles, /@media \(prefers-reduced-motion:reduce\)\{\.kode-partner-board-badge\.is-blue,[^}]*animation:none/)
})
