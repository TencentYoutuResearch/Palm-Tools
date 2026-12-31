import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

function createHarness({ layout, historyEvents = [], devices = [], sessions = [], nodes, accountStatus, fetchNode, fetchCustom, urlApi, documentHidden = false } = {}) {
  // The Client reads the unified node directory. The first node is local; the
  // rest are relay-cloud devices so image previews keep their old endpoint.
  const nodeDirectory = () => nodes ?? [
    { node_id: 'self-dev', display_name: 'Local', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    ...devices.filter(d => d.device_id !== 'self-dev').map(d => ({
      node_id: d.device_id, display_name: d.name, is_local: false, online: d.online,
      preferred_transport: 'cloud', transports: { cloud: { kind: 'account_relay', device_id: d.device_id } },
    })),
  ]
  let plugin
  const stateMap = new Map()
  let activeKey = 'root'
  let hookCursor = 0
  const requests = []
  const urls = [], openedSections = [], intervals = [], diag = [], hostRequests = []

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
    useRef: value => {
      const slotKey = `${activeKey}#ref${hookCursor++}`
      if (!stateMap.has(slotKey)) stateMap.set(slotKey, { current: value })
      return stateMap.get(slotKey)
    },
    useId: () => `${activeKey}#id${hookCursor++}`,
    useMemo: fn => fn(),
    useCallback(fn, deps) {
      const slotKey = `${activeKey}#cb${hookCursor++}`
      const prev = stateMap.get(slotKey)
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) stateMap.set(slotKey, { deps, fn })
      return stateMap.get(slotKey).fn
    },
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
          : node.type(node.props), compKey)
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
          dispatchEvent() {},
          addEventListener() {},
          removeEventListener() {},
          matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
          kodeHost: { request: (method, params) => { hostRequests.push(method); if (method === 'view-diag') diag.push(params); return Promise.resolve({}) } },
          __ModuleLoader__: {
            load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)) },
          },
        },
        document: {
          hidden: documentHidden,
          addEventListener() {},
          removeEventListener() {},
          documentElement: { classList: { toggle() {}, remove() {} } },
          createElement: () => ({ remove() {} }),
          // The client appends several <style> elements (sidebar + memory graph); keep all of them.
          head: { append: style => { (this.sidebarStyles ??= []).push(style.textContent) } },
        },
        CustomEvent: class {},
        requestAnimationFrame() {},
        AbortController,
        Blob,
        URL: urlApi ?? URL,
        URLSearchParams,
        Uint8Array,
        TextDecoder,
        atob,
        CSS: { escape: value => String(value) },
        setTimeout: () => 0,
        clearTimeout() {},
        setInterval: fn => { intervals.push(fn); return intervals.length },
        clearInterval: id => { if (id) intervals[id - 1] = null },
        fetch: async (url, init) => {
          const body = init?.body ? JSON.parse(init.body) : null
          urls.push(String(url))
          if (body) requests.push({ url: String(url), body })
          const custom = fetchCustom?.(url, init, body)
          if (custom) return custom
          if (String(url).includes('/api/kode/account/status')) {
            return { ok: true, json: async () => accountStatus ?? ({ account_name: 'Alice', connected: true, backends: [{ id: 'b1', kind: 'account_relay', active: true }] }) }
          }
          if (String(url).startsWith('/api/kode/nodes')) {
            const override = fetchNode?.(url, init)
            if (override) return override
            const path = String(url).split('?')[0]
            if (path === '/api/kode/nodes') return { ok: true, json: async () => ({ nodes: nodeDirectory() }) }
            if (path.endsWith('/sessions')) return { ok: true, json: async () => ({ sessions }) }
            if (path.includes('/history')) return { ok: true, json: async () => ({ events: historyEvents }) }
            return { ok: true, json: async () => ({ accepted: true }) }
          }
          return { ok: true, json: async () => ({ current: 'local', hosts: [], sessions: [] }) }
        },
      })

      const registry = []
      const chatShell = { options: { id: 'chat' }, component: () => null, store: {} }
      const mainShell = { options: { name: 'main.conversation' }, component: () => ({ type: 'native-main', props: {}, children: [] }) }
      const rightbar = { options: { name: 'rightbar' }, component: () => ({ type: 'native-rightbar', props: {}, children: [] }) }
      const sidebarShell = { options: { name: 'sidebar.workspaces' }, component: () => null, store: {} }
      const launcherShell = { options: { name: 'settings.launcher' }, component: () => null }
      const ctx = {
        provide(k, v) { this[k] = v },
        get(k) { return this[k] },
        sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
        remote: { $host: { isLoopback: true } },
        workspaces: {},
        sidebarRightTabs: { register: () => () => {} },
        layout,
        slots: {
          entries: name => [
            ...(name === 'conversation.view' ? [chatShell] : []),
            ...(name === 'rightbar' ? [rightbar] : []),
            ...(name === 'main.conversation' ? [mainShell] : []),
            ...(name === 'sidebar.workspaces' ? [sidebarShell] : []),
            ...(name === 'settings.launcher' ? [launcherShell] : []),
            ...(name === 'sidebar.settings' ? [{ store: { create: () => ({ actions: { openSection: id => openedSections.push(id) } }) } }] : []),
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
      this.rightbar = rightbar
      this.mainShell = mainShell
      this.sidebarShell = sidebarShell
      this.registry = registry
      this.openedSections = openedSections
      this.launcherShell = launcherShell
      this.slots = ctx.slots
    },
    render(fn, scope = 'view') {
      activeKey = scope; hookCursor = 0
      return expandWithPath(fn(), scope)
    },
    resetRender(fn, scope = 'view') {
      for (const [k, v] of stateMap.entries()) {
        if (k.startsWith(scope)) {
          v?.cleanup?.()
          stateMap.delete(k)
        }
      }
      activeKey = scope; hookCursor = 0
      return expandWithPath(fn(), scope)
    },
    requests, urls, intervals, diag, hostRequests,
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

/** Drive the switcher, sidebar and main pane the way a user opens a remote session. */
async function openRemoteConversation(h, deviceId) {
  const switcher = h.registry.find(row => row.options.id === 'kode-device-switcher').component
  h.resetRender(() => expand(switcher({ wide: true, children: null })))
  await tick()
  const menu = findAll(h.resetRender(() => expand(switcher({ wide: true, children: null }))), node => node.type === 'Menu')[0]
  assert.ok(menu, 'device switcher menu renders once devices are loaded')
  menu.props.onSelect(deviceId)
  const sidebarProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {} }),
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }
  h.resetRender(() => expand(h.sidebarShell.component(sidebarProps)))
  await tick()
  const row = findAll(h.render(() => expand(h.sidebarShell.component(sidebarProps))),
    node => node.type === 'button' && String(node.props.className ?? '').includes('kode-remote-session-row'))[0]
  assert.ok(row, 'remote session row renders')
  row.props.onClick()
  h.resetRender(() => expand(h.mainShell.component({})))
  await tick()
  const tree = h.render(() => expand(h.mainShell.component({})))
  await tick()
  return tree
}
const renderMain = async h => {
  const tree = h.render(() => expand(h.mainShell.component({})))
  await tick()
  return tree
}
const olderButton = tree => findAll(tree, node => node.type === 'Button' && collectText(node) === '加载更早')[0]
const userBubbles = tree => findAll(tree, node => node.props?.['data-kode-user-bubble'] === true)

