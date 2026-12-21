/** Verify device/host scope separation, SSH session isolation from local bots/worktrees,
 *  explicit one-click return to this device, and clean remote device sidebar presentation. */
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
} = {}) {
  let plugin
  let currentHost = initialHost
  let catalogHost = initialHost
  let switching = false
  let revision = 0
  const transportListeners = new Set()
  const selectCalls = []
  const fetchCalls = []
  const openedLocalSessions = []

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
          hosts: (directoryData?.hosts ?? []).map(h => ({ id: h.id, name: h.name })),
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
      createElement: () => ({ remove() {} }),
      head: { append() {} },
    },
    CustomEvent: class {},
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

  const ctx = {
    provide(k, v) { this[k] = v },
    get(k) { return this[k] },
    kodeTransport: transport,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ ids: [], byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: { list: { subscribe: () => () => {}, getSnapshot: () => ({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }) } },
    uiWorkspace: { openSession: async id => { openedLocalSessions.push(id) } },
    layout: { selectPanel() {}, beginNavigation() {}, closeRightbar() {} },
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
    selectCalls,
    fetchCalls,
    openedLocalSessions,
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

test('opening a remote SSH session keeps local bots & worktrees pinned to local and never leaks local bots into Workspaces', async () => {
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

  const h = createSidebarHarness({ directoryData, botsData, worktreeLedger })
  const makeSidebarProps = (nativeSessions, nativeWorkspaces) => ({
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
  })

  // 1. Initial local render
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
  h.render(() => h.sidebarShell.component(localProps), 'sidebar')
  await flush()
  const localTree = h.render(() => h.sidebarShell.component(localProps), 'sidebar')
  const localNative = findAll(localTree, n => n.type === 'NativeWorkspaces')[0]
  const localWsItems = localNative.props.useWorkspaces(s => s.items)
  assert.deepEqual(
    plain(localWsItems.map(w => [w.workspaceId, w.sessionIds])),
    [
      ['ws-local-repo', ['s-local-work']],
      ['kode-host:ssh-marx/ws-cvm', ['kode-host:ssh-marx/s-ssh-1']],
    ],
    'on local host, bot folders and bot sessions are excluded from Workspaces',
  )

  // 2. Click the remote SSH session -> switches kodeTransport to ssh-marx
  h.fetchCalls.length = 0
  localNative.props.open('kode-host:ssh-marx/s-ssh-1')
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'ssh-marx', target: { sessionId: 's-ssh-1', refreshNative: false } })

  // Render sidebar now that transport.current === 'ssh-marx'
  const sshProps = makeSidebarProps(
    { ids: ['s-ssh-1'], byId: { 's-ssh-1': { id: 's-ssh-1', title: 'SSH 任务', blank: false } }, phase: 'ready' },
    { items: [{ workspaceId: 'ws-cvm', title: 'cvm-test', path: '/home/marx/cvm-test', sessionIds: ['s-ssh-1'] }], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' },
  )
  h.render(() => h.sidebarShell.component(sshProps), 'sidebar')
  await flush()
  const sshTree = h.render(() => h.sidebarShell.component(sshProps), 'sidebar')

  // Local bots, watches, session-tree, and worktree ledger must NEVER hit /api/kode/transport/ssh-marx/...
  const leakedRemoteCalls = h.fetchCalls
    .map(c => c.url)
    .filter(url => url.startsWith('/api/kode/transport/ssh-marx/')
      && (/\/api\/kode\/(?:bots|session-tree|worktrees\/ledger)/.test(url)))
  assert.deepEqual(leakedRemoteCalls, [], 'local bots, session tree, and worktree ledger stay pinned to local')

  // Local Bots section still renders local partners intact
  const botSection = findAll(sshTree, n => n.props?.['data-kode-section-key'] === 'bots')[0]
  assert.ok(botSection, 'local BotsSidebarSection stays mounted while viewing an SSH session')
  assert.match(collectText(botSection), /小奏/)
  assert.match(collectText(botSection), /助手/)

  // Local Worktree section stays pinned to local repositories
  const wtSection = findAll(sshTree, n => n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.ok(wtSection, 'local WorktreesSidebarSection stays mounted while viewing an SSH session')
  assert.match(collectText(wtSection), /palm-tools/)
  assert.match(collectText(wtSection), /feat-ux/)

  // Local bots must NOT leak into Workspaces (neither bot home folder, shared workspace bot session, nor ungrouped local host status)
  const sshNative = findAll(sshTree, n => n.type === 'NativeWorkspaces')[0]
  const sshWsItems = sshNative.props.useWorkspaces(s => s.items)
  assert.deepEqual(
    plain(sshWsItems.map(w => [w.workspaceId, w.sessionIds])),
    [
      ['kode-host:local/ws-local-repo', ['kode-host:local/s-local-work']],
      ['ws-cvm', ['s-ssh-1']],
    ],
    'on SSH host, local bot folders and foreign-qualified local bot sessions never leak into Workspaces',
  )
  const sshSessionIds = sshNative.props.useSessions(s => s.ids)
  assert.ok(!sshSessionIds.includes('kode-host:local/s-bot-main'))
  assert.ok(!sshSessionIds.includes('kode-host:local/s-bot-shared'))
  assert.ok(!sshSessionIds.includes('kode-host:local/s-bot-side'))

  // Clicking a local partner while on SSH host switches transport back to local with that partner's session
  const botOpenBtn = findAll(botSection, n => n.type === 'button' && n.props?.className === 'kode-bot-open' && n.props?.['aria-label'] === '小奏')[0]
  assert.ok(botOpenBtn, 'local partner card button renders')
  botOpenBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: { sessionId: 's-bot-main' } })
})

