/** Child-session & CLI Subagent pills: separate concept display, live status resolution for unopened child sessions, drill-down, and Kode reports in remote conversations. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { sessionTreeLinks } from '../src/messaging-api.js'
import { emptySessionActivity, foldSessionActivity, sessionActivityView } from '../src/session-activity.js'

function createHarness({ historyEvents = [], devices = [], sessions = [], links = [], localSessions = {}, running = {}, sessionStatuses = new Map(), workspaceDirectory = null, botsData = null } = {}) {
  // Unified node directory fixture: one local node, relay-cloud remote nodes.
  const nodeDirectory = () => [
    { node_id: 'self-dev', display_name: 'Local', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    ...devices.filter(d => d.device_id !== 'self-dev').map(d => ({
      node_id: d.device_id, display_name: d.name, is_local: false, online: d.online,
      preferred_transport: 'cloud', transports: { cloud: { kind: 'account_relay', device_id: d.device_id } },
    })),
  ]
  const opened = []
  let plugin
  const stateMap = new Map()
  let activeKey = 'root'
  let hookCursor = 0
  const requests = []

  const react = {
    Component: class { constructor(props) { this.props = props } },
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState(initial) {
      const slotKey = `${activeKey}#${hookCursor++}`
      if (!stateMap.has(slotKey)) {
        stateMap.set(slotKey, typeof initial === 'function' ? initial() : initial)
      }
      const setter = next => {
        const prev = stateMap.get(slotKey)
        stateMap.set(slotKey, typeof next === 'function' ? next(prev) : next)
      }
      return [stateMap.get(slotKey), setter]
    },
    useEffect(fn, deps) {
      const slotKey = `${activeKey}#eff${hookCursor++}`
      const prev = stateMap.get(slotKey)
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const cleanup = fn()
        stateMap.set(slotKey, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
      }
    },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (subscribe, get) => { subscribe(() => {}); return get() },
  }

  const primitives = new Proxy({}, { get: (_obj, key) => key })

  function expandWithPath(node, path = 'r') {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((item, idx) => expandWithPath(item, `${path}.${idx}`)).filter(v => v !== null)
    if (typeof node.type === 'function') {
      const compKey = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      const prevKey = activeKey, prevCursor = hookCursor
      activeKey = compKey; hookCursor = 0
      try {
        return expandWithPath(node.type.prototype?.render
          ? new node.type({ ...node.props, children: node.children }).render()
          : node.type(node.children?.length ? { ...node.props, children: node.children.length === 1 ? node.children[0] : node.children } : node.props), compKey)
      } finally {
        activeKey = prevKey; hookCursor = prevCursor
      }
    }
    return {
      ...node,
      children: (node.children ?? []).map((child, idx) => expandWithPath(child, `${path}/${idx}`)).filter(v => v !== null),
    }
  }

  return {
    async mount(source) {
      vm.runInNewContext(source, {
        window: {
          addEventListener() {},
          removeEventListener() {},
          matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
          __ModuleLoader__: {
            load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)) },
          },
        },
        document: {
          hidden: false,
          addEventListener() {},
          removeEventListener() {},
          documentElement: { classList: { toggle() {}, remove() {} } },
          createElement: () => ({ remove() {} }),
          head: { append() {} },
        },
        AbortController,
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: () => 0,
        clearInterval() {},
        fetch: async (url, init) => {
          const body = init?.body ? JSON.parse(init.body) : null
          if (body) requests.push({ url: String(url), body })
          if (String(url).includes('/api/kode/account/status')) {
            return { ok: true, json: async () => ({ account_name: 'Alice', connected: true, backends: [{ id: 'b1', kind: 'account_relay', active: true }] }) }
          }
          if (String(url).startsWith('/api/kode/nodes')) {
            const path = String(url).split('?')[0]
            if (path === '/api/kode/nodes') return { ok: true, json: async () => ({ nodes: nodeDirectory() }) }
            if (path.endsWith('/sessions')) return { ok: true, json: async () => ({ sessions }) }
            if (path.includes('/history')) return { ok: true, json: async () => ({ events: historyEvents }) }
            return { ok: true, json: async () => ({ accepted: true }) }
          }
          if (String(url).includes('/api/kode/session-tree')) return { ok: true, json: async () => ({ links }) }
          if (String(url).includes('/api/kode/avatars')) return { ok: true, json: async () => ({ avatars: [] }) }
          if (String(url).includes('/api/kode/bots')) return { ok: true, json: async () => (botsData ?? { bots: [], agents: [] }) }
          if (String(url).includes('view=directory')) return { ok: true, json: async () => (workspaceDirectory ?? { current: 'local', hosts: [], sessions: [] }) }
          return { ok: true, json: async () => ({ current: 'local', hosts: [], sessions: [] }) }
        },
      })

      const registry = []
      const chatShell = { options: { id: 'chat' }, component: () => null, store: {} }
      const mainShell = { options: { name: 'main.conversation' }, component: () => ({ type: 'native-main', props: {}, children: [] }) }
      const sidebarShell = { options: { name: 'sidebar.workspaces' }, component: () => null, store: {} }
      const launcherShell = { options: { name: 'settings.launcher' }, component: () => null }
      const ctx = {
        provide(k, v) { this[k] = v },
        get(k) { return this[k] },
        sessions: {
          list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: localSessions }) },
          subscribe: () => () => {},
          getSnapshot: () => ({ byId: running }),
        },
        uiSession: {
          sessionStatus: {
            subscribe: () => () => {},
            getSnapshot: () => sessionStatuses,
          },
        },
        uiWorkspace: { openSession: async id => { opened.push(id) } },
        remote: { $host: { isLoopback: true } },
        workspaces: {},
        slots: {
          entries: name => [
            ...(name === 'conversation.view' ? [chatShell] : []),
            ...(name === 'main.conversation' ? [mainShell] : []),
            ...(name === 'sidebar.workspaces' ? [sidebarShell] : []),
            ...(name === 'settings.launcher' ? [launcherShell] : []),
            ...registry.filter(r => r.options.name === name),
          ],
          subscribe: () => () => {},
          inject: (_name, cb) => { const r = cb(); if (r?.next) for (const _ of r) {} },
          register: (options, component) => { registry.push({ options, component }); return () => {} },
        },
        inject: (_names, cb) => cb(ctx),
        effect: cb => { cb() },
      }
      plugin.apply(ctx)
      this.mainShell = mainShell
      this.sidebarShell = sidebarShell
      this.registry = registry
      this.opened = opened
      this.ctx = ctx
    },
    render(fn, scope = 'view') {
      activeKey = scope; hookCursor = 0
      return expandWithPath(fn(), scope)
    },
    resetRender(fn, scope = 'view') {
      for (const k of stateMap.keys()) if (k.startsWith(scope)) stateMap.delete(k)
      activeKey = scope; hookCursor = 0
      return expandWithPath(fn(), scope)
    },
    requests,
  }
}

function expand(node) {
  return node
}

function findAll(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function collectText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join(' ')
  if (node.type === 'MarkdownText') return String(node.props.text ?? '')
  if (node.type === 'TerminalBlock') return [node.props.command, node.props.output].filter(Boolean).join('\n')
  return (node.children ?? []).map(collectText).join(' ')
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const className = node => String(node?.props?.className ?? '')

test('local dock renders separate pills for Kode child sessions and CLI subagents, and drills into each', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [
      { child: 'session-helper', parent: 'session-main', kind: 'helper', title: 'Trace audio', created: Date.now() - 65000, started_at: Date.now() - 65000 },
      { child: 'session-done', parent: 'session-main', kind: 'subtask', title: 'Old task', created: 1000, updated_at: 6000, started_at: 1000, last_active_at: 6000 },
      { child: 'session-elsewhere', parent: 'session-other', kind: 'watch', title: 'Not mine', created: 1 },
    ],
    localSessions: { 'session-helper': { title: '追踪音效延迟' } },
    running: { 'session-helper': { running: true } },
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  assert.equal(dock.options.name, 'conversation.input.dock')
  const children = { 'codex-1': { id: 'codex-1', name: 'Audit', kind: 'Explore', task: 'Audit the patch', model: 'gpt-5', status: 'completed', output: 'No findings', startedAt: 1000, updatedAt: 4000 } }
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: key => key === 'kodeNativeSubagents' ? children : undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pills = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')
  assert.equal(pills.length, 1, 'unified pill clearly distinguishes child sessions and CLI subagents')
  assert.equal(pills[0].props['data-pill-state'], 'running')
  assert.equal(pills[0].props['data-has-avatars'], undefined, 'all-anonymous entries fall back to legacy icon')
  assert.equal(findAll(pills[0], n => n.type === 'IconUsersOutlineRegular').length, 1, 'anonymous mixed pill falls back to IconUsersOutlineRegular')
  assert.equal(findAll(pills[0], n => className(n) === 'kode-subagents-live').length, 0, 'legacy 6px blue dot is replaced by A1 aura')
  assert.match(collectText(pills[0]), /1\/2 子会话 · 1 Subagent/)
  assert.equal(findAll(tree, node => className(node) === 'kode-subagents-panel').length, 0, 'the list starts collapsed')

  // Expand unified pill: mixed panel groups into 子会话 and Subagent sections
  pills[0].props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  let rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  assert.deepEqual(rows.map(row => row.props['data-status']), ['working', 'completed', 'completed'])
  assert.equal(findAll(tree, node => node.type === 'small').length, 0, 'redundant kind/status <small> copy is removed')
  assert.match(collectText(rows[0]), /追踪音效延迟[\s\S]*1m \ds/)
  assert.doesNotMatch(collectText(rows[0]), /子会话|运行中/)
  assert.equal(findAll(rows[0], n => className(n) === 'kode-subagents-meta').length, 0)
  assert.match(collectText(rows[1]), /Old task[\s\S]*5s/)
  assert.doesNotMatch(collectText(rows[1]), /子会话|任务|已完成/)
  assert.equal(findAll(rows[1], n => className(n) === 'kode-subagents-meta').length, 0)
  assert.match(collectText(rows[2]), /Audit[\s\S]*gpt-5[\s\S]*3s/)
  assert.doesNotMatch(collectText(rows[2]), /Subagent · Explore|已完成/)
  assert.equal(findAll(rows[2], n => className(n).includes('kode-subagents-agent')).length, 0)
  assert.equal(collectText(findAll(rows[2], n => className(n).includes('kode-subagents-model'))[0]).trim(), 'gpt-5')
  assert.match(collectText(findAll(tree, node => className(node) === 'kode-subagents-panel')[0]), /子会话[\s\S]*Subagent/)

  rows[0].props.onClick()
  await tick()
  assert.deepEqual(h.opened, ['session-helper'], 'a child session opens as its own conversation')

  // Reopen pill and click CLI Subagent row -> opens details modal
  tree = h.render(() => expand(dock.component(props)))
  findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0].props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  rows[2].props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const dialog = findAll(tree, node => node.type === 'Modal')[0]
  assert.ok(dialog, 'a CLI subagent opens its details')
  assert.equal(dialog.props.title, 'Audit')
  assert.match(collectText(dialog), /gpt-5[\s\S]*Audit the patch[\s\S]*No findings/)
})

test('unopened running and awaiting child sessions reflect live status instead of completed', async () => {
  const source = await readAgentClientSource()
  const sessionStatuses = new Map([
    ['child-stream-running', { running: true }],
    ['child-awaiting', { running: true, pendingInteraction: { kind: 'approval' } }],
  ])
  const h = createHarness({
    links: [
      { child: 'child-stream-running', parent: 'session-main', kind: 'subtask', title: 'Feat-Console 用量页', created: Date.now() - 30000 },
      { child: 'child-catalog-running', parent: 'session-main', kind: 'subtask', title: 'Feat-SuperAdmin Portal', created: Date.now() - 40000 },
      { child: 'child-host-running', parent: 'session-main', kind: 'helper', title: 'Background worker', created: Date.now() - 20000, status: 'busy' },
      { child: 'child-awaiting', parent: 'session-main', kind: 'helper', title: 'Needs approval', created: Date.now() - 10000 },
    ],
    // `running` (mounted open tabs) is intentionally empty because the user has never opened any child session!
    running: {},
    localSessions: {
      'child-catalog-running': { title: 'Feat-SuperAdmin Portal', running: true },
    },
    sessionStatuses,
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => ({}) }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]
  assert.match(collectText(pill), /4\/4 子会话/)

  pill.props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  assert.deepEqual(rows.map(row => row.props['data-status']), ['working', 'working', 'working', 'waiting'])
  assert.equal(findAll(tree, node => node.type === 'small').length, 0)
  assert.match(collectText(rows[0]), /Feat-Console 用量页/)
  assert.doesNotMatch(collectText(rows[0]), /子会话|任务|运行中/)
  assert.match(collectText(rows[1]), /Feat-SuperAdmin Portal/)
  assert.doesNotMatch(collectText(rows[1]), /子会话|任务|运行中/)
  assert.match(collectText(rows[3]), /Needs approval/)
  assert.doesNotMatch(collectText(rows[3]), /子会话|等待中/)
})

test('sessionTreeLinks enriches child links with Host agent, catalog, inbox, and runtime session status', () => {
  const doc = {
    links: {
      'dsh-1': { parent: 'main-1', kind: 'subtask', title: 'Task A', created: 100 },
      'thread-uuid-2': { parent: 'main-1', kind: 'subtask', title: 'Task B', created: 200 },
      'tui-3': { parent: 'main-1', kind: 'helper', title: 'TUI Helper', created: 300, child_id: 99 },
    },
  }
  const links = sessionTreeLinks(doc, {
    controllerItems: [
      { sessionId: 'dsh-1', running: false, updatedAt: 5000, projections: { values: { title: 'Task A Live', kodeInbox: { q: ['msg'] }, modelSelection: { next: { model: 'claude-code' }, lastUsed: { model: 'old' } } } } },
      { sessionId: 'dsh-2', running: false, updatedAt: 6000, projections: { values: { title: 'Task B Live' } } },
    ],
    agents: {
      get: id => (id === 'dsh-2' ? { status: 'running', model: { current: () => ({ model: 'configured' }) } } : undefined),
    },
    profiles: {
      binding: id => (id === 'dsh-2' ? { threadId: 'thread-uuid-2', profile: { type: 'claude' } } : { profile: { name: 'Claude Code', type: 'claude' } }),
    },
    runtimeSessions: [
      { id: 99, runtime: 'gui', runtime_session_id: 'tui-3', status: 'busy', title: 'TUI Busy', backend_key: 'codex', model: 'gui-model' },
    ],
  })
  assert.deepEqual(links, [
    { child: 'dsh-1', parent: 'main-1', kind: 'subtask', title: 'Task A Live', agent: 'Claude Code', agent_type: 'claude', model: 'claude-code', created: 100, status: 'busy', updated_at: 5000 },
    { child: 'dsh-2', parent: 'main-1', kind: 'subtask', title: 'Task B Live', agent: 'claude', agent_type: 'claude', model: 'configured', created: 200, status: 'busy', updated_at: 6000 },
    { child: 'tui-3', parent: 'main-1', kind: 'helper', title: 'TUI Busy', agent: 'codex', model: 'gui-model', created: 300, status: 'busy' },
  ])
})

test('a conversation without children shows no pill', async () => {
  const source = await readAgentClientSource()
  const h = createHarness()
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'lonely', sessions: h.ctx.sessions, useProjection: () => ({}) }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  assert.equal(findAll(h.render(() => expand(dock.component(props))), node => className(node).startsWith('kode-subagents')).length, 0)
})

test('remote conversations fold Kode reports and separate child sessions from CLI subagents', async () => {
  const source = await readAgentClientSource()
  const parent = { id: 42, title: '主会话', backend_key: 'claude', cwd: '/srv', status: 'busy', recent_turn_floor: 2000,
    subagents: [{ id: 'tu_1', title: 'Trace rewards', status: 'working', kind: 'Explore', started_at: Date.now() - 1000, prompt: 'Find why', output: '' }] }
  const child = { id: 43, title: '子任务会话', backend_key: 'claude', cwd: '/srv', status: 'idle', parent_session_id: 42, child_kind: 'subtask', child_started_at: 1500, child_last_active_at: 2000 }
  const remoteDevice = { device_id: 'remote-studio', name: 'Studio-Host', online: true }
  const h = createHarness({
    devices: [{ device_id: 'self-dev', name: 'Local', online: true }, remoteDevice],
    sessions: [parent, child,
      { ...child, id: 44, title: 'Old alias task', child_last_active_at: 1999, updated_at: 9999 },
      { ...child, id: 45, title: 'Archived', child_archived: true, status: 'busy' },
      { ...child, id: 46, title: 'Awaiting approval', status: 'waiting', child_last_active_at: 1999 },
    ],
    historyEvents: [
      { ts: 1000, type: 'message', payload: { id: 'r1', role: 'user', text: '【关注 · 企业微信】你在独立会话里完成了这次关注任务…', report: { kind: 'watch', title: '关注 · 企业微信', body: '已更新台账。' } } },
      { ts: 2000, type: 'message', payload: { id: 'u1', role: 'user', text: '真正的用户消息' } },
    ],
  })
  await h.mount(source)
  const switcherLayer = h.registry.find(r => r.options.id === 'kode-device-switcher').component
  for (let i = 0; i < 2; i++) { h.resetRender(() => expand(switcherLayer({ wide: true, children: null }))); await tick() }
  findAll(h.resetRender(() => expand(switcherLayer({ wide: true, children: null }))), n => n.type === 'Menu')[0].props.onSelect('remote-studio')
  const sidebarProps = { wide: true, useSessions: sel => sel({ ids: [], byId: {} }), useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }) }
  h.resetRender(() => expand(h.sidebarShell.component(sidebarProps)))
  await tick()
  const sessionRows = findAll(h.render(() => expand(h.sidebarShell.component(sidebarProps))), n => n.type === 'button' && className(n).includes('kode-remote-session-row'))
  sessionRows.find(row => collectText(row).includes('主会话')).props.onClick()
  h.resetRender(() => expand(h.mainShell.component({})))
  await tick()
  let conv = h.render(() => expand(h.mainShell.component({})))

  const bubbles = findAll(conv, n => n.props?.['data-kode-user-bubble'] === true)
  assert.deepEqual(bubbles.map(collectText), ['真正的用户消息'], 'only the human message is a user bubble')
  const report = findAll(conv, n => n.type === 'details' && n.props['data-kode-context'] === 'report')
  assert.equal(report.length, 1, 'the report renders as a folded system card')
  assert.match(collectText(report[0]), /关注 · 企业微信[\s\S]*已更新台账/)
  assert.doesNotMatch(collectText(conv), /你在独立会话里完成了这次关注任务/)

  const pill = findAll(conv, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
  assert.match(collectText(pill), /1\/2 子会话 · 1\/1 Subagent/)
  pill.props.onClick()
  conv = h.render(() => expand(h.mainShell.component({})))
  const rows = findAll(conv, n => n.type === 'button' && className(n) === 'kode-subagents-row')
  assert.doesNotMatch(rows.map(collectText).join(' | '), /Old alias task|Archived/)
  assert.match(rows.map(collectText).join(' | '), /Awaiting approval/)
  const childRow = rows.find(row => collectText(row).includes('子任务会话'))
  assert.equal(findAll(childRow, n => n.type === 'small').length, 0)
  assert.doesNotMatch(collectText(childRow), /子会话 · 任务 · 已完成/)
  const childAgentTag = findAll(childRow, n => className(n).includes('kode-subagents-agent'))[0]
  assert.equal(collectText(childAgentTag).trim(), 'Claude Code')
  assert.equal(childAgentTag.props.title, undefined)
  childRow.props.onClick()
  h.resetRender(() => expand(h.mainShell.component({})))
  await tick()
  conv = h.render(() => expand(h.mainShell.component({})))
  assert.ok(findAll(conv, n => n.type === 'strong' && collectText(n) === '子任务会话').length > 0, 'the child session opens in place')
})

test('the subagent pill is the topmost input dock strip on the y axis', async () => {
  const source = await readAgentClientSource()
  const h = createHarness()
  await h.mount(source)
  const strips = h.registry.filter(row => row.options.name === 'conversation.input.dock')
  const pill = strips.find(row => row.options.id === 'kode-subagents-pill')
  assert.ok(pill, 'subagent pill must be registered in the input dock')
  // DSH registers todo=0, goal=10, queue=20; the dock sorts ascending by order.
  assert.ok(pill.options.order < 0, `must precede DSH todo/goal/queue, got order ${pill.options.order}`)
  for (const strip of strips) {
    if (strip === pill) continue
    assert.ok(pill.options.order < strip.options.order,
      `subagent pill must sit above ${strip.options.id} (order ${strip.options.order})`)
  }
})

test('the dock hides earlier turns and keeps recent and running agents', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [
      { child: 'session-old', parent: 'session-main', kind: 'subtask', title: 'Old task', created: 900, started_at: 900, last_active_at: 1500 },
      { child: 'session-prev', parent: 'session-main', kind: 'subtask', title: 'Prev task', created: 2100, started_at: 2100, last_active_at: 2500 },
      { child: 'session-current', parent: 'session-main', kind: 'helper', title: 'Current task', created: 3100, started_at: 3100, last_active_at: 3200 },
    ],
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const children = {
    old: { id: 'old', name: 'Old agent', status: 'completed', output: '', startSeq: 12, startedAt: 1000, updatedAt: 1500 },
    prev: { id: 'prev', name: 'Prev agent', status: 'completed', output: '', startSeq: 0, startedAt: 1800, updatedAt: 2500 },
    current: { id: 'current', name: 'Current agent', status: 'running', output: '', startSeq: 210, startedAt: 3000, updatedAt: 3200 },
    'old-active': { id: 'old-active', name: 'Background agent', status: 'running', output: '', startSeq: 15, startedAt: 500, updatedAt: 3200 },
  }
  const turnOutline = [{ turn: 1, seq: 10 }, { turn: 2, seq: 100 }, { turn: 3, seq: 200 }]
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions,
    useProjection: key => key === 'kodeNativeSubagents' ? children : key === 'turnOutline' ? turnOutline : key === 'kodeSessionActivity' ? { recent_turn_floor: 2000 } : undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]
  assert.match(collectText(pill), /2 子会话 · 2\/3 Subagent/, 'counts cover only recent and running children')

  pill.props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  assert.equal(rows.length, 5)
  const text = rows.map(collectText).join(' | ')
  assert.doesNotMatch(text, /Old agent/)
  assert.doesNotMatch(text, /Old task/)
  assert.match(text, /Prev agent|Prev task/)
  assert.match(text, /Current agent|Current task/)
  assert.match(text, /Background agent/, 'an older still-running child is never hidden')

  // Without turn boundaries the dock stays conservative and shows everything.
  const unscoped = { ...props, useProjection: key => key === 'kodeNativeSubagents' ? children : undefined }
  h.resetRender(() => expand(dock.component(unscoped)))
  tree = h.render(() => expand(dock.component(unscoped)))
  assert.match(collectText(findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]), /3 子会话 · 2\/4 Subagent/)
})

test('linked rows use durable activity and exclude archived children', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [
      { child: 'old', parent: 'session-main', kind: 'subtask', title: 'Old task', created: 900, started_at: 900, last_active_at: 1500, updated_at: 9999, recent_floor: 2000 },
      { child: 'prev', parent: 'session-main', kind: 'subtask', title: 'Prev task', created: 2100, started_at: 2100, last_active_at: 2500, recent_floor: 2000 },
      { child: 'current', parent: 'session-main', kind: 'helper', title: 'Current task', created: 3100, started_at: 3100, last_active_at: 3200, recent_floor: 2000 },
      { child: 'archived', parent: 'session-main', kind: 'helper', title: 'Archived task', created: 3300, started_at: 3300, last_active_at: 3400, recent_floor: 2000, archived: true },
      { child: 'old-running', parent: 'session-main', kind: 'helper', title: 'Still working', created: 800, started_at: 800, recent_floor: 2000 },
    ],
    running: { 'old-running': { running: true } },
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions,
    useProjection: key => key === 'turnOutline' ? [{ turn: 1, seq: 10 }, { turn: 2, seq: 100 }, { turn: 3, seq: 200 }] : undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]
  assert.match(collectText(pill), /1\/3 子会话/, 'completed child sessions appear without a CLI subagent')
  assert.match(pill.props['aria-label'], /1\/3 个子会话运行中/)
  pill.props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const text = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row').map(collectText).join(' | ')
  assert.doesNotMatch(text, /Archived task/)
  assert.doesNotMatch(text, /Old task/)
  assert.match(text, /Still working/, 'an older still-running child is never hidden')
  assert.match(text, /Prev task/); assert.match(text, /Current task/)
})

test('missing real activity shows an em dash instead of a zero-second duration', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [{ child: 'unknown-activity', parent: 'session-main', kind: 'helper', title: 'No activity', created: 1000, updated_at: 6000 }],
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0].props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const row = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')[0]
  assert.match(collectText(row), /No activity[\s\S]*—/)
  assert.doesNotMatch(collectText(row), /0s/)
})

test('sessionTreeLinks hides archived links even when the runtime row is filtered out', () => {
  const doc = { links: { 'dsh-1': { parent: 'main-1', kind: 'helper', title: 'Trace', created: 100 } } }
  const links = sessionTreeLinks(doc, { archivedIds: ['dsh-1'] })
  assert.equal(links[0].archived, true)
})

test('sessionTreeLinks exports the shared child activity and archive projection', () => {
  const doc = { links: { 'dsh-1': { parent: 'main-1', kind: 'helper', title: 'Trace', created: 100 } } }
  const links = sessionTreeLinks(doc, {
    controllerItems: [{ sessionId: 'dsh-1', updatedAt: 5000 }],
    runtimeSessions: [{ runtime: 'dsh', runtime_session_id: 'dsh-1', child_started_at: 1000, child_last_active_at: 4500,
      child_recent_floor: 2000, child_archived: true }],
  })
  assert.deepEqual(links, [{ child: 'dsh-1', parent: 'main-1', kind: 'helper', title: 'Trace', agent: null, model: null, created: 100,
    status: 'idle', updated_at: 5000, started_at: 1000, last_active_at: 4500, recent_floor: 2000, archived: true }])
})

test('sessionTreeLinks uses the projected main session for stale parent aliases', () => {
  const links = sessionTreeLinks({ links: {
    'child-uuid': { parent: 'old-main', parent_id: 6, child_id: 9, kind: 'helper' },
  } }, { runtimeSessions: [
    { id: 6, runtime: 'dsh', runtime_session_id: 'old-main' },
    { id: 7, runtime: 'dsh', runtime_session_id: 'current-main', bot_kind: 'main' },
    { id: 9, runtime: 'dsh', runtime_session_id: 'child', session_uuid: 'child-uuid', parent_session_id: 7 },
  ] })
  assert.equal(links[0].parent, 'current-main')
  assert.equal(links[0].child, 'child')
})

test('linked descendants are filtered from the workspace sidebar without a disclosure', async () => {
  const source = await readFile(new URL('../src/agent-client/bot-profile.js', import.meta.url), 'utf8')
  const scope = vm.createContext({
    h: (type, props, ...children) => ({ type, props, children }),
    kodeT: (label, { n }) => label.replace('{n}', n),
  })
  const start = source.indexOf('  function botChildSessions(')
  const end = source.indexOf('  function BotsNest(', start)
  const botChildSessions = vm.runInContext(
    source.slice(start, end) + '\nbotChildSessions', scope)
  const rows = botChildSessions({ main_session_id: 'main', sessions: [] }, [
    { parent: 'main', child: 'helper', title: 'Completed helper' },
    { parent: 'helper', child: 'nested', title: 'Nested helper' },
    { parent: 'main', child: 'archived', archived: true },
  ])
  assert.deepEqual(Array.from(rows, row => row.id), ['helper', 'nested'])
  const workspace = await readFile(new URL('../src/agent-client/workspace-sidebar.js', import.meta.url), 'utf8')
  assert.doesNotMatch(source + workspace, /SidebarChildSessions/)
  assert.match(workspace, /remoteCss \+ savedCss \+ foldedCss/)
})


test('DSH history preserves the two human turns and real activity on replay', () => {
  const events = [
    { type: 'user/message', time: 1000, data: {} },
    { type: 'user/message', time: 2000, data: { source: { kind: 'user' } } },
    { type: 'user/message', time: 3000, data: {} },
    { type: 'user/message', time: 3250, data: { source: { kind: 'agent-message' } } },
    { type: 'turn/end', time: 3500 },
    { type: 'session/config', time: 9999 },
    { type: 'plugin:kode/subagent-update', time: 9999, data: { at: 3400 } },
  ]
  const replay = events.reduce(foldSessionActivity, emptySessionActivity())
  const firstBatch = events.slice(0, 3).reduce(foldSessionActivity, emptySessionActivity())
  assert.deepEqual(replay, events.slice(3).reduce(foldSessionActivity, firstBatch))
  assert.deepEqual(sessionActivityView(replay), { started_at: 1000, last_active_at: 3500, recent_turn_floor: 2000 })
})

test('SubagentsPill uses IconBranchOutlineRegular for session-only dock, enriches agent/model from catalog/directory/bots, and renders AgentAvatar + shortModelLabel', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [
      { child: 's-catalog', parent: 'session-main', kind: 'subtask', title: 'Catalog child', created: Date.now() - 20000, started_at: Date.now() - 20000, status: 'busy' },
      { child: 's-dir', parent: 'session-main', kind: 'helper', title: 'Directory child', created: Date.now() - 10000, started_at: Date.now() - 10000, status: 'waiting' },
      { child: 's-fail', parent: 'session-main', kind: 'watch', title: 'Failed child', created: 1000, started_at: 1000, last_active_at: 4000, status: 'failed', agent: 'ops-bot', model: 'gemini-2.5-pro-preview-06-05' },
      { child: 's-done', parent: 'session-main', kind: 'subtask', title: 'Done child', created: 2000, started_at: 2000, last_active_at: 5000, agent_type: 'codex', model: 'deepseek-reasoner' },
    ],
    localSessions: {
      's-catalog': {
        title: 'Catalog child',
        agent: { id: 'p-claude', name: 'Claude Code', type: 'claude' },
        projectionValues: { modelSelection: { lastUsed: { model: 'claude-opus-4-6' } } },
      },
      's-dir': {
        title: 'Directory child',
        agent_id: 'p-buddy',
        model: 'claude-sonnet-4-6-20260514',
      },
    },
    workspaceDirectory: {
      current: 'local',
      hosts: [{
        id: 'local',
        sessions: [
          { id: 's-dir', agent: { id: 'p-buddy', name: 'Team Buddy', type: 'codebuddy', avatar: { id: 'gallery/buddy' } } },
        ],
      }],
    },
    botsData: {
      bots: [{ id: 'bot-1', backend_key: 'codebuddy', sessions: [{ id: 's-dir', agent_id: 'p-buddy', agent_type: 'codebuddy' }] }],
      agents: [{ profile_id: 'p-buddy', name: 'Team Buddy', type: 'codebuddy', backend_key: 'codebuddy' }],
    },
  })
  await h.mount(source)

  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]
  assert.equal(pill.props['data-pill-state'], 'awaiting', 'awaiting outranks failed, running, and idle')
  assert.equal(pill.props['data-has-avatars'], '', 'identified child sessions render B1 avatar stack')
  const pillSlots = findAll(pill, n => className(n) === 'kode-subagents-stack-slot')
  assert.equal(pillSlots.length, 3, 'B1 avatar stack caps at 3 visible avatars')
  assert.deepEqual(pillSlots.map(slot => slot.props['data-entry-state']), ['awaiting', 'failed', 'running'])
  assert.equal(collectText(findAll(pill, n => className(n) === 'kode-subagents-stack-overflow')[0]).trim(), '+1')

  pill.props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  assert.equal(rows.length, 4)

  const byTitle = title => rows.find(row => collectText(row).includes(title))

  const catalogRow = byTitle('Catalog child')
  const catalogAvatar = findAll(catalogRow, n => className(n) === 'kode-agent-avatar')[0]
  assert.ok(catalogAvatar, 'child session renders AgentAvatar')
  assert.equal(catalogAvatar.props['data-avatar-state'], 'running')
  assert.equal(catalogAvatar.props['data-avatar-compact'], undefined, 'subagent rows render full non-compact avatars')
  assert.equal(catalogAvatar.props.style.width, 32)
  assert.equal(catalogAvatar.props.style.height, 32)
  assert.equal(catalogAvatar.props.style['--kode-avatar-dot'], '9px')
  assert.equal(findAll(catalogAvatar, n => className(n) === 'kode-agent-avatar-face').length, 1)
  assert.equal(findAll(catalogAvatar, n => className(n) === 'kode-agent-avatar-dot').length, 1)
  assert.equal(findAll(catalogRow, n => n.type === 'small').length, 0)
  const catalogAgentTag = findAll(catalogRow, n => className(n).includes('kode-subagents-agent'))[0]
  assert.equal(collectText(catalogAgentTag).trim(), 'Claude Code')
  assert.equal(catalogAgentTag.props['data-tone'], 'kind')
  assert.equal(catalogAgentTag.props.title, undefined)
  const catalogTag = findAll(catalogRow, n => className(n).includes('kode-subagents-model'))[0]
  assert.equal(collectText(catalogTag).trim(), 'opus-4.6')
  assert.equal(catalogTag.props['data-tone'], 'version')
  assert.equal(catalogTag.props.title, 'claude-opus-4-6')

  const dirRow = byTitle('Directory child')
  const dirAvatar = findAll(dirRow, n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(dirAvatar.props['data-avatar-state'], 'awaiting')
  assert.equal(dirAvatar.props['data-avatar-compact'], undefined)
  assert.equal(dirAvatar.props.style.width, 32)
  const dirAgentTag = findAll(dirRow, n => className(n).includes('kode-subagents-agent'))[0]
  assert.equal(collectText(dirAgentTag).trim(), 'Team Buddy')
  assert.equal(dirAgentTag.props.title, undefined)
  const dirTag = findAll(dirRow, n => className(n).includes('kode-subagents-model'))[0]
  assert.equal(collectText(dirTag).trim(), 'sonnet-4.6')
  assert.equal(dirTag.props.title, 'claude-sonnet-4-6-20260514')

  const failedRow = byTitle('Failed child')
  const failedAvatar = findAll(failedRow, n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(failedAvatar.props['data-avatar-state'], 'failed')
  assert.equal(failedAvatar.props['data-avatar-compact'], undefined)
  assert.equal(failedAvatar.props.style.width, 32)
  assert.equal(failedAvatar.props['data-avatar-artwork'], 'monogram')
  assert.equal(collectText(failedAvatar).trim(), 'OP')
  const failedAgentTag = findAll(failedRow, n => className(n).includes('kode-subagents-agent'))[0]
  assert.equal(collectText(failedAgentTag).trim(), 'ops-bot')
  assert.equal(failedAgentTag.props.title, undefined)
  const failedTag = findAll(failedRow, n => className(n).includes('kode-subagents-model'))[0]
  assert.equal(collectText(failedTag).trim(), 'gemini-2.5-pro')
  assert.equal(failedTag.props.title, 'gemini-2.5-pro-preview-06-05')

  const doneRow = byTitle('Done child')
  const doneAvatar = findAll(doneRow, n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(doneAvatar.props['data-avatar-state'], 'done')
  assert.equal(doneAvatar.props['data-avatar-compact'], undefined)
  assert.equal(doneAvatar.props.style.width, 32)
  assert.equal(doneAvatar.props.style['--kode-avatar-dot'], '9px')
  const doneAgentTag = findAll(doneRow, n => className(n).includes('kode-subagents-agent'))[0]
  assert.equal(collectText(doneAgentTag).trim(), 'Codex')
  assert.equal(doneAgentTag.props.title, undefined)
  const doneTag = findAll(doneRow, n => className(n).includes('kode-subagents-model'))[0]
  assert.equal(collectText(doneTag).trim(), 'deepseek-r1')
  assert.equal(doneTag.props.title, 'deepseek-reasoner')

  // Styles keep the 32px icon slot unclipped and allow agent/model tags to wrap cleanly.
  assert.match(source, /\.kode-subagents-row\{[^}]*gap:12px;[^}]*padding:8px 10px/)
  assert.match(source, /\.kode-subagents-icon\{[^}]*width:32px;height:32px;/)
  assert.match(source, /\.kode-subagents-icon\[data-avatar\]\{[^}]*overflow:visible/)
  assert.match(source, /\.kode-subagents-icon \.kode-agent-avatar-monogram\{font-size:11px\}/)
  assert.match(source, /\.kode-subagents-meta\{[^}]*flex-wrap:wrap;gap:4px 6px;min-width:0/)
  assert.match(source, /\.kode-subagents-agent,\.kode-subagents-model\{[^}]*max-width:min\(16em,100%\)/)
})

test('SubagentsPill CLI subagent falls back to IconUsersOutlineRegular when no agent info is available, or AgentAvatar when agent info exists', async () => {
  const source = await readAgentClientSource()
  const h = createHarness()
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const children = {
    'cli-unknown': { id: 'cli-unknown', name: 'Unknown Agent', kind: 'Explore', model: 'claude-sonnet-4-6', status: 'running', startedAt: 1000, updatedAt: 2000 },
    'cli-codex': { id: 'cli-codex', name: 'Codex Helper', agent: 'Codex', agent_type: 'codex', kind: 'Plan', model: 'gpt-5.4', status: 'completed', startedAt: 1000, updatedAt: 3000 },
  }
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: key => key === 'kodeNativeSubagents' ? children : undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0]
  assert.equal(pill.props['data-pill-state'], 'running')
  assert.equal(pill.props['data-has-avatars'], '', 'CLI subagent with identity enables B1 avatar stack')
  const pillSlots = findAll(pill, n => className(n) === 'kode-subagents-stack-slot')
  assert.equal(pillSlots.length, 2)
  assert.equal(findAll(pillSlots[0], n => className(n) === 'kode-subagents-stack-fallback').length, 1, 'anonymous running subagent renders fallback slot with status dot')
  assert.equal(findAll(pillSlots[0], n => className(n) === 'kode-subagents-stack-dot')[0]?.props?.['data-st'], 'running')
  assert.equal(findAll(pillSlots[1], n => className(n) === 'kode-agent-avatar')[0]?.props?.['data-avatar-state'], 'idle')
  pill.props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')

  const unknownRow = rows.find(r => collectText(r).includes('Unknown Agent'))
  assert.equal(findAll(unknownRow, n => className(n) === 'kode-agent-avatar').length, 0)
  const fallbackIcons = findAll(unknownRow, n => n.type === 'IconUsersOutlineRegular')
  assert.ok(fallbackIcons.length > 0, 'unknown CLI subagent falls back to IconUsersOutlineRegular')
  assert.equal(fallbackIcons[0].props.size, 16)
  assert.equal(findAll(unknownRow, n => className(n).includes('kode-subagents-agent')).length, 0, 'no synthetic Agent tag when agent info is absent')
  assert.equal(collectText(findAll(unknownRow, n => className(n).includes('kode-subagents-model'))[0]).trim(), 'sonnet-4.6')

  const codexRow = rows.find(r => collectText(r).includes('Codex Helper'))
  const codexAvatar = findAll(codexRow, n => className(n) === 'kode-agent-avatar')[0]
  assert.ok(codexAvatar, 'CLI subagent with agent info renders AgentAvatar')
  assert.equal(codexAvatar.props['data-avatar-state'], 'done')
  assert.equal(codexAvatar.props['data-avatar-compact'], undefined)
  assert.equal(codexAvatar.props.style.width, 32)
  assert.equal(codexAvatar.props.style.height, 32)
  assert.equal(codexAvatar.props.style['--kode-avatar-dot'], '9px')
  assert.equal(collectText(findAll(codexRow, n => className(n).includes('kode-subagents-agent'))[0]).trim(), 'Codex')
  assert.equal(collectText(findAll(codexRow, n => className(n).includes('kode-subagents-model'))[0]).trim(), 'gpt-5.4')
})

test('SubagentsPill metadata renders full Agent and model tags without status copy or Agent/模型 titles', async () => {
  const source = await readAgentClientSource()
  const h = createHarness({
    links: [
      { child: 's-both-agy', parent: 'session-main', kind: 'subtask', title: 'Neon Task', status: 'busy', started_at: Date.now() - 15000, agent: 'Antigravity', agent_type: 'antigravity', model: 'gemini-4-neon' },
      { child: 's-both-tcodex', parent: 'session-main', kind: 'helper', title: 'TCodex Task', status: 'idle', started_at: 1000, last_active_at: 6000, agent: 'TCodex', agent_type: 'codex', model: 'deepseek-v4.1-flash' },
      { child: 's-agent-only', parent: 'session-main', kind: 'helper', title: 'Agent Only', status: 'idle', started_at: 1000, last_active_at: 4000, agent: 'antigravity' },
      { child: 's-model-only', parent: 'session-main', kind: 'watch', title: 'Model Only', status: 'idle', started_at: 1000, last_active_at: 3000, model: 'gemini-4-neon' },
      { child: 's-neither', parent: 'session-main', kind: 'helper', title: 'Plain Session', status: 'idle', started_at: 1000, last_active_at: 2000 },
    ],
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = h.render(() => expand(dock.component(props)))
  findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0].props.onClick()
  tree = h.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  assert.equal(rows.length, 5)
  assert.equal(findAll(tree, node => node.type === 'small').length, 0)

  const byTitle = title => rows.find(row => collectText(row).includes(title))
  const tagTexts = row => findAll(row, n => className(n).includes('kode-settings-tag')).map(n => collectText(n).trim())

  const agyRow = byTitle('Neon Task')
  assert.deepEqual(tagTexts(agyRow), ['Antigravity', 'gemini-4-neon'])

  const tcodexRow = byTitle('TCodex Task')
  assert.deepEqual(tagTexts(tcodexRow), ['TCodex', 'deepseek-v4.1-flash'])

  const agentOnlyRow = byTitle('Agent Only')
  assert.deepEqual(tagTexts(agentOnlyRow), ['Antigravity'])

  const modelOnlyRow = byTitle('Model Only')
  assert.deepEqual(tagTexts(modelOnlyRow), ['gemini-4-neon'])

  const neitherRow = byTitle('Plain Session')
  assert.deepEqual(tagTexts(neitherRow), [])
  assert.equal(findAll(neitherRow, n => className(n) === 'kode-subagents-meta').length, 0)

  for (const row of rows) {
    assert.doesNotMatch(collectText(row), /子会话|运行中|已完成|等待中|失败|Agent:|模型:/)
    for (const tag of findAll(row, n => className(n).includes('kode-settings-tag'))) {
      assert.doesNotMatch(collectText(tag), /Agent:|模型:/i)
      if (tag.props.title != null) {
        assert.doesNotMatch(String(tag.props.title), /Agent|模型/i)
      }
    }
  }
})

test('SubagentsPill resolves avatarRules for child sessions and CLI subagents while keeping partner and explicit session avatars prioritized', async () => {
  const source = await readAgentClientSource()
  const baseFetch = createHarness({
    localSessions: { 'session-main': { retainedBy: { mainView: 1 } } },
    links: [
      { child: 's-rule', parent: 'session-main', kind: 'helper', title: 'Opus Worker', status: 'busy', started_at: Date.now() - 5000, agent: 'Claude Code', agent_id: 'claude', agent_type: 'claude', model: 'tclaude-opus-4.6[1m]' },
      { child: 's-explicit', parent: 'session-main', kind: 'helper', title: 'Manual Override', status: 'idle', started_at: 1000, last_active_at: 2000, agent: 'Claude Code', agent_id: 'claude', agent_type: 'claude', model: 'tclaude-opus-4.6[1m]' },
      { child: 's-partner-main', parent: 'session-main', kind: 'helper', title: 'Partner Main', status: 'idle', started_at: 1000, last_active_at: 2000, agent: 'Claude Code', agent_id: 'claude', agent_type: 'claude', model: 'tclaude-opus-4.6[1m]' },
    ],
    workspaceDirectory: {
      current: 'local',
      hosts: [{
        id: 'local',
        sessions: [
          { id: 's-explicit', agent: { id: 'claude', type: 'claude', avatar: { id: 'gallery/manual-override' } }, model: 'tclaude-opus-4.6[1m]' },
        ],
      }],
    },
    botsData: {
      bots: [{ id: 'b-partner', name: '星环守卫', main_session_id: 's-partner-main', avatar: 'gallery/partner-bot', sessions: [{ id: 's-partner-main' }] }],
      agents: [],
    },
  })
  // Inject avatarRules via fetch stub before mounting by patching the harness source call response
  const patchedSource = source.replace(
    "const value = await call({ action: 'avatar-rules-get' }, undefined, false, host)",
    "const value = { avatarRules: [{ id: 'r1', enabled: true, agents: ['*'], models: { families: ['claude-opus'], custom: [] }, avatarId: 'gallery/opus-rule' }] }",
  )
  await baseFetch.mount(patchedSource)
  const dock = baseFetch.registry.find(row => row.options.id === 'kode-subagents-pill')
  const nativeSubagents = {
    sub1: { id: 'sub1', name: 'CLI Opus Subagent', status: 'running', kind: 'agent', agent: 'claude', agent_type: 'claude', model: 'tclaude-opus-4.6[1m]', startedAt: Date.now() - 2000 },
  }
  const props = {
    sessionId: 'session-main',
    sessions: baseFetch.ctx.sessions,
    useProjection: key => (key === 'kodeNativeSubagents' ? nativeSubagents : undefined),
  }
  baseFetch.resetRender(() => expand(dock.component(props)))
  await tick()
  let tree = baseFetch.render(() => expand(dock.component(props)))
  findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-pill')[0].props.onClick()
  tree = baseFetch.render(() => expand(dock.component(props)))
  const rows = findAll(tree, node => node.type === 'button' && className(node) === 'kode-subagents-row')
  const avatarIdOf = title => {
    const row = rows.find(r => collectText(r).includes(title))
    assert.ok(row, `missing row: ${title}`)
    const av = findAll(row, n => className(n) === 'kode-agent-avatar')[0]
    assert.ok(av, `missing avatar in row: ${title}`)
    return av.props['data-avatar-artwork'] === 'gallery' ? findAll(av, n => n.type === 'img')[0]?.props?.src : null
  }
  assert.match(avatarIdOf('Opus Worker') ?? '', /gallery%2Fopus-rule/, 'child session without directory avatar resolves avatarRules')
  assert.match(avatarIdOf('CLI Opus Subagent') ?? '', /gallery%2Fopus-rule/, 'in-process CLI subagent resolves avatarRules')
  assert.match(avatarIdOf('Manual Override') ?? '', /gallery%2Fmanual-override/, 'explicit session override outranks avatarRules')
  assert.match(avatarIdOf('Partner Main') ?? '', /gallery%2Fpartner-bot/, 'partner main session avatar outranks avatarRules')
})

test('a stale numeric child ID does not attach an unrelated DSH runtime to the tree', () => {
  const [link] = sessionTreeLinks({ links: {
    'session-old': { parent: 'session-parent', child_id: 12, kind: 'helper', title: 'Old' },
  } }, { runtimeSessions: [
    { id: 12, runtime: 'dsh', runtime_session_id: 'session-new', session_uuid: 'session-new', title: 'New' },
  ] })
  assert.equal(link.child, 'session-old')
  assert.equal(link.title, 'Old')
})

test('SubagentsPill enforces A1 aggregation priority (awaiting > failed > unread done > running > idle) and degrades green to blue when opened or marked read', async () => {
  const source = await readAgentClientSource()

  async function renderPillState({ links, sessionStatuses = new Map() }) {
    const h = createHarness({ links, sessionStatuses })
    await h.mount(source)
    const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
    const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => undefined }
    h.resetRender(() => expand(dock.component(props)))
    await tick()
    const tree = h.render(() => expand(dock.component(props)))
    const pill = findAll(tree, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
    return { h, dock, props, pill }
  }

  // 1. awaiting > failed > unread done > running > idle
  {
    const { pill } = await renderPillState({
      links: [
        { child: 's-run', parent: 'session-main', kind: 'helper', title: 'Run', status: 'busy', agent_type: 'claude', updated_at: 5000 },
        { child: 's-done', parent: 'session-main', kind: 'helper', title: 'Done', status: 'idle', agent_type: 'codex', updated_at: 4000 },
        { child: 's-fail', parent: 'session-main', kind: 'helper', title: 'Fail', status: 'failed', agent_type: 'cursor', updated_at: 3000 },
        { child: 's-await', parent: 'session-main', kind: 'helper', title: 'Await', status: 'waiting', agent_type: 'antigravity', updated_at: 2000 },
      ],
      sessionStatuses: new Map([['s-done', { completionUnread: true }]]),
    })
    assert.equal(pill.props['data-pill-state'], 'awaiting')
    assert.equal(findAll(pill, n => className(n) === 'kode-subagents-aura-wash').length, 1)
    assert.equal(findAll(pill, n => className(n) === 'kode-subagents-aura-rim').length, 1)
    assert.equal(findAll(pill, n => className(n) === 'kode-subagents-live').length, 0)
    assert.match(pill.props['aria-label'], /1 个等待审核/)
  }

  // 2. failed > unread done > running
  {
    const { pill } = await renderPillState({
      links: [
        { child: 's-run', parent: 'session-main', kind: 'helper', title: 'Run', status: 'busy', agent_type: 'claude', updated_at: 5000 },
        { child: 's-done', parent: 'session-main', kind: 'helper', title: 'Done', status: 'idle', agent_type: 'codex', updated_at: 4000 },
        { child: 's-fail', parent: 'session-main', kind: 'helper', title: 'Fail', status: 'failed', agent_type: 'cursor', updated_at: 3000 },
      ],
      sessionStatuses: new Map([['s-done', { completionUnread: true }]]),
    })
    assert.equal(pill.props['data-pill-state'], 'failed')
    assert.match(pill.props['aria-label'], /1 个失败/)
  }

  // 3. unread done + running -> starts green ('done'), degrades to blue ('running') when user clicks pill to open
  {
    const { h, dock, props, pill } = await renderPillState({
      links: [
        { child: 's-run', parent: 'session-main', kind: 'helper', title: 'Run', status: 'busy', agent_type: 'claude', updated_at: 5000 },
        { child: 's-done', parent: 'session-main', kind: 'helper', title: 'Done', status: 'idle', agent_type: 'codex', updated_at: 4000 },
      ],
      sessionStatuses: new Map([['s-done', { completionUnread: true }]]),
    })
    assert.equal(pill.props['data-pill-state'], 'done', 'unread completion outranks running before opening')
    assert.match(pill.props['aria-label'], /1 个已完成未读/)
    const initialSlots = findAll(pill, n => className(n) === 'kode-subagents-stack-slot')
    assert.deepEqual(initialSlots.map(s => s.props['data-entry-state']), ['done', 'running'], 'unread done sits leftmost before opening')

    // User clicks pill to open -> unread completion is acknowledged, blue running stream takes over
    pill.props.onClick()
    const nextTree = h.render(() => expand(dock.component(props)))
    const nextPill = findAll(nextTree, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
    assert.equal(nextPill.props['data-pill-state'], 'running', 'opening pill degrades green to running blue stream')
    const nextSlots = findAll(nextPill, n => className(n) === 'kode-subagents-stack-slot')
    assert.deepEqual(nextSlots.map(s => s.props['data-entry-state']), ['running', 'idle'], 'running moves leftmost after unread done is read')
  }

  // 4. external unread clear (e.g., user opened child session directly) also degrades green to blue
  {
    const sessionStatuses = new Map([['s-done', { completionUnread: true }]])
    const { h, dock, props, pill } = await renderPillState({
      links: [
        { child: 's-run', parent: 'session-main', kind: 'helper', title: 'Run', status: 'busy', agent_type: 'claude', updated_at: 5000 },
        { child: 's-done', parent: 'session-main', kind: 'helper', title: 'Done', status: 'idle', agent_type: 'codex', updated_at: 4000 },
      ],
      sessionStatuses,
    })
    assert.equal(pill.props['data-pill-state'], 'done')
    sessionStatuses.set('s-done', { completionUnread: false })
    const nextTree = h.render(() => expand(dock.component(props)))
    const nextPill = findAll(nextTree, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
    assert.equal(nextPill.props['data-pill-state'], 'running')
  }

  // 5. all read completed -> idle neutral state with dimmed static avatars
  {
    const { pill } = await renderPillState({
      links: [
        { child: 's-1', parent: 'session-main', kind: 'helper', title: 'Read 1', status: 'idle', agent_type: 'claude', last_active_at: 2000 },
        { child: 's-2', parent: 'session-main', kind: 'helper', title: 'Read 2', status: 'idle', agent_type: 'codex', last_active_at: 4000 },
      ],
    })
    assert.equal(pill.props['data-pill-state'], 'idle')
    const stack = findAll(pill, n => className(n) === 'kode-subagents-stack')[0]
    assert.equal(stack.props['data-all-idle'], '')
    const slots = findAll(stack, n => className(n) === 'kode-subagents-stack-slot')
    assert.equal(slots.length, 2)
    assert.deepEqual(slots.map(s => s.props['data-idle-dim']), ['', ''])
    assert.deepEqual(slots.map(s => findAll(s, n => className(n) === 'kode-agent-avatar')[0]?.props?.['data-avatar-state']), ['idle', 'idle'])
    // Most recently active idle participant (s-2, codex) comes first
    const firstImg = findAll(slots[0], n => n.type === 'img')[0]
    assert.match(firstImg?.props?.src ?? '', /type=codex/)
  }
})

test('SubagentsPill B1 avatar stack sorts by priority + recency, caps at 3 + +N, preserves awaiting base avatar artwork, and follows fallback chain', async () => {
  const source = await readAgentClientSource()

  // 5 entries: verifies priority ordering (yellow > red > green > blue > idle), same-state recency tie-break, max 3 + +2, and full fallback chain
  const h = createHarness({
    links: [
      { child: 's-run-old', parent: 'session-main', kind: 'helper', title: 'Run Old', status: 'busy', agent_type: 'claude', last_active_at: 1000 },
      { child: 's-run-new', parent: 'session-main', kind: 'helper', title: 'Run New', status: 'busy', agent_type: 'codex', last_active_at: 9000 },
      { child: 's-done-new', parent: 'session-main', kind: 'helper', title: 'Done New', status: 'idle', agent: 'ops-bot', last_active_at: 8000 },
      { child: 's-await-old', parent: 'session-main', kind: 'helper', title: 'Await Old', status: 'waiting', agent_type: 'antigravity', last_active_at: 2000 },
      { child: 's-await-new', parent: 'session-main', kind: 'helper', title: 'Await New', status: 'waiting', agent_type: 'claude', last_active_at: 7000 },
    ],
    sessionStatuses: new Map([['s-done-new', { completionUnread: true }]]),
    workspaceDirectory: {
      current: 'local',
      hosts: [{
        id: 'local',
        sessions: [
          { id: 's-await-new', agent: { id: 'claude', type: 'claude', avatar: { id: 'gallery/animated-cat', url: '/api/kode/avatars/media?avatar=gallery%2Fanimated-cat&state=awaiting' } } },
        ],
      }],
    },
  })
  await h.mount(source)
  const dock = h.registry.find(row => row.options.id === 'kode-subagents-pill')
  const props = { sessionId: 'session-main', sessions: h.ctx.sessions, useProjection: () => undefined }
  h.resetRender(() => expand(dock.component(props)))
  await tick()
  const tree = h.render(() => expand(dock.component(props)))
  const pill = findAll(tree, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
  assert.equal(pill.props['data-pill-state'], 'awaiting')
  const slots = findAll(pill, n => className(n) === 'kode-subagents-stack-slot')
  assert.equal(slots.length, 3, 'max 3 avatars shown')
  assert.deepEqual(slots.map(s => s.props.style.zIndex), [3, 2, 1], 'leftmost highest priority slot has highest z-index')
  assert.deepEqual(slots.map(s => s.props['data-entry-state']), ['awaiting', 'awaiting', 'done'])
  assert.equal(collectText(findAll(pill, n => className(n) === 'kode-subagents-stack-overflow')[0]).trim(), '+2')

  // Slot 0: newest awaiting (s-await-new) retains custom gallery avatar artwork without overwriting face
  const slot0Avatar = findAll(slots[0], n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(slot0Avatar.props['data-avatar-state'], 'awaiting')
  assert.equal(slot0Avatar.props['data-avatar-artwork'], 'gallery')
  assert.equal(slot0Avatar.props.style.width, 20)
  assert.match(findAll(slot0Avatar, n => n.type === 'img')[0]?.props?.src ?? '', /animated-cat/)

  // Slot 1: older awaiting (s-await-old) renders CLI brand icon (antigravity)
  const slot1Avatar = findAll(slots[1], n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(slot1Avatar.props['data-avatar-artwork'], 'icon')
  assert.match(findAll(slot1Avatar, n => n.type === 'img')[0]?.props?.src ?? '', /type=antigravity/)

  // Slot 2: unread done custom agent (ops-bot) falls back to 2-letter monogram 'OP'
  const slot2Avatar = findAll(slots[2], n => className(n) === 'kode-agent-avatar')[0]
  assert.equal(slot2Avatar.props['data-avatar-state'], 'done')
  assert.equal(slot2Avatar.props['data-avatar-artwork'], 'monogram')
  assert.equal(collectText(slot2Avatar).trim(), 'OP')

  // All-anonymous session-only fallback -> IconBranchOutlineRegular (no avatar stack)
  const anonHarness = createHarness({
    links: [
      { child: 'anon-1', parent: 'session-main', kind: 'helper', title: 'Anon 1', status: 'busy', last_active_at: 3000 },
      { child: 'anon-2', parent: 'session-main', kind: 'helper', title: 'Anon 2', status: 'idle', last_active_at: 2000 },
    ],
  })
  await anonHarness.mount(source)
  const anonDock = anonHarness.registry.find(row => row.options.id === 'kode-subagents-pill')
  const anonProps = { sessionId: 'session-main', sessions: anonHarness.ctx.sessions, useProjection: () => undefined }
  anonHarness.resetRender(() => expand(anonDock.component(anonProps)))
  await tick()
  const anonTree = anonHarness.render(() => expand(anonDock.component(anonProps)))
  const anonPill = findAll(anonTree, n => n.type === 'button' && className(n) === 'kode-subagents-pill')[0]
  assert.equal(anonPill.props['data-has-avatars'], undefined)
  assert.equal(findAll(anonPill, n => className(n) === 'kode-subagents-stack').length, 0)
  assert.equal(findAll(anonPill, n => n.type === 'IconBranchOutlineRegular').length, 1)
})

test('SubagentsPill CSS declares A1 center-symmetric dual-stream aura, B1 20px overlapping stack, motion-paused, and reduced-motion rules', async () => {
  const source = await readAgentClientSource()
  // Base pill geometry + corner-shape: round
  assert.match(source, /\.kode-subagents-pill\{[^}]*height:30px;[^}]*border-radius:999px;corner-shape:round/)
  assert.match(source, /\.kode-subagents-pill\[data-has-avatars\]\{padding:0 11px 0 6px\}/)
  assert.doesNotMatch(source, /\.kode-subagents-live\{|@keyframes kode-subagents-pulse/, 'legacy 6px pulsing blue dot CSS is removed')

  // Hollow 1.75px masked rim with mask-composite: exclude + -webkit-mask-composite: xor
  assert.match(source, /\.kode-subagents-aura-rim\{[^}]*padding:1\.75px;[^}]*-webkit-mask-composite:xor;[^}]*mask-composite:exclude\}/)

  // Running: center-symmetric dual-half counter-flow reusing kode-aura-stream-260, --kode-aura-stream, --kode-half-feather, rotate(180deg)
  assert.match(source, /\.kode-subagents-pill\[data-pill-state=running\]>\.kode-subagents-aura-rim::before,\.kode-subagents-pill\[data-pill-state=running\]>\.kode-subagents-aura-rim::after\{[^}]*background-image:var\(--kode-aura-stream\);background-size:260px 100%;[^}]*--kode-half-feather:linear-gradient\(to bottom,[^}]*animation:kode-aura-stream-260 2600ms linear infinite\}/)
  assert.match(source, /\.kode-subagents-pill\[data-pill-state=running\]>\.kode-subagents-aura-rim::after\{transform:rotate\(180deg\);animation-name:kode-aura-stream-260-rev\}/)

  // Awaiting: strictly stationary dashed capsule SVG mask (rx='14.125' ry='14.125') + kode-beacon-double 2000ms
  assert.match(source, /\.kode-subagents-pill\[data-pill-state=awaiting\]>\.kode-subagents-aura-rim\{[^}]*rx='14\.125' ry='14\.125'[^}]*stroke-dasharray='7 5\.5'[^}]*animation:kode-beacon-double 2000ms ease-in-out infinite\}/)

  // Done: strictly stationary gradient rim + kode-serene-twinkle 3600ms
  assert.match(source, /\.kode-subagents-pill\[data-pill-state=done\]>\.kode-subagents-aura-rim\{[^}]*linear-gradient\(145deg,[^}]*animation:kode-serene-twinkle 3600ms cubic-bezier\(\.45,\.05,\.55,\.95\) infinite\}/)

  // Failed: static red border without animation
  assert.match(source, /\.kode-subagents-pill\[data-pill-state=failed\]>\.kode-subagents-aura-rim\{opacity:\.92;background:var\(--kode-aura-color\)\}/)

  // B1 avatar stack: 20px round avatars, -6px overlap, 1.75px seam, inner ring suppressed, 6px round dot
  assert.match(source, /\.kode-subagents-stack-slot\{[^}]*width:20px;height:20px;border-radius:50%;corner-shape:round;[^}]*box-shadow:0 0 0 1\.75px var\(--kode-pill-seam/)
  assert.match(source, /\.kode-subagents-stack-slot\+\.kode-subagents-stack-slot\{margin-left:-6px\}/)
  assert.match(source, /\.kode-subagents-stack \.kode-agent-avatar>\.kode-agent-avatar-face\{display:none;animation:none\}/)
  assert.match(source, /\.kode-subagents-stack \.kode-agent-avatar>\.kode-agent-avatar-dot\{[^}]*width:6px;height:6px;border-radius:50%;corner-shape:round;/)

  // Motion-paused and prefers-reduced-motion coverage
  assert.match(source, /\.kode-motion-paused \.kode-subagents-aura-rim,\.kode-motion-paused \.kode-subagents-aura-rim::before,\.kode-motion-paused \.kode-subagents-aura-rim::after,\.kode-motion-paused \.kode-subagents-aura-wash,\.kode-motion-paused \.kode-subagents-aura-wash::before,\.kode-motion-paused \.kode-subagents-stack-dot,\.kode-motion-paused \.kode-subagents-spinner\{animation-play-state:paused !important\}/)
  assert.match(source, /@media\(prefers-reduced-motion:reduce\)\{\.kode-subagents-spinner,\.kode-subagents-aura-rim,\.kode-subagents-aura-rim::before,\.kode-subagents-aura-rim::after,\.kode-subagents-aura-wash,\.kode-subagents-aura-wash::before,\.kode-subagents-stack-dot\{animation:none !important;transition:none\}/)
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: SubagentsPill A1 center-symmetric aura and B1 20px avatar stack render cleanly across dark/light themes, motion-paused, reduced-motion, and narrow viewports', { skip: !CHROME_PATH }, async () => {
  const stylesSource = await readFile(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
  const chunks = []
  const re = /style\.textContent\s*\+?=\s*`([\s\S]*?)`/g
  let m
  while ((m = re.exec(stylesSource))) {
    chunks.push(m[1]
      .replaceAll('${sidebarIconSize}', '16')
      .replaceAll('${automationMask}', '')
      .replaceAll('${pluginMask}', ''))
  }
  const css = chunks.join('\n')

  const userDataDir = await mkdtemp(join(tmpdir(), 'kode-subagents-pill-chrome-'))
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
        if (match) { clearTimeout(timeout); resolve(match[1]) }
      })
      chrome.on('exit', code => { clearTimeout(timeout); reject(new Error(`Chrome exited early (${code}): ${stderr}`)) })
    })
    const port = new URL(wsUrl).port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
    ws = new WebSocket((targets.find(t => t.type === 'page') ?? targets[0]).webSocketDebuggerUrl)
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
    const evalJson = async expression => {
      const res = await cdp('Runtime.evaluate', { expression: `JSON.stringify((() => { ${expression} })())`, returnByValue: true })
      return JSON.parse(res.result.value)
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 480, deviceScaleFactor: 2, mobile: false })

    const avatarSlot = (state, z) => `
      <span class="kode-subagents-stack-slot" data-entry-state="${state}"${state === 'idle' ? ' data-idle-dim=""' : ''} style="z-index:${z}">
        <span class="kode-agent-avatar" style="width:20px;height:20px;--kode-avatar-dot:7px" data-avatar-state="${state}" data-avatar-artwork="monogram">
          <span class="kode-agent-avatar-art"><span class="kode-agent-avatar-monogram">OP</span></span>
          ${state !== 'idle' ? '<span class="kode-agent-avatar-face"></span><span class="kode-agent-avatar-dot"></span>' : ''}
        </span>
      </span>`
    const pill = (id, state, label, states, overflow = 0) => `
      <div class="kode-subagents-dock">
        <button type="button" id="${id}" class="kode-subagents-pill" data-pill-state="${state}" data-has-avatars="">
          <span class="kode-subagents-aura-wash" aria-hidden="true"></span>
          <span class="kode-subagents-aura-rim" aria-hidden="true"></span>
          <span class="kode-subagents-pill-content">
            <span class="kode-subagents-stack" aria-hidden="true">
              ${states.map((st, idx) => avatarSlot(st, 3 - idx)).join('')}
              ${overflow > 0 ? `<span class="kode-subagents-stack-overflow">+${overflow}</span>` : ''}
            </span>
            <span class="kode-subagents-pill-label">${label}</span>
          </span>
        </button>
      </div>`

    for (const dark of [true, false]) {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
      const frameTree = await cdp('Page.getFrameTree')
      await cdp('Page.setDocumentContent', {
        frameId: frameTree.frameTree.frame.id,
        html: `<!doctype html><html><head><meta charset="utf-8" /><style>
          :root{--dsw-alias-bg-layer-1:${dark ? '#171c27' : '#fff'};--dsw-alias-bg-layer-2:${dark ? '#1b2231' : '#fff'};--dsw-alias-bg-module-platform:${dark ? '#232a3b' : '#eef2f8'};--dsw-alias-label-primary:${dark ? '#eef2f9' : '#141926'};--dsw-alias-label-secondary:${dark ? '#9ea8bd' : '#4e5970'};--dsw-alias-border-l1:${dark ? 'rgba(255,255,255,.16)' : 'rgba(15,23,42,.14)'};--dsw-alias-state-business-primary:${dark ? '#5596ff' : '#3b71e8'};--dsw-alias-state-warning-primary:#d97706;--dsw-static-amber-400:#f7ad31;--dsw-alias-state-success-primary:#16a34a;--dsw-alias-state-success-secondary:#4ed17e;--dsw-alias-state-error-primary:#dc2626}
          ${css}
        </style></head><body${dark ? ' data-ds-dark-theme="true"' : ''}>
          ${pill('p-run', 'running', '4/4 子会话', ['running', 'running', 'running'], 1)}
          ${pill('p-await', 'awaiting', '1/2 子会话', ['awaiting', 'running'])}
          ${pill('p-done', 'done', '1/2 子会话', ['done', 'running'])}
          ${pill('p-fail', 'failed', '1/2 子会话', ['failed', 'running'])}
          ${pill('p-idle', 'idle', '2 子会话', ['idle', 'idle'])}
          <div id="narrow-box" style="width:190px">${pill('p-narrow', 'running', '2/4 子会话 · 1/2 Subagent', ['running', 'running', 'running'], 3)}</div>
        </body></html>`,
      })

      const audit = await evalJson(`
        const pRun = document.getElementById('p-run');
        const rimRun = pRun.querySelector('.kode-subagents-aura-rim');
        const washRun = pRun.querySelector('.kode-subagents-aura-wash');
        const beforeRun = getComputedStyle(rimRun, '::before');
        const afterRun = getComputedStyle(rimRun, '::after');
        const rimAwait = document.querySelector('#p-await .kode-subagents-aura-rim');
        const rimDone = document.querySelector('#p-done .kode-subagents-aura-rim');
        const rimFail = document.querySelector('#p-fail .kode-subagents-aura-rim');
        const rimIdle = document.querySelector('#p-idle .kode-subagents-aura-rim');
        const stackFace = pRun.querySelector('.kode-subagents-stack .kode-agent-avatar-face');
        const stackDot = pRun.querySelector('.kode-subagents-stack .kode-agent-avatar-dot');
        const narrowPill = document.getElementById('p-narrow');
        const narrowBox = document.getElementById('narrow-box');
        return {
          height: Math.round(pRun.getBoundingClientRect().height),
          rimHeight: Math.round(rimRun.getBoundingClientRect().height),
          beforeAnim: beforeRun.animationName,
          afterAnim: afterRun.animationName,
          afterTransform: afterRun.transform,
          washAnim: getComputedStyle(washRun, '::before').animationName,
          awaitAnim: getComputedStyle(rimAwait).animationName,
          awaitMask: getComputedStyle(rimAwait).maskImage || getComputedStyle(rimAwait).webkitMaskImage,
          doneAnim: getComputedStyle(rimDone).animationName,
          failAnim: getComputedStyle(rimFail).animationName,
          idleOpacity: getComputedStyle(rimIdle).opacity,
          stackFaceDisplay: getComputedStyle(stackFace).display,
          dotW: Math.round(stackDot.getBoundingClientRect().width),
          dotH: Math.round(stackDot.getBoundingClientRect().height),
          narrowOverflow: narrowPill.getBoundingClientRect().width > narrowBox.getBoundingClientRect().width + 0.5,
        };
      `)
      assert.equal(audit.height, 30)
      assert.equal(audit.rimHeight, 30)
      assert.equal(audit.beforeAnim, 'kode-aura-stream-260')
      assert.equal(audit.afterAnim, 'kode-aura-stream-260-rev')
      assert.equal(audit.afterTransform, 'matrix(-1, 0, 0, -1, 0, 0)')
      assert.equal(audit.washAnim, 'kode-aura-wash-260')
      assert.equal(audit.awaitAnim, 'kode-beacon-double')
      assert.match(audit.awaitMask, /14\.125/)
      assert.equal(audit.doneAnim, 'kode-serene-twinkle')
      assert.equal(audit.failAnim, 'none')
      assert.equal(audit.idleOpacity, '0')
      assert.equal(audit.stackFaceDisplay, 'none')
      assert.equal(audit.dotW, 6)
      assert.equal(audit.dotH, 6)
      assert.equal(audit.narrowOverflow, false)

      // .kode-motion-paused pauses all running/awaiting animations
      const paused = await evalJson(`
        document.documentElement.classList.add('kode-motion-paused');
        const rimRun = document.querySelector('#p-run .kode-subagents-aura-rim');
        const rimAwait = document.querySelector('#p-await .kode-subagents-aura-rim');
        const out = {
          before: getComputedStyle(rimRun, '::before').animationPlayState,
          after: getComputedStyle(rimRun, '::after').animationPlayState,
          awaitRim: getComputedStyle(rimAwait).animationPlayState,
        };
        document.documentElement.classList.remove('kode-motion-paused');
        return out;
      `)
      assert.deepEqual(paused, { before: 'paused', after: 'paused', awaitRim: 'paused' })

      // prefers-reduced-motion: reduce halts animations and applies static degraded opacities
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
      const reduced = await evalJson(`
        const rimRun = document.querySelector('#p-run .kode-subagents-aura-rim');
        const rimAwait = document.querySelector('#p-await .kode-subagents-aura-rim');
        const rimDone = document.querySelector('#p-done .kode-subagents-aura-rim');
        return {
          beforeAnim: getComputedStyle(rimRun, '::before').animationName,
          afterAnim: getComputedStyle(rimRun, '::after').animationName,
          awaitAnim: getComputedStyle(rimAwait).animationName,
          doneAnim: getComputedStyle(rimDone).animationName,
          runOpacity: getComputedStyle(rimRun).opacity,
          awaitOpacity: getComputedStyle(rimAwait).opacity,
          doneOpacity: getComputedStyle(rimDone).opacity,
        };
      `)
      assert.deepEqual(reduced, {
        beforeAnim: 'none',
        afterAnim: 'none',
        awaitAnim: 'none',
        doneAnim: 'none',
        runOpacity: '0.95',
        awaitOpacity: '0.92',
        doneOpacity: '0.78',
      })
    }
  } finally {
    ws?.close()
    if (chrome.exitCode === null) {
      const exited = new Promise(resolve => chrome.once('exit', resolve))
      chrome.kill('SIGTERM')
      await exited
    }
    await rm(userDataDir, { recursive: true, force: true })
  }
})