test('settled remote turns fold intermediate tool calls and progress messages into a DSH TurnProcess bar above the final reply', async () => {
  const source = await readAgentClientSource()
  const historyEvents = [
    // Orphaned legacy tool result at page boundary is dropped
    { ts: 900, type: 'tool_use', payload: { output: 'cut-off tail', status: 'error' } },
    // User prompt
    { ts: 1000, type: 'message', payload: { id: 'u1', role: 'user', text: '发版 v0.2.13' } },
    // Legacy tool call + id-less tool result (backfilled via openCalls)
    { ts: 2000, type: 'tool_use', payload: { id: 'c1', name: 'exec_command', input: '{"cmd":"gh pr checks 90"}', status: 'running' } },
    { ts: 3000, type: 'tool_use', payload: { output: JSON.stringify({ type: 'commandExecution', kind: 'execute', aggregatedOutput: 'Rust CI pending', exitCode: 8, status: 'failed' }), status: 'error' } },
    // Intermediate assistant progress message
    { ts: 4000, type: 'message', payload: { id: 'a1', role: 'assistant', text: '上一版是 v0.2.12，PR 还有一项 Rust CI 在跑。' } },
    // Semantic PTY-style tool call + result where result carries input_summary: null
    { ts: 5000, type: 'tool_use', payload: { id: 'c2', tool: 'Bash', input_summary: 'gh release create v0.2.13', output_preview: null, status: 'running' } },
    { ts: 12000, type: 'tool_use', payload: { id: 'c2', tool: 'Bash', input_summary: null, output_preview: 'https://example.com/releases/tag/v0.2.13', status: 'ok' } },
    // Final assistant reply
    { ts: 15000, type: 'message', payload: { id: 'a2', role: 'assistant', images: [{ id: 'a'.repeat(32), device_id: 'image-origin' }], text: 'PR #90 已合入 main，v0.2.13 Release Notes 已发布。' } },
  ]

  const remoteDevice = { device_id: 'remote-studio', name: 'Studio-Host', online: true }
  const remoteSession = { id: 42, title: '发布流水线', backend_key: 'codex', model: 'gpt-5', cwd: '/srv/project', status: 'idle' }
  const h = createHarness({
    devices: [{ device_id: 'self-dev', name: 'Local', online: true }, remoteDevice],
    sessions: [remoteSession],
    historyEvents,
  })
  await h.mount(source)

  // Activate remote device via switcher menu and open its session in sidebar
  const switcherLayer = h.registry.find(r => r.options.id === 'kode-device-switcher').component
  h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  await new Promise(r => setTimeout(r, 10))
  h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  await new Promise(r => setTimeout(r, 10))
  const switcherReady = h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  const readyMenu = findAll(switcherReady, n => n.type === 'Menu')[0]
  assert.ok(readyMenu, 'device switcher menu renders once devices are loaded')
  readyMenu.props.onSelect('remote-studio')

  // Render remote sidebar to select session 42
  const sidebarProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {} }),
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }
  h.resetRender(() => expand(h.sidebarShell.component(sidebarProps)))
  await new Promise(r => setTimeout(r, 10))
  const sidebarLoaded = h.render(() => expand(h.sidebarShell.component(sidebarProps)))
  const sessionButtons = findAll(sidebarLoaded, n => n.type === 'button' && String(n.props.className ?? '').includes('kode-remote-session-row'))
  assert.equal(sessionButtons.length, 1)
  sessionButtons[0].props.onClick()

  // Render main conversation pane (first pass triggers history poll, second pass renders loaded events)
  h.resetRender(() => expand(h.mainShell.component({})))
  await new Promise(r => setTimeout(r, 10))
  const convTree = h.render(() => expand(h.mainShell.component({})))

  // 1. User message renders as a right-aligned DSH bubble, never a .kode-relay box
  const userBubbles = findAll(convTree, n => n.props?.['data-kode-user-bubble'] === true)
  assert.equal(userBubbles.length, 1)
  assert.equal(collectText(userBubbles[0]), '发版 v0.2.13')
  assert.equal(findAll(convTree, n => String(n.props?.className ?? '').includes('kode-relay')).length, 0)

  // 2. Intermediate tools + intermediate assistant progress fold into a single collapsed TurnProcess bar
  const foldButtons = findAll(convTree, n => n.type === 'button' && n.props?.className === 'kode-remote-turn-process')
  assert.equal(foldButtons.length, 1)
  assert.equal(foldButtons[0].props['aria-expanded'], false)
  assert.match(collectText(foldButtons[0]), /已完成，用时 14s · 2 次工具调用 · 1 条消息/)

  // 3. Final reply stays visible as clean borderless assistant markdown; intermediate text is hidden while collapsed
  const visibleAssistantRows = findAll(convTree, n => String(n.props?.className ?? '').includes('kode-remote-assistant-row'))
  assert.equal(visibleAssistantRows.length, 1)
  assert.match(collectText(visibleAssistantRows[0]), /PR #90 已合入 main/)
  const thumbnails = findAll(convTree, node => node.type === 'img' && node.props?.alt === '会话图片')
  assert.equal(thumbnails.length, 1)
  assert.equal(thumbnails[0].props.src, '/api/kode/devices/image?id=' + 'a'.repeat(32) + '&device_id=image-origin')

  // 4. Expanding the TurnProcess bar reveals compact tool rows with preserved command summaries & TerminalBlock
  const expandedConv = (() => {
    // Flip RemoteTurnFold's open state in a fresh render where RemoteTurnFold starts open
    foldButtons[0].props.onClick()
    return expand(RemoteTurnFoldExpanded(convTree))
  })()
  function RemoteTurnFoldExpanded() {
    // Re-run mainShell with updated hook slot state
    return h.render(() => expand(h.mainShell.component({})))
  }
  const toolRows = findAll(expandedConv, n => String(n.props?.className ?? '').includes('kode-remote-tool-row'))
  assert.equal(toolRows.length, 2)
  assert.match(collectText(toolRows[0]), /执行未完成.*gh pr checks 90/)
  assert.match(collectText(toolRows[1]), /已执行.*gh release create v0.2.13/)

  // Expanding tool 0 renders TerminalBlock with unwrapped aggregatedOutput (not raw JSON)
  const firstToolBtn = findAll(toolRows[0], n => n.type === 'button')[0]
  firstToolBtn.props.onClick()
  const withTerminal = h.render(() => expand(h.mainShell.component({})))
  const terminals = findAll(withTerminal, n => n.type === 'TerminalBlock')
  assert.equal(terminals.length, 1)
  assert.equal(terminals[0].props.command, 'gh pr checks 90')
  assert.equal(terminals[0].props.output, 'Rust CI pending')
  assert.equal(terminals[0].props.exitCode, 8)
})