test('DeviceSwitcherBar reflects active SSH host, provides one-click return to this device, and unifies cloud device return', async () => {
  const nodes = [
    { node_id: 'self-mac', display_name: 'MARXWA', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
    { node_id: 'ssh-marx', display_name: 'marx-cvm', is_local: false, online: true, preferred_transport: 'ssh', transports: { ssh: { host: 'marx-cvm' } } },
    { node_id: 'cloud-studio', display_name: 'Mac Studio', is_local: false, online: true, preferred_transport: 'cloud', transports: { cloud: { kind: 'account_relay', device_id: 'cloud-studio' } } },
  ]
  const directoryData = {
    hosts: [
      { id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] },
      { id: 'ssh-marx', name: 'marx-cvm', status: 'online', workspaces: [], sessions: [] },
    ],
  }
  const remoteSessions = [
    { id: 'rs-1', title: 'Studio task', backend_key: 'codex', cwd: '/Users/dev/app', status: 'idle' },
  ]
  const h = createSidebarHarness({ nodes, directoryData, remoteSessions })
  const newSessionBtn = { type: 'NewSessionButton', props: {}, children: [] }

  // 1. Local state: shows This device, no return button, New Session visible
  h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  await flush()
  const localBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(localBar.props['data-device-scope'], 'local')
  assert.equal(localBar.props['data-transport-scope'], 'local')
  const localSwitcher = findAll(localBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.equal(localSwitcher.props['data-remote'], false)
  assert.equal(localSwitcher.props['data-remote-kind'], 'local')
  assert.match(collectText(localSwitcher), /此设备 · MARXWA/)
  assert.equal(findAll(localBar, n => n.props?.['data-kode-return-local'] === 'true').length, 0)
  assert.equal(findAll(localBar, n => n.type === 'NewSessionButton').length, 1)

  // A paired device enters SSH transport and keeps the federated shell.
  await findAll(localBar, n => n.type === 'Menu')[0].props.onSelect('ssh-marx')
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'ssh-marx', target: {} })
  const sshBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(sshBar.props['data-device-scope'], 'local', 'SSH session keeps federated local shell chrome')
  assert.equal(sshBar.props['data-transport-scope'], 'ssh')
  const sshSwitcher = findAll(sshBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.equal(sshSwitcher.props['data-remote'], true)
  assert.equal(sshSwitcher.props['data-remote-kind'], 'ssh')
  assert.match(collectText(sshSwitcher), /marx-cvm/)
  assert.match(collectText(sshSwitcher), /SSH 连接/)
  const sshMenu = findAll(sshBar, n => n.type === 'Menu')[0]
  assert.equal(sshMenu.props.selectedId, 'ssh-marx', 'dropdown highlights the active SSH host instead of local')

  // Dedicated one-click return button returns transport to local without clicking another session
  const returnBtn = findAll(sshBar, n => n.props?.['data-kode-return-local'] === 'true')[0]
  assert.ok(returnBtn, 'one-click return button is visible when an SSH host is active')
  assert.equal(returnBtn.props['aria-label'], '返回此设备')
  returnBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })

  // 3. Re-enter SSH host, then select __local__ from the dropdown menu -> also returns to local
  h.setHost('ssh-marx')
  const sshBar2 = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  findAll(sshBar2, n => n.type === 'Menu')[0].props.onSelect('__local__')
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })

  // 4. From SSH host, switch to remote cloud device -> enters RemoteDeviceSidebar -> one-click return restores BOTH device scope and local transport
  h.setHost('ssh-marx')
  const sshBar3 = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  findAll(sshBar3, n => n.type === 'Menu')[0].props.onSelect('cloud-studio')
  await flush()

  const remoteBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(remoteBar.props['data-device-scope'], 'remote')
  assert.equal(findAll(remoteBar, n => n.type === 'NewSessionButton').length, 0)
  const remoteSwitcher = findAll(remoteBar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.equal(remoteSwitcher.props['data-remote-kind'], 'device')
  assert.match(collectText(remoteSwitcher), /Mac Studio/)

  // RemoteDeviceSidebar hides redundant "在线" empty text once sessions load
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
  assert.match(collectText(remoteSidebar), /Studio task/)

  // One-click return restores BOTH activeDeviceId=null AND transport='local'
  const remoteReturnBtn = findAll(remoteBar, n => n.props?.['data-kode-return-local'] === 'true')[0]
  assert.ok(remoteReturnBtn)
  remoteReturnBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })
  const restoredBar = h.render(() => h.switcher({ wide: true, children: newSessionBtn }), 'switcher')
  assert.equal(restoredBar.props['data-device-scope'], 'local')
  assert.equal(restoredBar.props['data-transport-scope'], 'local')
  assert.equal(findAll(restoredBar, n => n.type === 'NewSessionButton').length, 1)
})

