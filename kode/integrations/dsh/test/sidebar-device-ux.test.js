/** Verify unified single-entry device switching, isolated remote sidebar views
 *  for both SSH hosts and cloud/relay nodes, clean local view restoration,
 *  remote-scoped session creation/navigation, and local partner/worktree isolation. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()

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
  const anchorText = node.type === 'Menu' && node.props?.anchor ? collectText(node.props.anchor) : ''
  return [anchorText, ...(node.children ?? []).map(collectText)].filter(Boolean).join(' ')
}

const plain = value => JSON.parse(JSON.stringify(value))

const flush = () => new Promise(resolve => setTimeout(resolve, 15))

function createSidebarHarness({
  initialHost = 'local',
  nodes = [],
  directoryData,
  botsData = { bots: [] },
  worktreeLedger = { effective_root_dir: '', settings: {}, repositories: [], supported: true },
  remoteSessions = [],
  initialPanelId = null,
} = {}) {
  let plugin
  let currentHost = initialHost
  let catalogHost = initialHost
  let switching = false
  let revision = 0
  let activePanelId = initialPanelId
  const transportListeners = new Set()
  const panelListeners = new Set()
  const selectCalls = []
  const fetchCalls = []
  const openedLocalSessions = []
  const sidebarStyles = []

  const stateMap = new Map()
  let activeKey = 'root'
  let hookCursor = 0

  const react = {
    Component: class { constructor(props) { this.props = props } },
    Fragment: 'Fragment',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    memo: fn => fn,
    useState(initial) {
      const key = `${activeKey}#${hookCursor++}`
      if (!stateMap.has(key)) stateMap.set(key, typeof initial === 'function' ? initial() : initial)
      return [stateMap.get(key), next => stateMap.set(key, typeof next === 'function' ? next(stateMap.get(key)) : next)]
    },
    useEffect(fn, deps) {
      const key = `${activeKey}#eff${hookCursor++}`
      const prev = stateMap.get(key)
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const cleanup = fn()
        stateMap.set(key, { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined })
      }
    },
    useRef(value) {
      const key = `${activeKey}#ref${hookCursor++}`
      if (!stateMap.has(key)) stateMap.set(key, { current: value })
      return stateMap.get(key)
    },
    useId: () => `${activeKey}#id${hookCursor++}`,
    useMemo: fn => fn(),
    useCallback(fn, deps) {
      const key = `${activeKey}#cb${hookCursor++}`
      const prev = stateMap.get(key)
      const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) stateMap.set(key, { deps, fn })
      return stateMap.get(key).fn
    },
    useSyncExternalStore: (subscribe, get) => { subscribe(() => {}); return get() },
  }

  const primitives = new Proxy({}, { get: (_obj, key) => key })

  const publishTransport = () => {
    snapshot = { current: currentHost, switching, revision, catalogHost, priorSessionIds: new Set() }
    for (const fn of transportListeners) fn()
  }
  let snapshot = { current: currentHost, switching, revision, catalogHost, priorSessionIds: new Set() }

  const transport = {
    get current() { return currentHost },
    getSnapshot: () => snapshot,
    subscribe(fn) { transportListeners.add(fn); return () => transportListeners.delete(fn) },
    path(input, host = currentHost) {
      return host === 'local' ? input : `/api/kode/transport/${encodeURIComponent(host)}${input}`
    },
    async fetch(input, init, host = currentHost) {
      const url = this.path(input, host)
      return mockFetch(url, init)
    },
    async select(host, target = {}) {
      selectCalls.push({ host, target })
      currentHost = host
      catalogHost = host
      revision++
      publishTransport()
    },
  }

  async function mockFetch(url, init) {
    const raw = String(url)
    fetchCalls.push({ url: raw, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(init.body) } : {}) })
    const catalog = raw.match(/\/api\/kode\/nodes\/[^/]+\/(workspaces|backends)$/)?.[1]
    if (catalog === 'workspaces') return { ok: true, json: async () => ({ workspaces: [{ path: '/remote/app', title: 'Remote app' }] }) }
    if (catalog === 'backends') return { ok: true, json: async () => ({ backends: [{ key: 'codex', display_name: 'Codex' }] }) }
    if (raw.endsWith('/sessions') && init?.method === 'POST') {
      return { ok: true, json: async () => ({ id: 'new-remote', title: 'New remote task', cwd: '/remote/app', backend_key: 'codex' }) }
    }
    if (raw.includes('/api/kode/nodes/') && raw.includes('/history')) {
      return { ok: true, json: async () => ({ events: [] }) }
    }
    if (raw.includes('/api/kode/nodes') && !raw.includes('/sessions')) {
      return { ok: true, json: async () => ({ nodes }) }
    }
    if (raw.includes('/api/kode/nodes/') && raw.endsWith('/sessions')) {
      return { ok: true, json: async () => ({ sessions: remoteSessions }) }
    }
    if (raw.includes('/api/kode/project-hosts') && raw.includes('view=directory')) {
      return { ok: true, json: async () => ({ ...directoryData, current: currentHost }) }
    }
    if (raw.includes('/api/kode/project-hosts')) {
      return {
        ok: true,
        json: async () => ({
          current: currentHost,
          hosts: (directoryData?.hosts ?? []).map(h => ({ id: h.id, name: h.name, node_id: h.node_id })),
        }),
      }
    }
    if (raw.includes('/api/kode/bots?watches=1')) {
      return { ok: true, json: async () => ({ watches: [], runs: [], tasks: [], revision: 1 }) }
    }
    if (raw.includes('/api/kode/bots')) {
      return { ok: true, json: async () => botsData }
    }
    if (raw.includes('/api/kode/session-tree')) {
      return { ok: true, json: async () => ({ links: [] }) }
    }
    if (raw.includes('/api/kode/worktrees/ledger')) {
      return { ok: true, json: async () => worktreeLedger }
    }
    if (raw.includes('/api/kode/session-lifecycle')) {
      return { ok: true, json: async () => ({ tree: null }) }
    }
    return { ok: true, json: async () => ({}) }
  }

  const registry = []
  const nativeWorkspace = props => ({ type: 'NativeWorkspaces', props, children: [] })
  const sidebarShell = { options: { name: 'sidebar.workspaces' }, component: nativeWorkspace, store: {} }
  const mainShell = { options: { name: 'main.conversation' }, component: () => ({ type: 'NativeMain', props: {}, children: [] }) }

  vm.runInNewContext(source, {
    window: {
      dispatchEvent() {},
      addEventListener() {},
      removeEventListener() {},
      __ModuleLoader__: {
        load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)) },
      },
    },
    document: {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      documentElement: { classList: { toggle() {}, remove() {} } },
      createElement: () => ({
        textContent: '',
        remove() {},
      }),
      head: { append(el) { if (el?.textContent) sidebarStyles.push(el.textContent) } },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    requestAnimationFrame() {},
    cancelAnimationFrame() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    setTimeout: (...args) => { const t = setTimeout(...args); t.unref?.(); return t },
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    fetch: mockFetch,
  })

  const layout = {
    panelInfo: {
      getSnapshot: () => ({ activePanelId }),
      subscribe(fn) { panelListeners.add(fn); return () => panelListeners.delete(fn) },
    },
    selectPanel(id) {
      activePanelId = id
      for (const fn of panelListeners) fn()
    },
    beginNavigation() {},
    closeRightbar() {},
  }

  const ctx = {
    provide(k, v) { this[k] = v },
    get(k) { return this[k] },
    kodeTransport: transport,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ ids: [], byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: { list: { subscribe: () => () => {}, getSnapshot: () => ({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }) } },
    uiWorkspace: { openSession: async id => { openedLocalSessions.push(id) } },
    layout,
    slots: {
      entries: name => [
        ...(name === 'sidebar.workspaces' ? [sidebarShell] : []),
        ...(name === 'main.conversation' ? [mainShell] : []),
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

  function expand(node, path = 'r') {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((item, idx) => expand(item, `${path}.${idx}`)).filter(v => v !== null)
    if (typeof node.type === 'function') {
      const compKey = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      const prevKey = activeKey, prevCursor = hookCursor
      activeKey = compKey; hookCursor = 0
      try {
        return expand(node.type.prototype?.render
          ? new node.type({ ...node.props, children: node.children }).render()
          : node.type(node.props), compKey)
      } finally {
        activeKey = prevKey; hookCursor = prevCursor
      }
    }
    return {
      ...node,
      children: (node.children ?? []).map((child, idx) => expand(child, `${path}/${idx}`)).filter(v => v !== null),
    }
  }

  return {
    transport,
    layout,
    get activePanelId() { return activePanelId },
    selectCalls,
    fetchCalls,
    openedLocalSessions,
    sidebarStyles,
    sidebarShell,
    mainShell,
    switcher: registry.find(r => r.options.id === 'kode-device-switcher').component,
    setHost(nextHost, nextSwitching = false) {
      currentHost = nextHost
      catalogHost = nextHost
      switching = nextSwitching
      revision++
      publishTransport()
    },
    render(fn, scope = 'view') {
      activeKey = scope; hookCursor = 0
      return expand(fn(), scope)
    },
  }
}

function makeSidebarProps(nativeSessions, nativeWorkspaces, overrides = {}) {
  return {
    wide: true,
    useSessions: sel => sel(nativeSessions),
    useWorkspaces: sel => sel(nativeWorkspaces),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    actions: {},
    open() {},
    startSession() {},
    renderSlot: () => null,
    requestSessionRename() {},
    renameWorkspace() {},
    deleteWorkspace() {},
    insertWorkspaceBefore() {},
    unarchiveSession() {},
    ...overrides,
  }
}

test('top switcher to SSH host enters isolated remote view (hiding local sections and panels) and returns cleanly to local', async () => {
  const nodes = [
    { node_id: 'self-mac', display_name: 'MARXWA', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    { node_id: 'ssh-marx', display_name: 'marx-cvm', is_local: false, online: true, preferred_transport: 'ssh', transports: { ssh: { host: 'marx-cvm' } } },
    { node_id: 'cloud-studio', display_name: 'Mac Studio', is_local: false, online: true, preferred_transport: 'cloud', transports: { cloud: { kind: 'account_relay', device_id: 'cloud-studio' } } },
  ]
  const botsData = {
    bots: [
      {
        id: 'bot-home',
        name: '小奏',
        home: '/local/.kode/bots/bot-home',
        workspace: '/local/.kode/bots/bot-home',
        main_session_id: 's-bot-main',
        sessions: [{ id: 's-bot-main' }, { id: 's-bot-side' }],
      },
      {
        id: 'bot-shared',
        name: '助手',
        home: '/local/.kode/bots/bot-shared',
        default_cwd: '/local/palm-tools',
        workspace: '/local/palm-tools',
        main_session_id: 's-bot-shared',
        sessions: [{ id: 's-bot-shared' }],
      },
    ],
  }
  const directoryData = {
    hosts: [
      {
        id: 'local',
        name: '此计算机',
        status: 'online',
        workspaces: [
          { id: 'ws-bot-folder', title: '小奏', path: '/local/.kode/bots/bot-home', sessionIds: ['s-bot-main'] },
          { id: 'ws-local-repo', title: 'palm-tools', path: '/local/palm-tools', sessionIds: ['s-local-work', 's-bot-shared'] },
        ],
        sessions: [
          { id: 's-bot-main', title: '小奏主会话', cwd: '/local/.kode/bots/bot-home' },
          { id: 's-bot-side', title: '小奏子会话', cwd: '/local/.kode/bots/bot-home' },
          { id: 's-bot-shared', title: '助手共享目录会话', cwd: '/local/palm-tools' },
          { id: 's-local-work', title: '本地开发任务', cwd: '/local/palm-tools' },
        ],
        pinnedSessionIds: ['s-bot-side'],
        archivedSessionIds: [],
      },
      {
        id: 'ssh-marx',
        name: 'marx-cvm',
        node_id: 'ssh-marx',
        status: 'online',
        workspaces: [
          { id: 'ws-cvm', title: 'cvm-test', path: '/home/marx/cvm-test', sessionIds: ['s-ssh-1'] },
        ],
        sessions: [
          { id: 's-ssh-1', title: 'SSH 任务', cwd: '/home/marx/cvm-test' },
        ],
        pinnedSessionIds: [],
        archivedSessionIds: [],
      },
    ],
  }
  const worktreeLedger = {
    effective_root_dir: '/local/worktrees',
    settings: {},
    supported: true,
    repositories: [
      {
        primary_path: '/local/palm-tools',
        primary: { path: '/local/palm-tools', branch: 'main' },
        worktrees: [
          { path: '/local/palm-tools', is_primary: true, branch: 'main' },
          { path: '/local/worktrees/palm-tools/feat-ux', is_primary: false, branch: 'feat-ux', owner_session_id: 's-local-work' },
        ],
      },
    ],
  }

  const h = createSidebarHarness({ nodes, directoryData, botsData, worktreeLedger, initialPanelId: 'kode-memory' })
  const newSessionBtn = { type: 'NewSessionButton', props: {}, children: [] }
  const localProps = makeSidebarProps(
    {
      ids: ['s-bot-main', 's-bot-side', 's-bot-shared', 's-local-work'],
      byId: {
        's-bot-main': { id: 's-bot-main', title: '小奏主会话', blank: false },
        's-bot-side': { id: 's-bot-side', title: '小奏子会话', blank: false },
        's-bot-shared': { id: 's-bot-shared', title: '助手共享目录会话', blank: false },
        's-local-work': { id: 's-local-work', title: '本地开发任务', blank: false },
      },
      phase: 'ready',
    },
    {
      items: [
        { workspaceId: 'ws-bot-folder', title: '小奏', path: '/local/.kode/bots/bot-home', sessionIds: ['s-bot-main'] },
        { workspaceId: 'ws-local-repo', title: 'palm-tools', path: '/local/palm-tools', sessionIds: ['s-local-work', 's-bot-shared'] },
      ],
      archivedSessionIds: [],
      pinnedSessionIds: [],
      phase: 'ready',
      state: 'idle',
    },
  )

  // 1. Local view: single top switcher, native New Session only, NO New remote session button, NO expandable node list
  h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  h.render(() => h.sidebarShell.component(localProps), 'sidebar')
  await flush()
  const localBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  const localSidebar = h.render(() => h.sidebarShell.component(localProps), 'sidebar')

  assert.equal(localBar.props['data-device-scope'], 'local')
  assert.equal(localBar.props['data-transport-scope'], 'local')
  assert.equal(findAll(localBar, n => n.type === 'NewSessionButton').length, 1)
  assert.doesNotMatch(collectText(localBar), /新建远端会话/, 'local sidebar actions must not render New remote session button')
  assert.equal(findAll(localBar, n => n.props?.['data-kode-return-local'] === 'true').length, 0)
  assert.equal(findAll(localSidebar, n => n.type === 'details' || n.props?.className === 'kode-remote-node-list').length, 0,
    'local sidebar must not render expandable remote device list below Workspaces')
  assert.ok(findAll(localSidebar, n => n.props?.['data-kode-section-key'] === 'bots').length === 1)
  assert.ok(findAll(localSidebar, n => n.props?.['data-kode-section-key'] === 'worktrees').length === 1)

  // 2. Switch to marx-cvm (paired SSH host) via top switcher -> isolated remote SSH view
  h.fetchCalls.length = 0
  await findAll(localBar, n => n.type === 'Menu')[0].props.onSelect('ssh-marx')
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'ssh-marx', target: {} })

  // Any open local panel is closed and blocked while in SSH remote scope
  assert.equal(h.activePanelId, null, 'open local panel closes when switching to SSH host')
  for (const panel of ['kode-memory', 'kode-bots', 'kode-worktrees', 'kode-hub', 'plugins', 'schedules', 'kode-panel:kode.team:team']) {
    h.layout.selectPanel(panel)
    assert.equal(h.activePanelId, null, `local panel ${panel} cannot stay open on SSH remote host`)
  }

  // CSS rules hide local panelList, footArea, and brand whenever data-device-scope="remote"
  const css = h.sidebarStyles.join('\n')
  assert.match(css, /:has\(\[data-device-scope="remote"\]\).*panelList/)
  assert.match(css, /:has\(\[data-device-scope="remote"\]\).*footArea/)
  assert.match(css, /:has\(\[data-device-scope="remote"\]\).*brand/)

  const sshBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(sshBar.props['data-device-scope'], 'remote', 'SSH host enters isolated remote device scope')
  assert.equal(sshBar.props['data-transport-scope'], 'ssh')
  assert.equal(findAll(sshBar, n => n.type === 'NewSessionButton').length, 0, 'local New Session button is hidden in SSH remote view')
  const sshSwitcher = findAll(sshBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.equal(sshSwitcher.props['data-remote'], true)
  assert.equal(sshSwitcher.props['data-remote-kind'], 'ssh')
  assert.match(collectText(sshSwitcher), /marx-cvm/)
  assert.doesNotMatch(collectText(sshSwitcher), /SSH 连接/, 'switcher trigger keeps full width for device name without inline transport pill')
  const sshTrigger = findAll(sshSwitcher, n => n.type === 'Menu')[0].props.anchor
  assert.match(sshTrigger.props['aria-label'], /marx-cvm · SSH 连接/)
  assert.equal(findAll(sshBar, n => n.type === 'Menu')[0].props.selectedId, 'ssh-marx')
  const returnBtn = findAll(sshBar, n => n.props?.['data-kode-return-local'] === 'true')[0]
  assert.ok(returnBtn, 'dedicated return-to-local button is present in remote SSH switcher')
  assert.equal(returnBtn.props['aria-label'], '返回此设备')

  // Render sidebar on ssh-marx -> local Partners, Worktree, and local Workspaces are ALL hidden
  const sshProps = makeSidebarProps(
    { ids: ['s-ssh-1'], byId: { 's-ssh-1': { id: 's-ssh-1', title: 'SSH 任务', blank: false } }, phase: 'ready' },
    { items: [{ workspaceId: 'ws-cvm', title: 'cvm-test', path: '/home/marx/cvm-test', sessionIds: ['s-ssh-1'] }], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' },
  )
  h.render(() => h.sidebarShell.component(sshProps), 'sidebar')
  await flush()
  const sshSidebar = h.render(() => h.sidebarShell.component(sshProps), 'sidebar')
  assert.equal(sshSidebar.props['data-device-scope'], 'remote')
  assert.equal(sshSidebar.props['data-remote-kind'], 'ssh')
  assert.equal(findAll(sshSidebar, n => n.props?.['data-kode-section-key'] === 'bots').length, 0, 'local Partners section is hidden in SSH remote view')
  assert.equal(findAll(sshSidebar, n => n.props?.['data-kode-section-key'] === 'worktrees').length, 0, 'local Worktree section is hidden in SSH remote view')
  assert.match(collectText(sshSidebar), /SSH 连接 · 在线/)

  // Only ssh-marx's own workspaces and sessions appear — zero local workspaces or local bot rows
  const sshNative = findAll(sshSidebar, n => n.type === 'NativeWorkspaces')[0]
  const sshWsItems = sshNative.props.useWorkspaces(s => s.items)
  assert.deepEqual(
    plain(sshWsItems.map(w => [w.workspaceId, w.sessionIds])),
    [['ws-cvm', ['s-ssh-1']]],
    'SSH remote sidebar shows ONLY active SSH host workspaces, never local workspaces',
  )
  const sshSessionIds = sshNative.props.useSessions(s => s.ids)
  assert.deepEqual(plain(sshSessionIds), ['s-ssh-1'])

  // Local bots, session-tree, and worktree ledger must NEVER hit /api/kode/transport/ssh-marx/...
  const leakedRemoteCalls = h.fetchCalls
    .map(c => c.url)
    .filter(url => url.startsWith('/api/kode/transport/ssh-marx/')
      && (/\/api\/kode\/(?:bots|session-tree|worktrees\/ledger)/.test(url)))
  assert.deepEqual(leakedRemoteCalls, [], 'local bots, session tree, and worktree ledger stay pinned to local')

  // 3. Create a remote session from inside the isolated SSH view -> stays on SSH host and opens RemoteDeviceConversation
  const createTrigger = findAll(sshSidebar, n => n.props?.['data-kode-remote-create'] === 'true')[0]
  assert.ok(createTrigger, 'remote SSH view provides clean remote-scoped session creation action')
  createTrigger.props.onClick()
  h.render(() => h.sidebarShell.component(sshProps), 'sidebar')
  await flush()
  const sshModalTree = h.render(() => h.sidebarShell.component(sshProps), 'sidebar')
  assert.match(collectText(sshModalTree), /marx-cvm/)
  assert.match(collectText(sshModalTree), /Remote app/)
  findAll(sshModalTree, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Check remote build' } })
  const createConfirm = findAll(h.render(() => h.sidebarShell.component(sshProps), 'sidebar'), n => n.type === 'Modal')[0].props.footer.children[1]
  assert.equal(createConfirm.props.disabled, false)
  await createConfirm.props.onClick()
  assert.deepEqual(h.fetchCalls.find(call => call.method === 'POST' && call.url.endsWith('/ssh-marx/sessions')), {
    url: '/api/kode/nodes/ssh-marx/sessions',
    method: 'POST',
    body: { cwd: '/remote/app', backend_key: 'codex', prompt: 'Check remote build' },
  })
  assert.equal(h.transport.current, 'ssh-marx', 'creating a session inside remote SSH view keeps remote SSH scope active')
  const sshMain = h.render(() => h.mainShell.component({}), 'main')
  assert.match(collectText(sshMain), /New remote task/)

  // 4. Click return button -> restores local transport and full local sidebar (Partners, Worktree, Workspaces, New Session)
  returnBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })

  const restoredBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(restoredBar.props['data-device-scope'], 'local')
  assert.equal(restoredBar.props['data-transport-scope'], 'local')
  assert.equal(findAll(restoredBar, n => n.type === 'NewSessionButton').length, 1)
  assert.equal(findAll(restoredBar, n => n.props?.['data-kode-return-local'] === 'true').length, 0)

  const restoredSidebar = h.render(() => h.sidebarShell.component(localProps), 'sidebar')
  assert.equal(restoredSidebar.props['data-device-scope'], 'local')
  const restoredBots = findAll(restoredSidebar, n => n.props?.['data-kode-section-key'] === 'bots')[0]
  const restoredWorktrees = findAll(restoredSidebar, n => n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.ok(restoredBots, 'local Partners section restores after returning to local device')
  assert.match(collectText(restoredBots), /小奏/)
  assert.match(collectText(restoredBots), /助手/)
  assert.ok(restoredWorktrees, 'local Worktree section restores after returning to local device')
  assert.match(collectText(restoredWorktrees), /palm-tools/)
  assert.match(collectText(restoredWorktrees), /feat-ux/)
  const restoredNative = findAll(restoredSidebar, n => n.type === 'NativeWorkspaces')[0]
  assert.ok(restoredNative.props.useWorkspaces(s => s.items).some(w => w.workspaceId === 'ws-local-repo'))
  const restoredMain = h.render(() => h.mainShell.component({}), 'main')
  assert.equal(findAll(restoredMain, n => n.type === 'NativeMain').length, 1, 'returning to local clears remote conversation view')
})

test('cloud/relay device view isolates sidebar, opens and creates remote sessions without leaving device, and restores local cleanly', async () => {
  const nodes = [
    { node_id: 'self-mac', display_name: 'MARXWA', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    { node_id: 'ssh-marx', display_name: 'marx-cvm', is_local: false, online: true, preferred_transport: 'ssh', transports: { ssh: { host: 'marx-cvm' } } },
    { node_id: 'cloud-studio', display_name: 'Mac Studio', is_local: false, online: true, preferred_transport: 'cloud', transports: { cloud: { kind: 'account_relay', device_id: 'cloud-studio' } } },
  ]
  const directoryData = {
    hosts: [
      { id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] },
      { id: 'ssh-marx', name: 'marx-cvm', node_id: 'ssh-marx', status: 'online', workspaces: [], sessions: [] },
    ],
  }
  const remoteSessions = [
    { id: 'rs-1', title: 'Studio task', backend_key: 'codex', cwd: '/Users/dev/app', status: 'idle' },
  ]
  const h = createSidebarHarness({ nodes, directoryData, remoteSessions })
  const newSessionBtn = { type: 'NewSessionButton', props: {}, children: [] }

  // 1. Start from SSH host, then switch via top switcher to cloud-studio
  h.setHost('ssh-marx')
  h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  await flush()
  const sshBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  findAll(sshBar, n => n.type === 'Menu')[0].props.onSelect('cloud-studio')
  await flush()

  const remoteBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(remoteBar.props['data-device-scope'], 'remote')
  assert.equal(findAll(remoteBar, n => n.type === 'NewSessionButton').length, 0)
  const remoteSwitcher = findAll(remoteBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.equal(remoteSwitcher.props['data-remote-kind'], 'device')
  assert.match(collectText(remoteSwitcher), /Mac Studio/)

  // 2. RemoteDeviceSidebar renders transport + online status, remote sessions, and clean remote create action
  const sidebarProps = {
    wide: true,
    useSessions: s => s({ ids: [], byId: {} }),
    useWorkspaces: s => s({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }
  h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar')
  await flush()
  const remoteSidebar = h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar')
  assert.equal(findAll(remoteSidebar, n => n.props?.className?.includes?.('kode-remote-empty')).length, 0,
    'online remote sidebar with sessions omits redundant empty status paragraph')
  assert.match(collectText(remoteSidebar), /Kode 账号 · 在线/)
  assert.match(collectText(remoteSidebar), /Studio task/)

  // Open existing remote session from sidebar
  const existingRow = findAll(remoteSidebar, n => n.props?.className === 'kode-remote-session-row')[0]
  existingRow.props.onClick()
  const activeSidebar = h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar')
  assert.equal(findAll(activeSidebar, n => n.props?.className?.includes('kode-remote-session-row is-active')).length, 1)

  // Create a new remote session from inside RemoteDeviceSidebar -> stays on cloud-studio
  const createBtn = findAll(activeSidebar, n => n.props?.['data-kode-remote-create'] === 'true')[0]
  assert.ok(createBtn, 'RemoteDeviceSidebar exposes remote-scoped New remote session action')
  createBtn.props.onClick()
  h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar')
  await flush()
  const modalSidebar = h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar')
  assert.match(collectText(modalSidebar), /Remote app/)
  findAll(modalSidebar, n => n.type === 'textarea')[0].props.onChange({ target: { value: 'Hello cloud' } })
  const confirmBtn = findAll(h.render(() => h.sidebarShell.component(sidebarProps), 'remote-sidebar'), n => n.type === 'Modal')[0].props.footer.children[1]
  assert.equal(confirmBtn.props.disabled, false)
  await confirmBtn.props.onClick()
  assert.deepEqual(h.fetchCalls.find(call => call.method === 'POST' && call.url.endsWith('/cloud-studio/sessions')), {
    url: '/api/kode/nodes/cloud-studio/sessions',
    method: 'POST',
    body: { cwd: '/remote/app', backend_key: 'codex', prompt: 'Hello cloud' },
  })
  const stillRemoteBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(stillRemoteBar.props['data-device-scope'], 'remote', 'creating a cloud session stays in that remote device view')
  assert.match(collectText(stillRemoteBar), /Mac Studio/)

  // 3. One-click return restores BOTH activeDeviceId=null AND transport='local'
  const remoteReturnBtn = findAll(stillRemoteBar, n => n.props?.['data-kode-return-local'] === 'true')[0]
  assert.ok(remoteReturnBtn)
  remoteReturnBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })
  const restoredBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(restoredBar.props['data-device-scope'], 'local')
  assert.equal(restoredBar.props['data-transport-scope'], 'local')
  assert.equal(findAll(restoredBar, n => n.type === 'NewSessionButton').length, 1)
})

test('standalone SSH host is switchable from DeviceSwitcherBar, enters isolated SSH view, and returns to local', async () => {
  const nodes = [
    { node_id: 'self-mac', display_name: 'MARXWA', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
  ]
  const directoryData = {
    hosts: [
      { id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] },
      {
        id: 'ssh-standalone',
        name: 'build-box',
        status: 'online',
        workspaces: [{ id: 'ws-build', title: 'firmware', path: '/srv/firmware', sessionIds: ['s-b1'] }],
        sessions: [{ id: 's-b1', title: 'Build job', cwd: '/srv/firmware' }],
      },
    ],
  }
  const h = createSidebarHarness({ initialHost: 'local', nodes, directoryData })
  const startedWorkspaces = []

  // Even with no remote nodes in /api/kode/nodes, standalone SSH host appears in top switcher
  h.render(() => h.switcher({ wide: true, children: null }), 'switcher')
  await flush()
  const localBar = h.render(() => h.switcher({ wide: true, children: null }), 'switcher')
  const localMenu = findAll(localBar, n => n.type === 'Menu')[0]
  assert.ok(localMenu.props.items.some(item => item.id === '__ssh__:ssh-standalone'), 'standalone SSH host is listed in top switcher')
  await localMenu.props.onSelect('__ssh__:ssh-standalone')
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'ssh-standalone', target: {} })

  const sshBar = h.render(() => h.switcher({ wide: true, children: null }), 'switcher')
  assert.equal(sshBar.props['data-device-scope'], 'remote')
  const switcherEl = findAll(sshBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.match(collectText(switcherEl), /build-box/)
  const triggerBtn = findAll(switcherEl, n => n.type === 'Menu')[0].props.anchor
  assert.match(triggerBtn.props['aria-label'], /build-box · SSH 连接/)
  assert.equal(findAll(sshBar, n => n.type === 'Menu')[0].props.selectedId, '__ssh__:ssh-standalone')

  // Clicking New remote session on standalone SSH host starts a native session in its remote workspace
  const sshProps = makeSidebarProps(
    { ids: ['s-b1'], byId: { 's-b1': { id: 's-b1', title: 'Build job', blank: false } }, phase: 'ready' },
    { items: [{ workspaceId: 'ws-build', title: 'firmware', path: '/srv/firmware', sessionIds: ['s-b1'] }], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' },
    { startSession: id => startedWorkspaces.push(id) },
  )
  const sshSidebar = h.render(() => h.sidebarShell.component(sshProps), 'standalone-ssh-sidebar')
  const createBtn = findAll(sshSidebar, n => n.props?.['data-kode-remote-create'] === 'true')[0]
  assert.ok(createBtn)
  createBtn.props.onClick()
  assert.deepEqual(startedWorkspaces, ['ws-build'])

  // Return to this device via menu __local__
  findAll(sshBar, n => n.type === 'Menu')[0].props.onSelect('__local__')
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })
})