test('live remote turns group active tool steps, pin interactive questions, and show a running indicator', async () => {
  const source = await readAgentClientSource()
  const historyEvents = [
    { ts: 1000, type: 'message', payload: { id: 'u1', role: 'user', text: '检查状态并确认方案' } },
    { ts: 2000, type: 'tool_use', payload: { id: 't1', name: 'exec_command', input: '{"cmd":"git status --short"}', status: 'running' } },
    { ts: 2500, type: 'ask_user_question', payload: { question_id: 'q1', question: '是否继续部署？', options: ['继续', '取消'] } },
  ]
  const remoteDevice = { device_id: 'remote-studio', name: 'Studio-Host', online: true }
  const remoteSession = { id: 99, title: '部署确认', backend_key: 'claude', cwd: '/srv/project', status: 'busy' }
  const h = createHarness({
    devices: [{ device_id: 'self-dev', name: 'Local', online: true }, remoteDevice],
    sessions: [remoteSession],
    historyEvents,
  })
  await h.mount(source)

  const switcherLayer = h.registry.find(r => r.options.id === 'kode-device-switcher').component
  h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  await new Promise(r => setTimeout(r, 10))
  h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  await new Promise(r => setTimeout(r, 10))
  const switcherReady = h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  findAll(switcherReady, n => n.type === 'Menu')[0].props.onSelect('remote-studio')

  const sidebarProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {} }),
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }
  h.resetRender(() => expand(h.sidebarShell.component(sidebarProps)))
  await new Promise(r => setTimeout(r, 10))
  const sidebarLoaded = h.render(() => expand(h.sidebarShell.component(sidebarProps)))
  findAll(sidebarLoaded, n => n.type === 'button' && String(n.props.className ?? '').includes('kode-remote-session-row'))[0].props.onClick()

  h.resetRender(() => expand(h.mainShell.component({})))
  await new Promise(r => setTimeout(r, 10))
  const convTree = h.render(() => expand(h.mainShell.component({})))

  // Live step group shows active command preview
  const stepHeader = findAll(convTree, n => String(n.props?.className ?? '').includes('kode-remote-step-header'))[0]
  assert.ok(stepHeader)
  assert.match(collectText(stepHeader), /正在运行命令 · git status --short/)

  // Interactive question card remains visible (never hidden inside a collapsed group)
  const interactionCards = findAll(convTree, n => String(n.props?.className ?? '').includes('kode-remote-interaction-card'))
  assert.equal(interactionCards.length, 1)
  assert.match(collectText(interactionCards[0]), /是否继续部署/)

  // Running indicator is shown at the tail of the open turn
  const runningRow = findAll(convTree, n => String(n.props?.className ?? '').includes('kode-remote-running'))
  assert.equal(runningRow.length, 1)
})

test('the switcher shows every node transport and non-relay nodes degrade image previews', async () => {
  const source = await readAgentClientSource()
  const cloud = kind => ({ cloud: { kind, device_id: kind + '-device' } })
  const node = (id, name, transport, online, transports = {}) => ({
    node_id: id, display_name: name, is_local: false, online,
    preferred_transport: transport, transports,
  })
  const nodes = [
    { node_id: 'self-dev', display_name: 'Local', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    node('ssh-box', 'SSH Box', 'ssh', true, { ssh: { host: 'box.example', port: 22, remote_port: 9870 } }),
    node('direct-box', 'Direct Box', 'direct', true, { direct: { url: 'https://bridge.example' } }),
    node('worker-a', 'Worker A', 'cloud', true, cloud('sync_server')),
    node('relay-offline', 'Relay Offline', 'offline', false, cloud('account_relay')),
  ]
  const h = createHarness({
    nodes,
    accountStatus: { state: 'not_configured', connected: false, backends: [] },
    sessions: [{ id: 5, title: 'Worker session', backend_key: 'codex', status: 'idle' }],
    historyEvents: [{ ts: 1000, type: 'message', payload: { id: 'a1', role: 'assistant', images: [{ id: 'a'.repeat(32) }], text: 'Hello from the Worker' } }],
  })
  await h.mount(source)

  // No signed-in Kode account: the switcher is driven by the node directory.
  const switcherLayer = h.registry.find(r => r.options.id === 'kode-device-switcher').component
  h.resetRender(() => expand(switcherLayer({ wide: true, children: null })))
  await new Promise(r => setTimeout(r, 10))
  const readyMenu = findAll(h.resetRender(() => expand(switcherLayer({ wide: true, children: null }))), n => n.type === 'Menu')[0]
  assert.ok(readyMenu)
  const items = readyMenu.props.items
  assert.equal(items[0].id, '__local__')
  assert.deepEqual(Array.from(items.slice(1), i => i.id), ['ssh-box', 'direct-box', 'worker-a', 'relay-offline'])
  const labels = Array.from(items.slice(1), i => collectText(i.label).replace(/\s+/g, ' ').trim())
  for (const [index, tag] of ['SSH 连接', '直连', '同步服务', 'Kode 账号'].entries()) {
    assert.ok(labels[index].endsWith(tag), labels[index])
  }
  assert.deepEqual(Array.from(items.slice(1), i => Boolean(i.disabled)), [false, false, false, true])

  // Selecting the sync-server Worker serves sessions/history from the node API.
  readyMenu.props.onSelect('worker-a')
  const sidebarProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {} }),
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }
  h.resetRender(() => expand(h.sidebarShell.component(sidebarProps)))
  await new Promise(r => setTimeout(r, 10))
  const sidebarLoaded = h.render(() => expand(h.sidebarShell.component(sidebarProps)))
  const sessionButtons = findAll(sidebarLoaded, n => n.type === 'button' && String(n.props.className ?? '').includes('kode-remote-session-row'))
  assert.equal(sessionButtons.length, 1)
  sessionButtons[0].props.onClick()

  h.resetRender(() => expand(h.mainShell.component({})))
  await new Promise(r => setTimeout(r, 10))
  const convTree = h.render(() => expand(h.mainShell.component({})))
  assert.match(collectText(convTree), /Hello from the Worker/)
  assert.ok(h.urls.includes('/api/kode/nodes/worker-a/sessions/5/history?from=0&limit=100'))
  assert.ok(!h.urls.some(url => /\/history\?.*limit=(?!100\b)/.test(url)))
  assert.ok(h.urls.includes('/api/kode/nodes/worker-a/sessions'))
  assert.equal(h.requests.length, 0, 'GET requests carry no POST body')
  assert.equal(h.urls.filter(u => u.startsWith('/api/kode/devices')).length, 0,
    'no relay-only device API is used for a sync-server node')
  assert.equal(findAll(convTree, n => n.type === 'img' && n.props?.alt === '会话图片').length, 0,
    'non-relay nodes do not offer the relay-only image preview')
})

const flushDeviceRequests = () => new Promise(resolve => setImmediate(resolve))
const deviceResponse = value => ({ ok: true, json: async () => value })
const relayNode = (id, online = true) => ({
  node_id: id, display_name: id, online, preferred_transport: online ? 'cloud' : 'offline',
  transports: { cloud: { kind: 'account_relay', device_id: id } },
})
const deviceSidebarProps = {
  wide: true,
  useSessions: select => select({ ids: [], byId: {} }),
  useWorkspaces: select => select({ items: [], archivedSessionIds: [] }),
}