test('DeviceSwitcherBar still renders for an active standalone SSH host even when /api/kode/nodes has no remote nodes', async () => {
  const nodes = [
    { node_id: 'self-mac', display_name: 'MARXWA', is_local: true, online: true, preferred_transport: 'local', transports: { local: true } },
  ]
  const directoryData = {
    hosts: [
      { id: 'local', name: '此计算机', status: 'online', workspaces: [], sessions: [] },
      { id: 'ssh-standalone', name: 'build-box', status: 'online', workspaces: [], sessions: [] },
    ],
  }
  const h = createSidebarHarness({ initialHost: 'ssh-standalone', nodes, directoryData })
  h.render(() => h.switcher({ wide: true, children: null }), 'switcher')
  await flush()
  const bar = h.render(() => h.switcher({ wide: true, children: null }), 'switcher')
  const switcherEl = findAll(bar, n => n.props?.className === 'kode-device-switcher')[0]
  assert.ok(switcherEl, 'switcher renders for an active standalone SSH host')
  assert.match(collectText(switcherEl), /build-box/)
  assert.match(collectText(switcherEl), /SSH 连接/)
  const menu = findAll(bar, n => n.type === 'Menu')[0]
  assert.equal(menu.props.selectedId, '__ssh__:ssh-standalone')
  const returnBtn = findAll(bar, n => n.props?.['data-kode-return-local'] === 'true')[0]
  assert.ok(returnBtn)
  returnBtn.props.onClick()
  await flush()
  assert.deepEqual(plain(h.selectCalls.at(-1)), { host: 'local', target: {} })
})

test('create on a selected node and open a sidebar node session with local transport intact', async () => {
  const h = createSidebarHarness({
    nodes: [
      { node_id: 'local', is_local: true, online: true },
      { node_id: 'ssh-box', display_name: 'Build box', online: true, preferred_transport: 'ssh' },
      { node_id: 'cloud', display_name: 'Cloud machine', online: true, preferred_transport: 'cloud' },
    ],
    directoryData: { hosts: [{ id: 'local', sessions: [], workspaces: [] }] },
    remoteSessions: [{ id: 'existing', title: 'Existing remote task', status: 'idle', cwd: '/remote/app' }],
  })
  const newSessionBtn = { type: 'NewSessionButton', props: {}, children: [] }
  const bar = () => h.render(() => h.switcher({ children: newSessionBtn }), 'switcher')
  const sidebar = () => h.render(() => h.sidebarShell.component({
    wide: true,
    useSessions: s => s({ ids: [], byId: {} }),
    useWorkspaces: s => s({ items: [], archivedSessionIds: [], pinnedSessionIds: [] }),
  }), 'inline-sidebar')
  const button = (tree, label) => findAll(tree, row => row.type === 'Button' && collectText(row) === label)[0]
  bar()
  await flush()
  button(bar(), '新建远端会话').props.onClick()
  const host = findAll(bar(), row => row.type === 'select')[0]
  host.props.onChange({ target: { value: 'cloud' } })
  bar()
  await flush()
  assert.match(collectText(bar()), /Remote app/)
  findAll(bar(), row => row.type === 'textarea')[0].props.onChange({ target: { value: 'Hello' } })
  const create = findAll(bar(), row => row.type === 'Modal')[0].props.footer.children[1]
  assert.equal(create.props.disabled, false)
  await create.props.onClick()
  assert.deepEqual(h.fetchCalls.find(call => call.method === 'POST' && call.url.endsWith('/cloud/sessions')), {
    url: '/api/kode/nodes/cloud/sessions', method: 'POST', body: { cwd: '/remote/app', backend_key: 'codex', prompt: 'Hello' },
  })
  assert.equal(h.transport.current, 'local')
  assert.equal(bar().props['data-device-scope'], 'local')
  assert.equal(findAll(bar(), row => row.type === 'NewSessionButton').length, 1)

  const device = findAll(sidebar(), row => row.type === 'details' && collectText(row) === 'Build box')[0]
  device.props.onToggle({ currentTarget: { open: true } })
  sidebar()
  await flush()
  const session = findAll(sidebar(), row => row.props.className === 'kode-remote-session-row')[0]
  assert.match(collectText(session), /Existing remote task/)
  session.props.onClick()
  assert.equal(findAll(sidebar(), row => row.props.className?.includes('kode-remote-session-row is-active')).length, 1)
  assert.equal(bar().props['data-device-scope'], 'local')
  assert.match(collectText(bar()), /Build box/)
  findAll(bar(), row => row.props['data-kode-return-local'] === 'true')[0].props.onClick()
  assert.equal(findAll(bar(), row => row.props['data-kode-return-local'] === 'true').length, 0)
  assert.deepEqual(h.selectCalls, [])
})