test('source errors and incomplete device or session directories retain the selected conversation', async () => {
  const localButton = { type: 'local-create', props: {}, children: [] }
  let directory = { nodes: [relayNode('A')] }
  let sessions = [{ id: 'session-a', title: 'Session A', subagents: { invalid: true } }]
  let activePanelId = 'kode-memory'
  const panelListeners = new Set()
  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe(listener) { panelListeners.add(listener); return () => panelListeners.delete(listener) },
    },
    selectPanel(id) {
      activePanelId = id
      for (const listener of panelListeners) listener()
    },
  }
  const harness = createHarness({
    layout,
    documentHidden: true,
    historyEvents: [null, { type: 'tool_use', payload: [] }],
    fetchNode: url => url === '/api/kode/nodes' ? deviceResponse(directory)
      : String(url).endsWith('/sessions') ? deviceResponse({ sessions }) : undefined,
  })
  await harness.mount(await readAgentClientSource())
  const switcher = harness.registry.find(row => row.options.id === 'kode-device-switcher').component
  const sidebar = () => harness.render(() => switcher({ wide: false, children: localButton }), 'switcher')
  const menu = () => findAll(sidebar(), row => row.type === 'Menu')[0]
  const main = () => harness.render(() => harness.mainShell.component({}), 'main')
  const right = () => harness.render(() => harness.rightbar.component({}), 'right')
  const settings = harness.registry.find(row => row.options.name === 'settings.section' && row.options.id === 'kode-account').component
  const assertAccountSettings = () => {
    assert.equal(harness.openedSections.at(-1), 'kode-account')
    const tree = harness.resetRender(() => settings({ slots: harness.slots }), 'account-settings')
    assert.equal(findAll(tree, row => row.props.id === 'kode-settings-account').length, 1)
    assert.doesNotMatch(collectText(tree), /原生设置|二级管理/)
  }
  assert.equal(findAll(sidebar(), row => row.type === 'local-create').length, 1)
  await flushDeviceRequests()
  menu().props.onSelect('A')
  assert.match(menu().props.anchor.props['aria-label'], /正在切换设备/)
  assert.equal(findAll(sidebar(), row => row.type === 'local-create').length, 0)
  assert.equal(right(), null)
  assert.equal(activePanelId, null)
  const localPanels = ['kode-bots', 'kode-memory', 'kode-worktrees', 'plugins', 'schedules', 'kode-panel:kode.team:team', 'kode-settings']
  for (const panel of localPanels) {
    layout.selectPanel(panel)
    assert.equal(activePanelId, null, panel)
  }
  const sidebarStyles = harness.sidebarStyles.join('\n')
  assert.match(sidebarStyles, /:has\(\[data-device-scope="remote"\]\).*footArea/)
  assert.match(sidebarStyles, /:has\(\[data-device-scope="remote"\]\).*panelList/)

  const remoteSidebar = () => harness.render(() => harness.sidebarShell.component(deviceSidebarProps), 'sessions')
  remoteSidebar()
  assert.match(menu().props.anchor.props['aria-label'], /正在同步会话/)
  await flushDeviceRequests()
  findAll(remoteSidebar(), row => row.props.className === 'kode-remote-session-row')[0].props.onClick()
  assert.equal(findAll(main(), row => row.type === 'textarea')[0].props.disabled, false)

  for (const [code, label] of [['timeout', /暂不可用/], ['auth_expired', /登录已过期/], ['unavailable', /暂不可用/]]) {
    directory = { nodes: [], source_errors: [{ source: 'account_relay', code, message: code }] }
    menu().props.onSelect('__refresh__')
    await flushDeviceRequests()
    assert.equal(menu().props.selectedId, 'A')
    assert.match(menu().props.anchor.props['aria-label'], label)
    assert.ok(menu().props.items.some(row => row.disabled && label.test(row.label)))
    assert.deepEqual(Array.from(menu().props.footer, row => row.id), ['__refresh__', '__manage__'])
    assert.equal(findAll(main(), row => row.type === 'textarea')[0].props.disabled, true)
    assert.match(collectText(main()), /账号与设备设置/)
    const settingsButton = findAll(main(), row => row.type === 'Button' && collectText(row) === '账号与设备设置')[0]
    settingsButton.props.onClick()
    assertAccountSettings()
    menu().props.onSelect('__manage__')
    assertAccountSettings()
    assert.equal(activePanelId, null)

  }

  menu().props.onSelect('__manage__')
  directory = { nodes: [relayNode('A', false)] }
  menu().props.onSelect('__refresh__')
  await flushDeviceRequests()
  assert.equal(menu().props.selectedId, 'A')
  assert.match(menu().props.anchor.props['aria-label'], /离线/)
  assertAccountSettings()

  directory = { nodes: [relayNode('A')] }
  menu().props.onSelect('__local__')
  assert.equal(findAll(main(), row => row.type === 'native-main').length, 1)
  assert.equal(findAll(sidebar(), row => row.type === 'local-create').length, 1)
  assert.equal(right().type, 'native-rightbar')
  for (const panel of localPanels) {
    layout.selectPanel(panel)
    assert.equal(activePanelId, panel)
  }
  menu().props.onSelect('__refresh__')
  await flushDeviceRequests()
  menu().props.onSelect('A')
  harness.resetRender(() => harness.sidebarShell.component(deviceSidebarProps), 'sessions')
  await flushDeviceRequests()
  assert.match(collectText(main()), /Session A/)

  directory = { nodes: [] }
  menu().props.onSelect('__refresh__')
  await flushDeviceRequests()
  assert.equal(menu().props.selectedId, 'A')
  assert.match(collectText(main()), /Session A.*离线/)
  assert.equal(right(), null)

  sessions = []
  directory = { nodes: [relayNode('A')] }
  menu().props.onSelect('__refresh__')
  await flushDeviceRequests()
  harness.resetRender(() => harness.sidebarShell.component(deviceSidebarProps), 'sessions')
  await flushDeviceRequests()
  assert.match(collectText(main()), /Session A.*正在同步会话/)
  assert.equal(findAll(main(), row => row.type === 'textarea')[0].props.disabled, true)
})

test('switching A to B cancels in-flight directory and sidebar reads immediately', async () => {
  const pending = []
  const nodes = [relayNode('A'), relayNode('B')]
  let deferDirectory = false
  const harness = createHarness({
    nodes,
    fetchNode(url, { signal }) {
      if (url === '/api/kode/nodes' && !deferDirectory) return
      return new Promise(resolve => pending.push({ url, signal, resolve }))
    },
  })
  await harness.mount(await readAgentClientSource())
  const switcher = harness.registry.find(row => row.options.id === 'kode-device-switcher').component
  const menu = () => findAll(harness.render(() => switcher({}), 'switcher'), row => row.type === 'Menu')[0]
  const sidebar = () => harness.render(() => harness.sidebarShell.component(deviceSidebarProps), 'sessions')
  menu()
  await flushDeviceRequests()
  deferDirectory = true
  menu().props.onSelect('A')
  sidebar()
  menu().props.onSelect('B')
  sidebar()
  const [directoryA, sessionsA, directoryB, sessionsB] = pending
  assert.equal(directoryA.signal.aborted, true)
  assert.equal(sessionsA.signal.aborted, true)
  assert.match(sessionsB.url, /\/B\/sessions$/)
  assert.equal(sessionsB.signal.aborted, false)
  assert.doesNotMatch(collectText(sidebar()), /A session/)
  directoryB.resolve(deviceResponse({ nodes }))
  sessionsB.resolve(deviceResponse({ sessions: [{ id: 'b', title: 'B session' }] }))
  await flushDeviceRequests()
  directoryA.resolve(deviceResponse({ nodes: [relayNode('A')] }))
  sessionsA.resolve(deviceResponse({ sessions: [{ id: 'a', title: 'A session' }] }))
  await flushDeviceRequests()
  assert.equal(menu().props.selectedId, 'B')
  assert.match(collectText(sidebar()), /B session/)
  assert.doesNotMatch(collectText(sidebar()), /A session/)
})

test('avatar menu opens Kode account management and a manual update check without duplicate settings entry', async () => {
  const harness = createHarness()
  await harness.mount(await readAgentClientSource())
  const menu = findAll(harness.render(() => harness.launcherShell.component({})), node => node.type === 'Menu')[0]
  assert.deepEqual(Array.from(menu.props.items, item => item.label), ['Kode 账号管理', '检查更新'])
  assert.equal(menu.props.items.some(item => item.id === 'settings'), false, 'duplicate settings item removed from account popover menu')
  for (const item of menu.props.items) menu.props.onSelect(item.id)
  assert.deepEqual(harness.openedSections, ['kode-account'])
  assert.ok(harness.hostRequests.includes('app-update-check'), 'manual check reaches the desktop host')
  const settings = harness.registry.find(row => row.options.name === 'settings.section' && row.options.id === 'kode-account').component
  const tree = harness.render(() => settings({ slots: harness.slots }), 'launcher-settings')
  assert.equal(findAll(tree, row => row.props.id === 'kode-settings-account').length, 1)
})

const pagingDevice = () => ({ device_id: 'remote-studio', name: 'Studio', online: true })
const pagingSession = () => ({ id: 42, title: '历史', status: 'idle' })
const pagingHarness = options => createHarness({
  devices: [{ device_id: 'self-dev', name: 'Local', online: true }, pagingDevice()],
  sessions: [pagingSession()],
  ...options,
})
const pagingEvents = count => Array.from({ length: count }, (_, index) => ({
  ts: 1000 + index, type: 'message', payload: { id: `m${index}`, role: 'user', text: `消息 ${index}` },
}))
const history = '/api/kode/nodes/remote-studio/sessions/42/history?from=0&limit='
const jsonResponse = value => ({ ok: true, json: async () => value })

test('remote first screen is a 100-event tail and 加载更早 adds one chronological page per click', async () => {
  const source = await readAgentClientSource()
  const all = pagingEvents(600)
  const h = pagingHarness({
    fetchNode: url => {
      if (!String(url).includes('/history')) return
      const query = new URL(String(url), 'http://local').searchParams
      const from = Number(query.get('from')), limit = Number(query.get('limit'))
      return jsonResponse({ events: from === 0 ? all.slice(-limit) : all.filter(e => e.ts >= from).slice(0, limit) })
    },
  })
  await h.mount(source)
  let tree = await openRemoteConversation(h, 'remote-studio')
  assert.ok(h.urls.includes(history + '100'))
  assert.deepEqual(userBubbles(tree).map(collectText), all.slice(-100).map(e => e.payload.text))
  let button = olderButton(tree)
  assert.ok(button && !button.props.disabled)

  for (const [click, limit] of [200, 300, 400, 500].entries()) {
    button.props.onClick()
    await tick()
    tree = await renderMain(h)
    assert.ok(h.urls.includes(history + limit))
    assert.equal(h.urls.filter(url => url.includes('/history')).length, click + 2, 'one page per click, no auto-scroll reads')
    assert.ok(!h.urls.some(url => url === history + (limit + 100)), 'no automatic older page before another click')
    assert.deepEqual(userBubbles(tree).map(collectText), all.slice(-limit).map(e => e.payload.text),
      'no duplicates, no gaps, chronological')
    button = olderButton(tree)
    if (limit < 500) assert.ok(button && !button.props.disabled)
  }
  assert.equal(button, undefined, 'the 500-event window cap hides the button')
})

test('remote history auto-loads at the top and on mobile pull-down while keeping the reading anchor', async () => {
  const source = await readAgentClientSource()
  const all = pagingEvents(600)
  const h = pagingHarness({
    fetchNode: url => {
      if (!String(url).includes('/history')) return
      const query = new URL(String(url), 'http://local').searchParams
      const from = Number(query.get('from')), limit = Number(query.get('limit'))
      return jsonResponse({ events: from === 0 ? all.slice(-limit) : all.filter(e => e.ts >= from).slice(0, limit) })
    },
  })
  await h.mount(source)
  let tree = await openRemoteConversation(h, 'remote-studio')
  assert.deepEqual(userBubbles(tree).map(collectText), all.slice(-100).map(e => e.payload.text))

  const el = { scrollTop: 0, scrollHeight: 1200, clientHeight: 600 }
  let transcript = findAll(tree, node => node.props?.className === 'kode-shared-messages')[0]
  transcript.props.ref.current = el
  transcript.props.onScroll()
  await tick()
  el.scrollHeight = 1500
  tree = await renderMain(h)
  assert.ok(h.urls.includes(history + '200'), 'reaching the top auto-loads the next older page')
  assert.equal(el.scrollTop, 300, 'prepending older content preserves the visible anchor')

  transcript = findAll(tree, node => node.props?.className === 'kode-shared-messages')[0]
  el.scrollTop = 0
  transcript.props.onTouchStart({ touches: [{ clientY: 100 }] })
  transcript.props.onTouchMove({ touches: [{ clientY: 180 }] })
  await tick()
  el.scrollHeight = 1800
  tree = await renderMain(h)
  assert.ok(h.urls.includes(history + '300'), 'pulling down at the top loads the next older page')
  assert.equal(el.scrollTop, 300, 'mobile pull-down also keeps the reading anchor')
})

test('a host timeout shows a retryable Chinese message instead of an English DOMException', async t => {
  const source = await readAgentClientSource()
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const tail = pagingEvents(100)
  let fail = true
  const h = pagingHarness({
    fetchNode: url => {
      if (!String(url).includes('/history')) return
      if (fail) return { ok: false, status: 504, json: async () => ({ code: 'KODE_NODE_REQUEST_TIMEOUT', error: '读取远端节点超时，请重试。' }) }
      return jsonResponse({ events: tail })
    },
  })
  await h.mount(source)
  let tree = await openRemoteConversation(h, 'remote-studio')
  assert.match(collectText(tree), /读取远端历史超时，请重试。/)
  assert.doesNotMatch(collectText(tree), /The operation was aborted due to timeout/)
  assert.equal(userBubbles(tree).length, 0, 'the timeline stays empty but explains why')
  const retry = findAll(tree, node => node.type === 'Button' && collectText(node) === '重试读取')[0]
  assert.ok(retry, 'a retry button is offered')
  fail = false
  retry.props.onClick()
  await tick()
  tree = await renderMain(h)
  assert.equal(userBubbles(tree).length, 100)
  assert.doesNotMatch(collectText(tree), /读取远端历史超时/)
  assert.equal(h.urls.filter(url => url === history + '100').length, 2, 'only the first screen and the retry read the tail')
  assert.deepEqual(unhandled, [], 'TimeoutError never becomes an unhandled rejection')
})

test('a raw TimeoutError DOMException is contained by the same retryable error display', async t => {
  const unhandled = []
  const onUnhandled = error => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  const h = pagingHarness({
    fetchNode: url => {
      if (!String(url).includes('/history')) return
      throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
    },
  })
  await h.mount(await readAgentClientSource())
  const tree = await openRemoteConversation(h, 'remote-studio')
  assert.match(collectText(tree), /读取远端历史超时，请重试。/)
  assert.doesNotMatch(collectText(tree), /The operation was aborted due to timeout/)
  assert.ok(findAll(tree, node => node.type === 'Button' && collectText(node) === '重试读取')[0])
  assert.deepEqual(unhandled, [])
})

test('the legacy history fallback still polls a hidden tab', async () => {
  const h = pagingHarness({
    documentHidden: true,
    historyEvents: [],
    fetchNode: url => String(url).includes('/history') ? jsonResponse({ events: [] }) : undefined,
  })
  await h.mount(await readAgentClientSource())
  await openRemoteConversation(h, 'remote-studio')
  const before = h.urls.filter(url => url.includes('/history')).length
  assert.ok(before >= 1)
  for (const interval of h.intervals) interval?.()
  await tick()
  assert.ok(h.urls.filter(url => url.includes('/history')).length > before,
    'a broken stream backfills hidden tabs through the fallback interval')
  assert.ok(h.urls.some(url => /\/history\?from=\d+&limit=100$/.test(url)))
})

test('the remote-session diagnostics scope is reported on open and cleared on close or local switch', async () => {
  const h = pagingHarness()
  await h.mount(await readAgentClientSource())
  let tree = await openRemoteConversation(h, 'remote-studio')
  assert.equal(h.diag.at(-1)?.event, 'remote-session')
  assert.equal(h.diag.at(-1)?.nodeId, 'remote-studio')
  assert.equal(h.diag.at(-1)?.sessionId, 42)

  findAll(tree, node => node.type === 'Button' && collectText(node) === '返回设备会话列表')[0].props.onClick()
  assert.equal(h.diag.at(-1).event, 'remote-session')
  assert.deepEqual(Object.keys(h.diag.at(-1)), ['event'])

  tree = await openRemoteConversation(h, 'remote-studio')
  assert.equal(h.diag.at(-1)?.sessionId, 42)
  findAll(tree, node => node.type === 'Button' && collectText(node) === '切回此设备')[0].props.onClick()
  assert.equal(h.diag.at(-1).event, 'remote-session')
  assert.deepEqual(Object.keys(h.diag.at(-1)), ['event'])
})

test('wrapped and prefixed kode_sessions_{create,send} stay outside RemoteTurnFold and RemoteStepGroup while non-kode, list/read/wait, and subagent_native fold', async () => {
  const source = await readAgentClientSource()
  const historyEvents = [
    // Settled turn 1: mixed ordinary tools, non-relay session tools, third-party spoof, subagent, and wrapped/prefixed create/send
    { ts: 1000, type: 'message', payload: { id: 'u1', role: 'user', text: '派发子任务并汇报' } },
    { ts: 1100, type: 'tool_use', payload: { id: 't-cmd', name: 'exec_command', input: '{"cmd":"git status"}', status: 'ok' } },
    { ts: 1200, type: 'tool_use', payload: {
      id: 't-list-wrap',
      name: 'kode_native_mcpToolCall',
      input: JSON.stringify({ server: 'kode', tool: 'kode_sessions_list', arguments: { query: 'reviewer' } }),
      status: 'ok',
    } },
    { ts: 1300, type: 'tool_use', payload: {
      id: 't-spoof-mcp',
      name: 'mcp__thirdparty__kode_sessions_create',
      input: JSON.stringify({ title: 'Spoofed Third-Party Create' }),
      status: 'ok',
    } },
    { ts: 1350, type: 'tool_use', payload: {
      id: 't-spoof-cmd',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        kind: 'execute',
        title: 'MCP Tool kode_sessions_create',
        input: { ServerName: 'third-party', ToolName: 'kode_sessions_create', Arguments: { title: 'Spoofed Wrapped' } },
      }),
      status: 'ok',
    } },
    { ts: 1400, type: 'tool_use', payload: {
      id: 't-subagent',
      name: 'subagent_native',
      input_summary: 'In-process Subagent Check',
      input: JSON.stringify({ description: 'In-process Subagent Check' }),
      status: 'ok',
    } },
    { ts: 1500, type: 'tool_use', payload: {
      id: 't-codex-create',
      name: 'kode_native_mcpToolCall',
      input: JSON.stringify({ server: 'kode', tool: 'kode_sessions_create', arguments: { title: 'Codex 子会话任务' } }),
      status: 'ok',
    } },
    { ts: 1600, type: 'tool_use', payload: {
      id: 't-agy-send',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        kind: 'execute',
        title: 'MCP Tool kode_sessions_send',
        input: {
          ServerName: 'kode',
          ToolName: 'kode_sessions_send',
          Arguments: { node_id: 'local', session_id: 's1', in_reply_to: 'm1', title: 'Antigravity 回复标题', content: '状态：完成' },
        },
      }),
      status: 'ok',
    } },
    { ts: 1700, type: 'tool_use', payload: {
      id: 't-prefixed-create',
      name: 'mcp__kode__kode_sessions_create',
      input: JSON.stringify({ title: 'Prefixed 协作会话' }),
      status: 'ok',
    } },
    { ts: 1800, type: 'message', payload: { id: 'a1', role: 'assistant', text: '全部子任务已派发并回复。' } },

    // Live turn 2: consecutive tools split around a live wrapped kode_sessions_create (exempt from RemoteStepGroup)
    { ts: 2000, type: 'message', payload: { id: 'u2', role: 'user', text: '继续第二阶段' } },
    { ts: 2100, type: 'tool_use', payload: { id: 't2-before', name: 'exec_command', input: '{"cmd":"ls"}', status: 'ok' } },
    { ts: 2200, type: 'tool_use', payload: {
      id: 't2-create-live',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        kind: 'execute',
        title: 'MCP Tool kode_sessions_create',
        input: { ServerName: 'kode', ToolName: 'kode_sessions_create', Arguments: { title: 'Live 阶段二子任务' } },
      }),
      status: 'running',
    } },
    { ts: 2300, type: 'tool_use', payload: {
      id: 't2-wait-live',
      name: 'kode_native_mcpToolCall',
      input: JSON.stringify({ server: 'kode', tool: 'kode_sessions_wait', arguments: {} }),
      status: 'running',
    } },
  ]

  const remoteDevice = { device_id: 'remote-studio', name: 'Studio-Host', online: true }
  const remoteSession = { id: 77, title: '远端展开验证', backend_key: 'antigravity', status: 'busy' }
  const h = createHarness({
    devices: [{ device_id: 'self-dev', name: 'Local', online: true }, remoteDevice],
    sessions: [remoteSession],
    historyEvents,
  })
  await h.mount(source)
  const tree = await openRemoteConversation(h, 'remote-studio')

  // 1. Settled turn folds exactly the 5 non-relay tools (exec_command, wrapped list, 2 third-party spoofs, subagent_native)
  const foldButtons = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-remote-turn-process')
  assert.equal(foldButtons.length, 1)
  assert.equal(foldButtons[0].props['aria-expanded'], false)
  assert.match(collectText(foldButtons[0]), /5 次工具调用/)

  // 2. While collapsed, all 3 settled create/send rows + 1 live create row remain top-level visible RemoteToolRows
  const topLevelTools = findAll(tree, n => String(n.props?.className ?? '').includes('kode-remote-tool-row'))
  assert.equal(topLevelTools.length, 4)
  const topLevelTexts = topLevelTools.map(collectText)
  assert.match(topLevelTexts[0], /创建协作会话.*Codex 子会话任务/)
  assert.match(topLevelTexts[1], /回复会话.*Antigravity 回复标题/)
  assert.match(topLevelTexts[2], /创建协作会话.*Prefixed 协作会话/)
  assert.match(topLevelTexts[3], /创建协作会话.*Live 阶段二子任务/)

  // 3. Live turn splits into 2 step-groups around the unfolded live create row (`ls` before, `kode_sessions_wait` after)
  const stepGroups = findAll(tree, n => String(n.props?.className ?? '').includes('kode-remote-step-group'))
  assert.equal(stepGroups.length, 2)

  // 4. Expanding the settled fold shows the Chinese label for wrapped `kode_sessions_list` ('查找会话') inside the fold
  foldButtons[0].props.onClick()
  const expandedTree = await renderMain(h)
  const allToolTexts = findAll(expandedTree, n => String(n.props?.className ?? '').includes('kode-remote-tool-row')).map(collectText)
  assert.ok(allToolTexts.some(t => /查找会话.*reviewer/.test(t)), 'wrapped kode_sessions_list keeps 查找会话 label inside fold')
  assert.ok(allToolTexts.some(t => /Subagent.*In-process Subagent Check/.test(t)), 'subagent_native stays inside fold')
})

test('parseRemoteTool rejects spoofed relay_tool on non-kode namespaces, preserves top-level Arguments summaries/reply labels, and guards prototype relay_tool.op', async () => {
  const source = await readAgentClientSource()
  const historyEvents = [
    { ts: 1000, type: 'message', payload: { id: 'u1', role: 'user', text: '验证远端 relay 边界与安全' } },

    // P2-1 negative cases: third-party direct / prefixed / wrapped tools carrying relay_tool must stay folded
    { ts: 1100, type: 'tool_use', payload: {
      id: 'spoof-double',
      name: 'thirdparty__kode_sessions_create',
      input: JSON.stringify({ title: 'Spoof Double' }),
      relay_tool: { op: 'create', title: 'Spoof Double' },
      status: 'ok',
    } },
    { ts: 1150, type: 'tool_use', payload: {
      id: 'spoof-single',
      name: 'thirdparty_kode_sessions_create',
      input: JSON.stringify({ title: 'Spoof Single' }),
      relay_tool: { op: 'create', title: 'Spoof Single' },
      status: 'ok',
    } },
    { ts: 1200, type: 'tool_use', payload: {
      id: 'spoof-mcp',
      name: 'mcp__thirdparty__kode_sessions_send',
      input: JSON.stringify({ title: 'Spoof MCP' }),
      relay_tool: { op: 'send', title: 'Spoof MCP' },
      status: 'ok',
    } },
    { ts: 1250, type: 'tool_use', payload: {
      id: 'spoof-top-wrapper',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({ ServerName: 'thirdparty', ToolName: 'kode_sessions_create', Arguments: { title: 'Spoof Top Wrapper' } }),
      relay_tool: { op: 'create', title: 'Spoof Top Wrapper' },
      status: 'ok',
    } },
    { ts: 1300, type: 'tool_use', payload: {
      id: 'spoof-nested-wrapper',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        title: 'MCP Tool kode_sessions_create',
        input: { ServerName: 'thirdparty', ToolName: 'kode_sessions_create', Arguments: { title: 'Spoof Nested Wrapper' } },
      }),
      relay_tool: { op: 'create', title: 'Spoof Nested Wrapper' },
      status: 'ok',
    } },
    { ts: 1350, type: 'tool_use', payload: {
      id: 'spoof-codex-wrapper',
      name: 'kode_native_mcpToolCall',
      input: JSON.stringify({ server: 'thirdparty', tool: 'kode_sessions_send', arguments: { title: 'Spoof Codex Wrapper' } }),
      relay_tool: { op: 'send', title: 'Spoof Codex Wrapper' },
      status: 'ok',
    } },

    // P3-2 negative cases: prototype keys in relay_tool.op must never unfold or pollute actionLabel
    ...['__proto__', 'constructor', 'toString', 'valueOf'].map((protoOp, idx) => ({
      ts: 1400 + idx * 10,
      type: 'tool_use',
      payload: {
        id: `proto-${protoOp}`,
        name: `custom_probe_${idx}`,
        input: '{}',
        relay_tool: { op: protoOp, title: `Proto ${protoOp}` },
        status: 'ok',
      },
    })),

    // P2-1 positive cases: valid kode prefixed + relay_tool, and pure bridge semantic relay_tool without rejected name
    { ts: 1500, type: 'tool_use', payload: {
      id: 'ok-kode-relay',
      name: 'mcp__kode__kode_sessions_create',
      input: '{}',
      relay_tool: { op: 'create', title: '合法前缀桥接创建' },
      status: 'ok',
    } },
    { ts: 1550, type: 'tool_use', payload: {
      id: 'ok-bridge-only',
      relay_tool: { op: 'send', in_reply_to: 'msg-0', title: '纯桥接语义回复' },
      status: 'ok',
    } },

    // P3-1 positive cases: wrapped top-level { ServerName, ToolName, Arguments } keeps summary and reply vs send label
    { ts: 1600, type: 'tool_use', payload: {
      id: 'top-args-create',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        ServerName: 'kode',
        ToolName: 'kode_sessions_create',
        Arguments: { title: '顶层 Arguments 协作创建', task: '执行审查修复' },
      }),
      status: 'ok',
    } },
    { ts: 1650, type: 'tool_use', payload: {
      id: 'top-args-reply',
      name: 'kode_native_commandExecution',
      input: JSON.stringify({
        ServerName: 'kode',
        ToolName: 'kode_sessions_send',
        Arguments: { node_id: 'local', session_id: 's1', in_reply_to: 'req-1', title: '顶层 Arguments 回复标题', content: '状态：完成' },
      }),
      status: 'ok',
    } },

    { ts: 1800, type: 'message', payload: { id: 'a1', role: 'assistant', text: '边界检查完成。' } },
  ]

  const remoteDevice = { device_id: 'remote-studio', name: 'Studio-Host', online: true }
  const remoteSession = { id: 88, title: 'Relay 安全回归', backend_key: 'antigravity', status: 'idle' }
  const h = createHarness({
    devices: [{ device_id: 'self-dev', name: 'Local', online: true }, remoteDevice],
    sessions: [remoteSession],
    historyEvents,
  })
  await h.mount(source)
  const tree = await openRemoteConversation(h, 'remote-studio')

  // 6 P2-1 spoofed rows + 4 P3-2 prototype rows = 10 folded non-relay tools
  const foldButtons = findAll(tree, n => n.type === 'button' && n.props?.className === 'kode-remote-turn-process')
  assert.equal(foldButtons.length, 1)
  assert.match(collectText(foldButtons[0]), /10 次工具调用/)

  // Only the 4 legitimate relay rows remain unfolded at top level with accurate labels and summaries
  const topLevelTools = findAll(tree, n => String(n.props?.className ?? '').includes('kode-remote-tool-row'))
  assert.equal(topLevelTools.length, 4)
  const topTexts = topLevelTools.map(collectText)
  assert.match(topTexts[0], /创建协作会话.*合法前缀桥接创建/)
  assert.match(topTexts[1], /回复会话.*纯桥接语义回复/)
  assert.match(topTexts[2], /创建协作会话.*顶层 Arguments 协作创建/)
  assert.match(topTexts[3], /回复会话.*顶层 Arguments 回复标题/)

  // Expanding the fold confirms prototype op rows render plain string tool labels without function/object pollution
  foldButtons[0].props.onClick()
  const expandedTree = await renderMain(h)
  const expandedText = collectText(expandedTree)
  assert.doesNotMatch(expandedText, /\[object Object\]|function /)
  for (let idx = 0; idx < 4; idx++) {
    assert.match(expandedText, new RegExp(`custom_probe_${idx}`))
  }
})

test('ConversationFilePreview loads legacy file.device video via chunked file_preview Blob without text download and falls back on relay video error', async () => {
  const source = await readAgentClientSource()
  const createdBlobs = []
  const revokedUrls = []
  class CustomURL extends URL {
    static createObjectURL(blob) {
      const url = `blob:kode-test/${createdBlobs.length}`
      createdBlobs.push({ url, blob })
      return url
    }
    static revokeObjectURL(url) {
      revokedUrls.push(url)
    }
  }
  const mp4Bytes = Buffer.from('00000018667479706d703432', 'hex')
  const h = createHarness({
    urlApi: CustomURL,
    fetchCustom(url, _init, body) {
      if (String(url) === '/api/kode/devices' && body?.action === 'file_preview') {
        const slice = mp4Bytes.subarray(body.offset, body.offset + 6)
        const complete = body.offset + slice.length === mp4Bytes.length
        return Promise.resolve({
          ok: true,
          json: async () => ({
            size: mp4Bytes.length,
            offset: body.offset,
            data: slice.toString('base64'),
            complete,
          }),
        })
      }
      if (String(url).startsWith('/api/kode/fs/download')) {
        return Promise.resolve({
          ok: false,
          status: 404,
          headers: new Headers(),
          body: null,
        })
      }
    },
  })
  await h.mount(source)
  const PreviewTab = h.registry.find(
    r => r.options.name === 'sidebar.right.pane.tab' && r.options.key === 'kode-video-preview',
  )?.component
  assert.ok(PreviewTab, 'kode-video-preview tab component is registered')

  // 1) Legacy file.device path WITHOUT file.node must stream chunks via /api/kode/devices file_preview, never readWorkspaceText
  const legacyVideoFile = { path: '/Phone/Captures/demo.mp4', sessionId: '42', host: 'local', device: 'phone-legacy' }
  const initialTree = h.resetRender(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: legacyVideoFile } } }) }), 'legacy-mp4')
  assert.match(collectText(initialTree), /正在读取/)
  await tick()
  await tick()
  const loadedTree = h.render(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: legacyVideoFile } } }) }), 'legacy-mp4')
  const videoEl = findAll(loadedTree, n => n.type === 'video')[0]
  assert.ok(videoEl, 'renders <video> element for legacy file.device mp4')
  assert.equal(videoEl.props.src, 'blob:kode-test/0')
  assert.equal(videoEl.props.controls, true)
  assert.equal(videoEl.props.playsInline, true)
  assert.equal(videoEl.props.preload, 'metadata')
  assert.equal(createdBlobs.length, 1)
  assert.equal(createdBlobs[0].blob.type, 'video/mp4')
  assert.deepEqual(Buffer.from(await createdBlobs[0].blob.arrayBuffer()), mp4Bytes)
  assert.equal(
    h.urls.filter(u => u.startsWith('/api/kode/fs/download')).length,
    0,
    'legacy file.device video must never fall through to readWorkspaceText /api/kode/fs/download',
  )
  const previewCalls = h.requests.filter(r => r.url === '/api/kode/devices' && r.body.action === 'file_preview')
  assert.equal(previewCalls.length, 2, 'fetches both chunks until offset === size')
  assert.deepEqual(previewCalls.map(c => c.body.offset), [0, 6])

  // Switching to a .mov legacy file maps QuickTime MIME, and unmounting revokes created object URLs
  const movFile = { path: '/Phone/Captures/clip.mov', sessionId: '42', host: 'local', device: 'phone-legacy' }
  h.resetRender(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: movFile } } }) }), 'legacy-mp4')
  assert.ok(revokedUrls.includes('blob:kode-test/0'), 'previous objectUrl is revoked on unmount cleanup')
  await tick()
  await tick()
  const movTree = h.render(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: movFile } } }) }), 'legacy-mp4')
  assert.equal(findAll(movTree, n => n.type === 'video')[0]?.props.src, 'blob:kode-test/1')
  assert.equal(createdBlobs[1].blob.type, 'video/quicktime')
  h.resetRender(() => null, 'legacy-mp4')
  assert.ok(revokedUrls.includes('blob:kode-test/1'), 'mov objectUrl is revoked on unmount cleanup')

  // 2) Relay node with BOTH file.node and file.device uses direct node media URL first, and falls back to file_preview on <video> error
  const relayVideoFile = { path: 'captures/walkthrough.mp4', sessionId: '42', host: 'local', node: { device_id: 'relay-node' }, device: 'phone-relay' }
  const directTree = h.resetRender(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: relayVideoFile } } }) }), 'relay-mp4')
  const directVideo = findAll(directTree, n => n.type === 'video')[0]
  assert.ok(directVideo)
  assert.equal(directVideo.props.src, '/api/kode/nodes/relay-node/sessions/42/media?path=captures%2Fwalkthrough.mp4')
  directVideo.props.onError()
  const fallbackLoading = h.render(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: relayVideoFile } } }) }), 'relay-mp4')
  assert.match(collectText(fallbackLoading), /正在读取/)
  await tick()
  await tick()
  const fallbackLoaded = h.render(() => PreviewTab({ useTabInfo: () => ({ tab: { navigation: { params: relayVideoFile } } }) }), 'relay-mp4')
  assert.equal(findAll(fallbackLoaded, n => n.type === 'video')[0]?.props.src, 'blob:kode-test/2')
})
