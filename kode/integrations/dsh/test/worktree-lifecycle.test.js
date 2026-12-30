import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { WorktreeCreator, registerWorktreeApi, expandWorktreeRoot } from '../src/worktree-api.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const execute = promisify(execFile)
const clientSource = await readAgentClientSource()

function expandTree(node) {
  if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
  if (Array.isArray(node)) return node.map(expandTree)
  if (typeof node === 'object') {
    if (typeof node.type === 'function') {
      const rendered = expandTree(node.type({ ...(node.props ?? {}), children: node.children }))
      return { type: node.type, props: node.props ?? {}, children: [rendered] }
    }
    const nextProps = { ...(node.props ?? {}) }
    if (nextProps.footer) nextProps.footer = expandTree(nextProps.footer)
    if (nextProps.anchor) nextProps.anchor = expandTree(nextProps.anchor)
    return { ...node, props: nextProps, children: (node.children ?? []).map(expandTree) }
  }
  return node
}

function visibleText(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(visibleText).join(' ')
  if (typeof node === 'object') return visibleText(node.children)
  return ''
}

function collectNodes(node, predicate, out = []) {
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, predicate, out)
    return out
  }
  if (!node || typeof node !== 'object') return out
  if (predicate(node)) out.push(node)
  if (node.props?.footer) collectNodes(node.props.footer, predicate, out)
  if (node.props?.anchor) collectNodes(node.props.anchor, predicate, out)
  collectNodes(node.children, predicate, out)
  return out
}

function createHarness({ fetchImpl, host = 'local' } = {}) {
  const state = []
  const effects = []
  let cursor = 0
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const react = {
    Fragment: 'fragment',
    createElement: h,
    createContext: defaultValue => ({
      defaultValue,
      Provider: ({ children }) => children,
    }),
    useContext: ctx => ctx.defaultValue,
    useState(initial) {
      const idx = cursor++
      if (!(idx in state)) state[idx] = typeof initial === 'function' ? initial() : initial
      return [state[idx], next => { state[idx] = typeof next === 'function' ? next(state[idx]) : next }]
    },
    useRef(initial) {
      const idx = cursor++
      return (state[idx] ??= { current: initial })
    },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore(subscribe, getSnapshot) {
      const idx = cursor++
      if (!state[idx]) state[idx] = { unsub: subscribe(() => {}) }
      return getSnapshot()
    },
    useEffect(fn, deps) {
      const idx = cursor++
      const prev = state[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const entry = { deps }
        state[idx] = entry
        effects.push(() => { entry.cleanup = fn() })
      }
    },
  }
  const primitives = new Proxy({}, { get: (_, prop) => String(prop) })
  let loadedPlugin
  const windowObj = {
    __ModuleLoader__: { load: mod => { loadedPlugin = mod } },
    location: { href: 'http://127.0.0.1:8787/', origin: 'http://127.0.0.1:8787' },
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }
  const documentObj = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: () => ({ setAttribute() {}, remove() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  const scope = {
    window: windowObj,
    document: documentObj,
    globalThis: { requestAnimationFrame: fn => fn() },
    requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    crypto: { randomUUID: (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` })() },
    fetch: fetchImpl,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    CustomEvent: class CustomEvent { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    console,
  }
  vm.runInNewContext(clientSource, scope)
  const slotsMap = new Map()
  const slots = {
    inject: (_seat, fn) => {
      const res = fn()
      if (res && typeof res[Symbol.iterator] === 'function') for (const _ of res) { /* consume generator */ }
    },
    register: (options, component) => {
      const list = slotsMap.get(options.name) ?? []
      list.push({ options, component })
      slotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => slotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  const transport = {
    current: host,
    subscribe: () => () => {},
    getSnapshot: () => ({ current: host, switching: false, revision: 0 }),
    path: p => p,
    fetch: (url, init, targetHost) => fetchImpl(url, init, targetHost),
  }
  const plugin = loadedPlugin.factory(id => {
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: child => child }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`Unexpected require: ${id}`)
  })
  plugin.apply({
    slots,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    provide() {},
    effect() {},
    get: () => undefined,
    inject: (deps, fn) => {
      if (deps.includes('kodeTransport')) fn({ kodeTransport: transport, effect() {} })
      if (deps.includes('workspaces')) {
        fn({
          slots,
          workspaces: {
            list: { subscribe: () => () => {}, getSnapshot: () => ({ phase: 'ready', items: [] }) },
            create: async ({ path }) => ({ workspaceId: `ws-${path.split('/').pop()}`, path }),
            rename: async () => {},
          },
          uiWorkspace: { openSession: async () => {}, openWorkspace: async () => {} },
          layout: { selectPanel() {} },
          sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
          remote: {},
          effect() {},
        })
      }
    },
  })
  const flush = async () => {
    while (effects.length) {
      const batch = effects.splice(0)
      for (const run of batch) run()
      await new Promise(resolve => setImmediate(resolve))
    }
    await new Promise(resolve => setImmediate(resolve))
  }
  const render = (fn, expand = true) => {
    cursor = 0
    const tree = fn()
    return expand ? expandTree(tree) : tree
  }
  return { h, slots, state, render, flush }
}

test('Git Worktree settings render defaults, save custom root and restore default, and update switches & TTL', async () => {
  let serverSettings = {
    auto_resume_interrupted: false,
  }
  const posts = []
  const harness = createHarness({
    fetchImpl: async (url, init) => {
      if (String(url).startsWith('/api/kode/integrations')) {
        if (init?.method === 'POST') {
          const body = JSON.parse(init.body)
          posts.push(body)
          serverSettings = { ...serverSettings, ...body.settings }
          return { ok: true, status: 200, text: async () => JSON.stringify({ settings: serverSettings }), json: async () => ({ settings: serverSettings }) }
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ settings: serverSettings, cloud: {}, sessionNaming: { defaultPrompt: '默认规则', maxWords: 4 } }),
          json: async () => ({ settings: serverSettings, cloud: {}, sessionNaming: { defaultPrompt: '默认规则', maxWords: 4 } }),
        }
      }
      if (String(url).startsWith('/api/kode/project-hosts')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [] }] }),
          json: async () => ({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [] }] }),
        }
      }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
  })

  const SessionsSettings = harness.slots.entries('settings.section').find(e => e.options.id === 'kode-sessions').component
  const settings = () => SessionsSettings({ sessions: { list: { getSnapshot: () => ({ byId: {} }) } }, slots: harness.slots, close() {} })
  const draw = () => harness.render(() => collectNodes(settings(), node => node.type?.name === 'WorktreeSettings')[0])
  draw()
  await harness.flush()
  let tree = draw()
  const text = visibleText(tree)
  assert.match(text, /Git Worktree/)
  assert.match(text, /默认存放目录/)
  assert.match(text, /自动清理已同步 Worktree/)
  assert.match(text, /自动清理失效残留/)
  assert.match(text, /离线保留时长/)

  const rootInput = collectNodes(tree, n => n.type === 'input' && n.props?.['aria-label'] === '默认存放目录')[0]
  assert.ok(rootInput)
  assert.equal(rootInput.props.placeholder, '~/.local/share/kode/worktrees')
  assert.equal(rootInput.props.value, '')

  const switches = collectNodes(tree, n => n.type === 'input' && n.props?.role === 'switch')
  // Switches in general: [0] auto_resume_interrupted, [1..n] notification / worktree switches
  const worktreeCard = collectNodes(tree, n => String(n.props?.className ?? '').includes('kode-settings-card') && /自动清理已同步 Worktree/.test(visibleText(n)))[0]
  assert.ok(worktreeCard)
  const wtSwitches = collectNodes(worktreeCard, n => n.type === 'input' && n.props?.role === 'switch')
  assert.equal(wtSwitches.length, 2)
  assert.equal(wtSwitches[0].props.checked, true, 'worktree_auto_cleanup defaults to true')
  assert.equal(wtSwitches[1].props.checked, true, 'worktree_auto_prune defaults to true')

  const ttlSelect = collectNodes(worktreeCard, n => n.type?.name === 'SelectField' && n.props?.label === '离线保留时长')[0]
  assert.ok(ttlSelect)
  assert.equal(ttlSelect.props.value, '72', 'worktree_cleanup_ttl_hours defaults to 72')
  assert.deepEqual(JSON.parse(JSON.stringify(ttlSelect.props.options.map(o => [o.value, o.label]))), [
    ['24', '24 小时'],
    ['72', '3 天'],
    ['168', '7 天'],
    ['336', '14 天'],
  ])

  // Edit root directory and save
  rootInput.props.onChange({ target: { value: '/data/kode-wt' } })
  tree = draw()
  const form = collectNodes(tree, n => n.type === 'form' && String(n.props?.className ?? '').includes('kode-worktree-root-row'))[0]
  form.props.onSubmit({ preventDefault() {} })
  await harness.flush()
  assert.deepEqual(posts.at(-1), { action: 'configure', settings: { worktree_root_dir: '/data/kode-wt' } })

  // Custom tag & reset default button appear once configured
  tree = draw()
  assert.match(visibleText(tree), /自定义/)
  const resetBtn = collectNodes(tree, n => n.type === 'Button' && visibleText(n).trim() === '恢复默认')[0]
  assert.ok(resetBtn)
  resetBtn.props.onClick()
  await harness.flush()
  assert.deepEqual(posts.at(-1), { action: 'configure', settings: { worktree_root_dir: '' } })

  // Toggle switches and TTL
  tree = draw()
  const refreshedCard = collectNodes(tree, n => String(n.props?.className ?? '').includes('kode-settings-card') && /自动清理已同步 Worktree/.test(visibleText(n)))[0]
  const [cleanupSwitch, pruneSwitch] = collectNodes(refreshedCard, n => n.type === 'input' && n.props?.role === 'switch')
  cleanupSwitch.props.onChange({ target: { checked: false } })
  await harness.flush()
  assert.deepEqual(posts.at(-1), { action: 'configure', settings: { worktree_auto_cleanup: false } })

  pruneSwitch.props.onChange({ target: { checked: false } })
  await harness.flush()
  assert.deepEqual(posts.at(-1), { action: 'configure', settings: { worktree_auto_prune: false } })

  const refreshedTtl = collectNodes(refreshedCard, n => n.type?.name === 'SelectField' && n.props?.label === '离线保留时长')[0]
  refreshedTtl.props.onChange('168')
  await harness.flush()
  assert.deepEqual(posts.at(-1), { action: 'configure', settings: { worktree_cleanup_ttl_hours: 168 } })
})

test('worktree-api proxies ledger/create/action to kode-bridge and degrades gracefully on legacy 404 backend', async () => {
  const root = await mkdtemp(join(tmpdir(), 'kode-wt-lifecycle-'))
  const repo = join(root, 'repo')
  const configuredRoot = join(root, 'custom-wt-root')
  await mkdir(repo)
  const git = async args => (await execute('git', ['-C', repo, ...args])).stdout.trim()
  try {
    await git(['init', '-q', '-b', 'main'])
    await git(['config', 'core.hooksPath', join(root, 'no-hooks')])
    await writeFile(join(repo, 'index.js'), 'export const v = 1\n')
    await git(['add', '.'])
    await git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'init'])
    const headCommit = await git(['rev-parse', 'HEAD'])

    const routes = new Map()
    let owner = false
    let legacyMode = false
    let staleBridge = false
    const backendCalls = []
    let sessionIndexDoc = {}
    const workspaces = [{ id: 'ws-main', title: 'Repo', path: await realpath(repo) }]

    const backendClient = {
      async call(path, body) {
        backendCalls.push({ path, body })
        if (path === '/api/v1/messaging/workbench/documents/session-index') {
          if (body) sessionIndexDoc = structuredClone(body.value)
          return { revision: 1, value: structuredClone(sessionIndexDoc) }
        }
        if (path === '/api/v1/messaging/integrations?delegation=false') {
          return {
            worktree_root_dir: configuredRoot,
            worktree_auto_cleanup: true,
            worktree_cleanup_ttl_hours: 72,
            worktree_auto_prune: true,
          }
        }
        if (legacyMode && path.startsWith('/api/v1/messaging/worktrees')) {
          throw Object.assign(new Error(`missing ${path}`), { status: 404 })
        }
        if (path.startsWith('/api/v1/messaging/worktrees?')) {
          return { effective_root_dir: configuredRoot, settings: {}, repositories: [{ primary_path: repo, worktrees: [] }] }
        }
        if (path === '/api/v1/messaging/worktrees/create') {
          return {
            path: join(configuredRoot, 'bridge-created'),
            branch: body.branch || 'kode/bridge-wt',
            base_branch: 'main',
            base_commit: headCommit,
            worktree: { merge_policy: body.merge_policy },
            repository: { primary_path: body.repo_path },
          }
        }
        if (path === '/api/v1/messaging/worktrees/policy') return { updated: true, policy: body }
        if (path === '/api/v1/messaging/worktrees/sync-primary') {
          return { synced: false, reason: '主目录有未提交修改', conflicting_dirty_files: ['src/dirty.js'] }
        }
        if (path === '/api/v1/messaging/worktrees/cleanup') {
          // A bridge that predates `discard_ignored` answers 422 in plain text.
          if (staleBridge && body?.discard_ignored) throw Object.assign(new Error('Kode backend returned invalid JSON (HTTP 422, /api/v1/messaging/worktrees/cleanup)'), { status: 422 })
          return { cleaned: [body.worktree_path].filter(Boolean), pruned: Boolean(body.prune_only) }
        }
        throw new Error(`Unexpected backend path: ${path}`)
      },
    }

    const dispose = registerWorktreeApi({
      webServer: {
        register(route) {
          routes.set(route.path, route.handler)
          return () => routes.delete(route.path)
        },
      },
      connection: { admit: () => ({ peer: { principal: { kind: owner ? 'owner' : 'session' } } }) },
      get(key) {
        if (key === 'workspaceRegistry') {
          return {
            list: () => workspaces,
            create: async path => {
              const created = { id: `ws-${workspaces.length + 1}`, path }
              workspaces.push(created)
              return created
            },
          }
        }
        return undefined
      },
    }, { backendClient, fallbackWorktreeDirectory: join(root, 'fallback-only') })

    const invoke = async (pathname, { method = 'GET', query = '', json } = {}) => {
      const handler = routes.get(pathname)
      assert.ok(handler, `route ${pathname} registered`)
      const req = Readable.from(json !== undefined ? [JSON.stringify(json)] : [])
      req.method = method
      req.url = `${pathname}${query}`
      req.headers = json !== undefined ? { 'content-type': 'application/json' } : {}
      let status = 200
      let payload
      await handler(req, {
        writeHead(code) { status = code },
        end(raw) { payload = JSON.parse(raw) },
      })
      return { status, body: payload }
    }

    // 1. Non-owner rejected on new endpoints
    assert.equal((await invoke('/api/kode/worktrees/ledger')).status, 403)
    assert.equal((await invoke('/api/kode/worktrees/action', { method: 'POST', json: { action: 'prune' } })).status, 403)

    // 2. Owner ledger proxy forwards repo & sessionId -> session_id
    owner = true
    const ledgerRes = await invoke('/api/kode/worktrees/ledger', { query: '?repo=%2Fsrv%2Frepo&sessionId=sess-42' })
    assert.equal(ledgerRes.status, 200)
    assert.equal(backendCalls.at(-1).path, '/api/v1/messaging/worktrees?repo=%2Fsrv%2Frepo&session_id=sess-42')
    for (const flag of ['force=1', 'refresh=true']) {
      await invoke('/api/kode/worktrees/ledger', { query: `?repo=%2Fsrv%2Frepo&${flag}` })
      assert.equal(backendCalls.at(-1).path, '/api/v1/messaging/worktrees?repo=%2Fsrv%2Frepo&refresh=true')
    }

    // 3. Create delegates to /api/v1/messaging/worktrees/create when backend supports it
    const createdViaBridge = await invoke('/api/kode/worktrees', {
      method: 'POST',
      json: { workspaceId: 'ws-main', requestId: 'req-bridge-create-0001', branch: 'feat/bridge', mergePolicy: 'mr_only' },
    })
    assert.equal(createdViaBridge.status, 200, JSON.stringify(createdViaBridge.body))
    assert.equal(createdViaBridge.body.branch, 'feat/bridge')
    assert.equal(createdViaBridge.body.baseBranch, 'main')
    assert.equal(createdViaBridge.body.mergePolicy, 'mr_only')

    // 4. Action dispatches policy, sync-primary (retaining conflicting_dirty_files), cleanup, and prune
    const policyRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'policy', worktreePath: '/wt/a', mergePolicy: 'mr_only', mr: { iid: 9, url: 'https://forge.example/g/r/-/merge_requests/9', state: 'merged' } },
    })
    assert.equal(policyRes.status, 200)
    assert.deepEqual(backendCalls.at(-1), {
      path: '/api/v1/messaging/worktrees/policy',
      body: { worktree_path: '/wt/a', merge_policy: 'mr_only', mr: { iid: 9, url: 'https://forge.example/g/r/-/merge_requests/9', state: 'merged' } },
    })

    const syncRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'sync-primary', repoPath: repo },
    })
    assert.equal(syncRes.status, 200)
    assert.deepEqual(syncRes.body.conflicting_dirty_files, ['src/dirty.js'])

    const cleanupRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'cleanup', repoPath: repo, worktreePath: '/wt/a', confirmDiscard: true },
    })
    assert.equal(cleanupRes.status, 200)
    assert.deepEqual(backendCalls.at(-1), {
      path: '/api/v1/messaging/worktrees/cleanup',
      body: { repo_path: repo, worktree_path: '/wt/a', confirm_discard: true },
    })

    const pruneRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'prune', repoPath: repo },
    })
    assert.equal(pruneRes.status, 200)
    assert.deepEqual(backendCalls.at(-1), {
      path: '/api/v1/messaging/worktrees/cleanup',
      body: { repo_path: repo, prune_only: true },
    })

    // 4b. Batch force cleanup relays `discard_ignored`; a bridge too old for the field asks for an update
    const discardIgnoredRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'cleanup', discardIgnored: true },
    })
    assert.equal(discardIgnoredRes.status, 200)
    assert.deepEqual(backendCalls.at(-1), {
      path: '/api/v1/messaging/worktrees/cleanup',
      body: { discard_ignored: true },
    })
    staleBridge = true
    const staleRes = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'cleanup', repoPath: repo, discardIgnored: true },
    })
    assert.equal(staleRes.status, 503, JSON.stringify(staleRes.body))
    assert.equal(staleRes.body.code, 'KODE_SERVICE_UPDATE_REQUIRED')
    staleBridge = false

    // 5. Legacy 404 fallback: create uses local WorktreeCreator with configured worktree_root_dir, baseBranch & mergePolicy
    legacyMode = true
    const fallbackCreate = await invoke('/api/kode/worktrees', {
      method: 'POST',
      json: { workspaceId: 'ws-main', requestId: 'req-fallback-create-0002', branch: 'feat/local-fallback', mergePolicy: 'mr_only' },
    })
    assert.equal(fallbackCreate.status, 200)
    assert.ok(fallbackCreate.body.path.startsWith(await realpath(configuredRoot)))
    assert.equal(fallbackCreate.body.branch, 'feat/local-fallback')
    assert.equal(fallbackCreate.body.baseBranch, 'main')
    assert.equal(fallbackCreate.body.baseCommit, headCommit)
    assert.equal(fallbackCreate.body.mergePolicy, 'mr_only')

    // 6. Legacy 404 fallback on ledger & prune/policy actions
    const fallbackLedger = await invoke('/api/kode/worktrees/ledger')
    assert.equal(fallbackLedger.status, 200)
    assert.equal(fallbackLedger.body.fallback, true)
    assert.equal(fallbackLedger.body.repositories.length, 1)
    assert.ok(fallbackLedger.body.repositories[0].worktrees.some(wt => wt.branch === 'feat/local-fallback'))

    const fallbackPrune = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'prune', repoPath: await realpath(repo) },
    })
    assert.equal(fallbackPrune.status, 200)
    assert.equal(fallbackPrune.body.pruned, true)

    const fallbackPolicy = await invoke('/api/kode/worktrees/action', {
      method: 'POST',
      json: { action: 'policy', worktreePath: fallbackCreate.body.path, mergePolicy: 'sync_primary' },
    })
    assert.equal(fallbackPolicy.status, 503)
    assert.equal(fallbackPolicy.body.code, 'KODE_SERVICE_UPDATE_REQUIRED')

    assert.ok(expandWorktreeRoot('~/custom-wt').endsWith('/custom-wt'))
    await dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('sidebar worktree tree, WorktreeForm mergePolicy, session panel Squash status, dirty conflict notice, and MR auto-sync', async () => {
  const actionRequests = []
  const worktreeCreatePayloads = []
  let syncResponse = {
    synced: false,
    reason: '主目录存在未提交冲突文件',
    conflicting_dirty_files: ['kode/apps/gui/src/App.svelte', 'README.md'],
  }
  const ledgerPayload = {
    effective_root_dir: '/Users/dev/.local/share/kode/worktrees',
    settings: {
      worktree_root_dir: '',
      worktree_auto_cleanup: true,
      worktree_cleanup_ttl_hours: 72,
      worktree_auto_prune: true,
    },
    repositories: [{
      common_dir: '/repo/.git',
      primary_path: '/repo',
      default_branch: 'main',
      expected_branch: 'main',
      primary: {
        path: '/repo',
        branch: 'hotfix/temp',
        head: '11111111',
        dirty: true,
        dirty_files: ['README.md'],
        ahead_upstream: 0,
        behind_upstream: 1,
        branch_drifted: true,
        unsynced_merged_count: 1,
      },
      counts: { total: 4, active: 2, prunable: 1, ephemeral_tmp: 1, merged_unsynced: 1, cleanable: 1 },
      worktrees: [
        {
          path: '/repo',
          primary_path: '/repo',
          is_primary: true,
          branch: 'hotfix/temp',
        },
        {
          path: '/Users/dev/.local/share/kode/worktrees/repo-squash',
          primary_path: '/repo',
          is_primary: false,
          is_kode_managed: true,
          is_ephemeral_tmp: false,
          branch: 'feat/squash-ui',
          base_branch: 'main',
          merge_policy: 'sync_primary',
          lifecycle: 'merged',
          merge_evidence: { source: 'github_pr_squash' },
          primary_synced: false,
          ahead_of_base: 2,
          owner_session_id: 'sess-squash',
          session_online: true,
          cleanable: false,
        },
        {
          path: '/tmp/ephemeral-wt',
          primary_path: '/repo',
          is_primary: false,
          is_kode_managed: false,
          is_ephemeral_tmp: true,
          branch: 'feat/tmp-agent',
          base_branch: 'main',
          merge_policy: 'mr_only',
          lifecycle: 'active',
          merge_evidence: null,
          primary_synced: false,
          ahead_of_base: 3,
          owner_session_id: 'sess-tmp',
          session_online: false,
          cleanable: false,
        },
        {
          path: '/Users/dev/.local/share/kode/worktrees/repo-synced',
          primary_path: '/repo',
          is_primary: false,
          is_kode_managed: true,
          branch: 'feat/done',
          base_branch: 'main',
          merge_policy: 'sync_primary',
          lifecycle: 'synced',
          merge_evidence: 'ancestor',
          primary_synced: true,
          ahead_of_base: 0,
          owner_session_id: null,
          session_online: false,
          cleanable: true,
        },
        {
          path: '/Users/dev/.local/share/kode/worktrees/repo-prunable',
          primary_path: '/repo',
          is_primary: false,
          is_kode_managed: true,
          branch: 'feat/missing',
          base_branch: 'main',
          merge_policy: 'sync_primary',
          lifecycle: 'prunable',
          prunable: true,
          cleanable: true,
        },
      ],
    }],
  }

  const harness = createHarness({
    fetchImpl: async (url, init) => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      }
      if (target.startsWith('/api/kode/worktrees/action')) {
        const body = JSON.parse(init.body)
        actionRequests.push(body)
        if (body.action === 'sync-primary') {
          return { ok: true, status: 200, text: async () => JSON.stringify(syncResponse), json: async () => syncResponse }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }), json: async () => ({ ok: true }) }
      }
      if (target.startsWith('/api/kode/worktrees')) {
        if (init?.method === 'POST') {
          const body = JSON.parse(init.body)
          worktreeCreatePayloads.push(body)
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ path: '/Users/dev/.local/share/kode/worktrees/new-wt', branch: body.branch || 'kode/new-wt' }),
            json: async () => ({ path: '/Users/dev/.local/share/kode/worktrees/new-wt', branch: body.branch || 'kode/new-wt' }),
          }
        }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ repository: '/repo', branch: 'main', commit: 'abcdef123456', branches: [{ ref: 'refs/heads/main', name: 'main', commit: 'abcdef123456' }] }),
          json: async () => ({ repository: '/repo', branch: 'main', commit: 'abcdef123456', branches: [{ ref: 'refs/heads/main', name: 'main', commit: 'abcdef123456' }] }),
        }
      }
      if (target.startsWith('/api/kode/project-hosts')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], sessions: [] }] }),
          json: async () => ({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], sessions: [] }] }),
        }
      }
      if (target.startsWith('/api/kode/session-environment')) {
        const sid = new URL(target, 'http://localhost').searchParams.get('sessionId')
        const git = sid === 'sess-primary'
          ? { root: '/repo', kind: 'primary', branch: 'hotfix/temp', commit: '11111111' }
          : { root: '/Users/dev/.local/share/kode/worktrees/repo-squash', kind: 'worktree', branch: 'feat/squash-ui', commit: '22222222' }
        return { ok: true, status: 200, text: async () => JSON.stringify({ git }), json: async () => ({ git }) }
      }
      if (target.startsWith('/api/kode/review-status')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ 'https://github.com/org/repo/pull/88': 'merged' }),
          json: async () => ({ 'https://github.com/org/repo/pull/88': 'merged' }),
        }
      }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
  })

  // A. Test Sidebar Primary Drift Warning, Worktree Tree badges, session jump, sync conflict & cleanup
  let openedSession = null
  harness.slots.register({ name: 'sidebar.workspaces', id: 'native-ws' }, () => null)
  // Register native browser with store flag so sidebar wrapper attaches
  const sidebarList = harness.slots.entries('sidebar.workspaces')
  sidebarList[0].store = true
  // Re-run via WorkspacePicker & FederatedWorkspaceBrowser
  const NativeBrowser = () => 'native-browser'
  const sidebarEntry = { options: { name: 'sidebar.workspaces', id: 'ws' }, store: true, component: NativeBrowser }
  slotsWithWrapper: {
    // Directly test WorkspacePicker's WorktreeForm mergePolicy first
    const Picker = harness.slots.entries('conversation.hero.workspace')[0].component
    const workspacesSvc = {
      list: { subscribe: () => () => {}, getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: [] }] }) },
      create: async ({ path }) => ({ workspaceId: 'ws-created', path }),
      rename: async () => {},
    }
    let pickerTree = harness.render(() => Picker({
      open: false,
      anchorRef: { current: null },
      selectedId: 'ws-repo',
      onPick() {},
      onClose() {},
      workspaces: workspacesSvc,
      slots: harness.slots,
      uiWorkspace: {},
      sessionId: 'sess-squash',
    }))
    await harness.flush()
    const newWtTrigger = collectNodes(pickerTree, n => n.type === 'button' && n.props?.['aria-label'] === '在新 worktree 中创建会话')[0]
    newWtTrigger.props.onClick()
    pickerTree = harness.render(() => Picker({
      open: false,
      anchorRef: { current: null },
      selectedId: 'ws-repo',
      onPick() {},
      onClose() {},
      workspaces: workspacesSvc,
      slots: harness.slots,
      uiWorkspace: {},
      sessionId: 'sess-squash',
    }))
    await harness.flush()
    pickerTree = harness.render(() => Picker({
      open: false,
      anchorRef: { current: null },
      selectedId: 'ws-repo',
      onPick() {},
      onClose() {},
      workspaces: workspacesSvc,
      slots: harness.slots,
      uiWorkspace: {},
      sessionId: 'sess-squash',
    }))
    const policySelect = collectNodes(pickerTree, n => n.type === 'select' && n.props?.['aria-label'] === '合回策略')[0]
    assert.ok(policySelect)
    assert.equal(policySelect.props.value, 'sync_primary')
    policySelect.props.onChange({ target: { value: 'mr_only' } })
    pickerTree = harness.render(() => Picker({
      open: false,
      anchorRef: { current: null },
      selectedId: 'ws-repo',
      onPick() {},
      onClose() {},
      workspaces: workspacesSvc,
      slots: harness.slots,
      uiWorkspace: {},
      sessionId: 'sess-squash',
    }))
    const createBtn = collectNodes(pickerTree, n => n.type === 'Button' && visibleText(n).trim() === '创建并进入')[0]
    await createBtn.props.onClick()
    await harness.flush()
    assert.equal(worktreeCreatePayloads.at(-1).mergePolicy, 'mr_only')
    break slotsWithWrapper
  }

  // Test Sidebar Worktree Tree via FederatedWorkspaceBrowser
  const browserHarness = createHarness({
    fetchImpl: async (url, init) => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      }
      if (target.startsWith('/api/kode/worktrees/action')) {
        const body = JSON.parse(init.body)
        actionRequests.push(body)
        if (body.action === 'sync-primary') {
          return { ok: true, status: 200, text: async () => JSON.stringify(syncResponse), json: async () => syncResponse }
        }
        return { ok: true, status: 200, text: async () => JSON.stringify({ ok: true }), json: async () => ({ ok: true }) }
      }
      if (target.startsWith('/api/kode/project-hosts')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], sessions: [] }] }),
          json: async () => ({ current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], sessions: [] }] }),
        }
      }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
  })
  // Trigger sidebar.workspaces subscriber with a store-backed native browser
  let sidebarListener
  const customSlotsMap = new Map([['sidebar.workspaces', [sidebarEntry]]])
  // Use VM direct evaluation of WorkspaceWorktreeDock via FederatedWorkspaceBrowser by registering before apply:
  // In browserHarness, we can inspect SessionProjectLocation & SessionReviewLinks AND WorkspaceWorktreeDock!
  void sidebarListener; void customSlotsMap

  // Verify sidebar plugin registration (sidebar.panellist + trailing nest) & KodeWorktreesPage (main)
  {
    const pageHooks = new Map()
    let activeBag = null, activeIdx = 0
    const sbEffects = []
    const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
    const expandPage = (node, path = 'root') => {
      if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
      if (Array.isArray(node)) return node.map((c, idx) => expandPage(c, `${path}[${idx}]`))
      if (typeof node === 'object') {
        if (typeof node.type === 'function') {
          const key = `${path}:${node.type.name || 'fn'}`
          let bag = pageHooks.get(key)
          if (!bag) { bag = []; pageHooks.set(key, bag) }
          const prevB = activeBag, prevI = activeIdx
          activeBag = bag; activeIdx = 0
          try {
            const rendered = expandPage(node.type({ ...(node.props ?? {}), children: node.children }), key)
            return { type: node.type, props: node.props ?? {}, children: [rendered] }
          } finally {
            activeBag = prevB; activeIdx = prevI
          }
        }
        return { ...node, props: node.props ?? {}, children: (node.children ?? []).map((c, idx) => expandPage(c, `${path}.${idx}`)) }
      }
      return node
    }
    let mod
    const react = {
      Fragment: 'fragment',
      createElement: h,
      createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
      useContext: c => c.defaultValue,
      useState(init) { const bag = activeBag, i = activeIdx++; if (!(i in bag)) bag[i] = typeof init === 'function' ? init() : init; return [bag[i], v => { bag[i] = typeof v === 'function' ? v(bag[i]) : v }] },
      useRef(init) {
        const bag = activeBag, i = activeIdx++
        if (!bag[i]) {
          const mockBox = { className: '', remove() {} }
          const mockRow = { addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {} }
          const mockEntry = { ownerDocument: { createElement: () => mockBox }, after() {} }
          bag[i] = {
            current: init ?? {
              closest: sel => sel.includes('panelEntry') ? mockEntry : sel === 'button' ? mockRow : null,
            },
          }
        }
        return bag[i]
      },
      useMemo: fn => fn(),
      useCallback: fn => fn,
      useSyncExternalStore: (_sub, get) => get(),
      useEffect(fn, deps) {
        const bag = activeBag, i = activeIdx++
        const prev = bag[i]
        if (!prev || !deps || !prev.deps || deps.some((v, idx) => !Object.is(v, prev.deps[idx]))) {
          prev?.cleanup?.()
          const e = { deps }
          bag[i] = e
          sbEffects.push(() => { e.cleanup = fn() })
        }
      },
    }
    const ledgerWithZeroWtRepo = {
      ...ledgerPayload,
      repositories: [
        ...ledgerPayload.repositories,
        {
          common_dir: '/palm_link/.git',
          primary_path: '/palm_link',
          default_branch: 'master',
          expected_branch: 'master',
          primary: {
            path: '/palm_link',
            branch: 'fix/sdk/net-backoff',
            head: '99999999',
            dirty: false,
            dirty_files: [],
            branch_drifted: true,
            unsynced_merged_count: 0,
          },
          counts: { total: 0, active: 0, prunable: 0, ephemeral_tmp: 0, merged_unsynced: 0, cleanable: 0 },
          worktrees: [{ path: '/palm_link', primary_path: '/palm_link', is_primary: true, branch: 'fix/sdk/net-backoff' }],
        },
      ],
    }
    const hostsForPage = {
      current: 'local',
      hosts: [{
        id: 'local',
        name: '此计算机',
        workspaces: [
          { id: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] },
          { id: 'ws-link', title: 'palm_link', path: '/palm_link', sessionIds: [] },
        ],
        sessions: [],
      }],
    }
    const fetchSidebar = async (url, init) => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) return { ok: true, status: 200, text: async () => JSON.stringify(ledgerWithZeroWtRepo), json: async () => ledgerWithZeroWtRepo }
      if (target.startsWith('/api/kode/worktrees/action')) {
        const body = JSON.parse(init.body)
        actionRequests.push(body)
        if (body.action === 'sync-primary') return { ok: true, status: 200, text: async () => JSON.stringify(syncResponse), json: async () => syncResponse }
        // A repository or batch pass that does not discard ignored files leaves the synced worktree behind.
        const response = body.action === 'cleanup' && !body.worktree_path && !body.discard_ignored
          ? { removed: [{ path: '/ok' }], pruned: [], skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/repo-synced', reason: 'ignored_files' }] }
          : { ok: true, removed: [{ path: '/ok' }], pruned: [] }
        return { ok: true, status: 200, text: async () => JSON.stringify(response), json: async () => response }
      }
      if (target.startsWith('/api/kode/bots')) return { ok: true, status: 200, text: async () => '{"bots":[]}', json: async () => ({ bots: [] }) }
      return { ok: true, status: 200, text: async () => JSON.stringify(hostsForPage), json: async () => hostsForPage }
    }
    vm.runInNewContext(clientSource, {
      window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
      document: { hidden: false, visibilityState: 'visible', documentElement: { classList: { toggle() {}, remove() {} } }, head: { append() {} }, body: { append() {} }, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), addEventListener() {}, removeEventListener() {} },
      globalThis: { requestAnimationFrame: fn => fn() }, requestAnimationFrame: fn => fn(),
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: fetchSidebar, URL, URLSearchParams, AbortController, AbortSignal, CustomEvent: class { constructor(t) { this.type = t } }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console,
    })
    const registeredSlots = new Map([['sidebar.workspaces', [{ options: { name: 'sidebar.workspaces', id: 'native' }, store: true, component: () => 'native-tree' }]]])
    let selectedMainPanel = null
    const slotsApi = {
      inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
      register: (options, component) => {
        const list = registeredSlots.get(options.name) ?? []
        list.push({ options, component })
        registeredSlots.set(options.name, list)
        return () => {}
      },
      entries: name => registeredSlots.get(name) ?? [],
      subscribe: () => () => {},
    }
    const sessionsSvc = { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: { 'sess-squash': { sessionId: 'sess-squash' } } }) } }
    const uiWorkspaceSvc = { openSession: async id => { openedSession = id } }
    const p = mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) }))
    p.apply({
      slots: slotsApi,
      sessions: sessionsSvc,
      provide() {},
      effect() {},
      get: key => key === 'uiWorkspace' ? uiWorkspaceSvc : undefined,
      inject: (deps, fn) => {
        if (deps.includes('layout')) {
          fn({
            slots: slotsApi,
            sessions: sessionsSvc,
            layout: { selectPanel: key => { selectedMainPanel = key } },
            get: key => key === 'uiWorkspace' ? uiWorkspaceSvc : undefined,
            effect() {},
          })
        }
      },
    })
    const flushPage = async () => {
      while (sbEffects.length) { for (const fn of sbEffects.splice(0)) fn(); await new Promise(r => setImmediate(r)) }
      await new Promise(r => setImmediate(r))
    }

    // 1. Workspaces sidebar no longer embeds the cramped bottom dock
    const wsTree = expandPage(h(registeredSlots.get('sidebar.workspaces')[0].component, {
      wide: true,
      useSessions: sel => sel({ byId: { 'sess-squash': { sessionId: 'sess-squash' } }, ids: ['sess-squash'] }),
      useWorkspaces: sel => sel({ phase: 'ready', items: [{ workspaceId: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], archivedSessionIds: [], pinnedSessionIds: [] }),
      open() {}, renderSlot: () => null,
      startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
    }), 'ws')
    assert.equal(collectNodes(wsTree, n => n.props?.className === 'kode-worktree-dock').length, 0)

    // 2. Worktree moves from sidebar.panellist into FederatedWorkspaceBrowser peer section while main page stays registered
    assert.equal(registeredSlots.get('sidebar.panellist').some(e => e.options.id === 'kode-worktrees'), false, 'Worktree removed from sidebar.panellist')
    assert.equal(registeredSlots.get('sidebar.panellist.trailing').some(e => e.options.id === 'kode-worktrees'), false, 'Worktree removed from sidebar.panellist.trailing')
    expandPage(wsTree, 'ws')
    await flushPage()
    let nestTree = expandPage(h(registeredSlots.get('sidebar.workspaces')[0].component, {
      wide: true,
      useSessions: sel => sel({ byId: { 'sess-squash': { sessionId: 'sess-squash' } }, ids: ['sess-squash'] }),
      useWorkspaces: sel => sel({ phase: 'ready', items: [{ workspaceId: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], archivedSessionIds: [], pinnedSessionIds: [] }),
      open() {}, renderSlot: () => null,
      startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
    }), 'ws')
    const wtSection = collectNodes(nestTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
    assert.ok(wtSection, 'WorktreesSidebarSection rendered inside FederatedWorkspaceBrowser')
    const wtHeader = collectNodes(wtSection, n => n.props?.className === 'kode-worktrees-section-header')[0]
    const wtCollapseBtn = collectNodes(wtHeader, n => n.props?.className?.includes?.('kode-worktrees-collapse-btn'))[0]
    assert.equal(wtHeader.children[0].props.className, 'kode-worktrees-section-label')
    assert.equal(wtHeader.children[1], wtCollapseBtn, 'Worktree collapse chevron sits right beside section label')
    const nestText = visibleText(wtSection)
    assert.match(nestText, /palm-tools/)
    assert.doesNotMatch(nestText, /palm_link/, 'zero-worktree repo does not pretend to be a worktree folder in sidebar nest')
    assert.equal(collectNodes(wtSection, n => n.props?.className === 'kode-wt-nest-footer').length, 0, 'sidebar nest removes bottom summary footer')
    assert.doesNotMatch(nestText, /1 个主目录偏离|处理 ›/)
    // Expand palm-tools (4 worktrees > 3 starts collapsed in sidebar nest)
    const nestRepoToggle = collectNodes(wtSection, n => n.props?.className === 'kode-wt-tree-parent')[0]
    assert.ok(nestRepoToggle)
    nestRepoToggle.props.onClick({ stopPropagation() {} })
    nestTree = expandPage(h(registeredSlots.get('sidebar.workspaces')[0].component, {
      wide: true,
      useSessions: sel => sel({ byId: { 'sess-squash': { sessionId: 'sess-squash' } }, ids: ['sess-squash'] }),
      useWorkspaces: sel => sel({ phase: 'ready', items: [{ workspaceId: 'ws-repo', title: 'palm-tools', path: '/repo', sessionIds: ['sess-squash'] }], archivedSessionIds: [], pinnedSessionIds: [] }),
      open() {}, renderSlot: () => null,
      startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
    }), 'ws')
    const wtSectionExpanded = collectNodes(nestTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
    const nestSessionRow = collectNodes(wtSectionExpanded, n => n.props?.className === 'kode-wt-tree-child' && n.props?.['aria-label'] === '打开会话 feat/squash-ui')[0]
    assert.ok(nestSessionRow)
    nestSessionRow.props.onClick({ stopPropagation() {} })
    await flushPage()
    assert.equal(openedSession, 'sess-squash')
    assert.equal(selectedMainPanel, null)

    // Clicking 全部 Worktree opens KodeWorktreesPage
    const openManageBtn = collectNodes(wtSectionExpanded, n => n.type === 'button' && n.props?.['aria-label'] === '全部 Worktree')[0]
    assert.ok(openManageBtn)
    openManageBtn.props.onClick({ stopPropagation() {} })
    assert.equal(selectedMainPanel, 'kode-worktrees')

    // 3. Full KodeWorktreesPage structured 3-column layout & actions
    const mainEntry = registeredSlots.get('main').find(e => e.options.key === 'kode-worktrees')
    assert.ok(mainEntry, 'registers kode-worktrees main page')
    openedSession = null
    let pageTree = expandPage(h(mainEntry.component, {}), 'page')
    await flushPage()
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    const pageText = visibleText(pageTree)
    assert.match(pageText, /分支与工作树目录/)
    assert.match(pageText, /当前状态说明/)
    assert.match(pageText, /主目录偏离 main（当前 hotfix\/temp）/)
    assert.match(pageText, /待同步 1/)
    assert.match(pageText, /运行中/)
    assert.match(pageText, /已合入 · 待同步/)
    assert.match(pageText, /Squash 合入/)
    assert.match(pageText, /未合入 \+3/)
    assert.match(pageText, /只提 MR/)
    assert.match(pageText, /\/tmp 临时目录/)
    assert.match(pageText, /已同步/)
    assert.match(pageText, /失效残留/)
    // Explains palm_link zero-worktree primary drift clearly
    assert.match(pageText, /palm_link/)
    assert.match(pageText, /该项目当前没有独立的分支 Worktree/)
    assert.match(pageText, /fix\/sdk\/net-backoff/)
    assert.match(pageText, /主目录偏离 master/)

    // Click 打开会话 on KodeWorktreesPage
    const squashRowBtn = collectNodes(pageTree, n => n.type === 'Button' && n.props?.['aria-label'] === '打开会话 feat/squash-ui')[0]
    assert.ok(squashRowBtn)
    await squashRowBtn.props.onClick()
    assert.equal(openedSession, 'sess-squash')

    // Click 同步主目录 -> surfaces conflicting_dirty_files
    const syncBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '同步主目录')[0]
    assert.ok(syncBtn)
    await syncBtn.props.onClick()
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.match(visibleText(pageTree), /kode\/apps\/gui\/src\/App\.svelte/)
    assert.match(visibleText(pageTree), /README\.md/)

    // Click 清理已同步/失效项 on repo header
    const cleanupBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '清理已同步/失效项')[0]
    assert.ok(cleanupBtn)
    await cleanupBtn.props.onClick()
    assert.deepEqual(actionRequests.at(-1), { action: 'cleanup', repo_path: '/repo' })

    // ...its pass says what stayed behind and why, and asks before discarding ignored files
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.match(visibleText(pageTree), /已清理 1 个已同步或失效的工作树；跳过 1 个：含未追踪或被忽略的文件 1 个/)
    const repoForceBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '强制清理 (1)')[0]
    assert.ok(repoForceBtn, 'offers a confirmed force cleanup for the repository')
    await repoForceBtn.props.onClick()
    await flushPage()
    assert.deepEqual(actionRequests.at(-1), { action: 'cleanup', repo_path: '/repo', discard_ignored: true })
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.doesNotMatch(visibleText(pageTree), /确认强制清理？/, 'the prompt goes once confirmed')

    // Click single-row 移除 on cleanable worktree
    const removeDoneBtn = collectNodes(pageTree, n => n.type === 'Button' && n.props?.['aria-label'] === '移除 feat/done')[0]
    assert.ok(removeDoneBtn)
    await removeDoneBtn.props.onClick()
    assert.deepEqual(actionRequests.at(-1), { action: 'cleanup', worktree_path: '/Users/dev/.local/share/kode/worktrees/repo-synced' })

    // Click single-row 删除 on unmerged idle worktree -> inline confirm -> 确认强制删除
    const discardTrigger = collectNodes(pageTree, n => n.type === 'Button' && n.props?.['aria-label'] === '删除 feat/tmp-agent')[0]
    assert.ok(discardTrigger)
    discardTrigger.props.onClick()
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    const confirmDiscardBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '确认强制删除')[0]
    assert.ok(confirmDiscardBtn)
    await confirmDiscardBtn.props.onClick()
    assert.deepEqual(actionRequests.at(-1), {
      action: 'cleanup',
      worktree_path: '/tmp/ephemeral-wt',
      confirm_discard: true,
    })

    // Click 一键清理 -> the pass says what stayed behind -> cancel keeps the worktrees -> confirm discards ignored files everywhere
    const batchBtn = collectNodes(pageTree, n => n.type === 'Button' && /^一键清理 \(\d+\)$/.test(visibleText(n).trim()))[0]
    assert.ok(batchBtn)
    await batchBtn.props.onClick()
    await flushPage()
    assert.deepEqual(actionRequests.at(-1), { action: 'cleanup' })
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.match(visibleText(pageTree), /已清理 1 个已同步或失效的工作树；跳过 1 个：含未追踪或被忽略的文件 1 个/)
    const cancelBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '取消')[0]
    assert.ok(cancelBtn)
    cancelBtn.props.onClick()
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.doesNotMatch(visibleText(pageTree), /确认强制清理？/, 'cancel dismisses the prompt')
    await batchBtn.props.onClick()
    await flushPage()
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    const batchForceBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '强制清理 (1)')[0]
    assert.ok(batchForceBtn, 'offers a confirmed force cleanup across repositories')
    await batchForceBtn.props.onClick()
    await flushPage()
    assert.deepEqual(actionRequests.at(-1), { action: 'cleanup', discard_ignored: true })
    pageTree = expandPage(h(mainEntry.component, {}), 'page')
    assert.match(visibleText(pageTree), /已强制清理 1 个已同步的工作树/)
    assert.doesNotMatch(visibleText(pageTree), /确认强制清理？/)
  }

  // B. Test Session Right Panel (SessionProjectLocation + SessionReviewLinks MR auto-sync)
  let NativeProjectRow = () => 'native-project'
  // Register native project row in conversation.session.panel.environment.row before reading wrapped component
  // Note: wrapSlot wraps existing or newly registered entries when slots.subscribe fires; create a dedicated panel harness with project slot pre-populated!
  const panelSlotsMap = new Map([
    ['conversation.session.panel.environment.row', [{ options: { name: 'conversation.session.panel.environment.row', id: 'project' }, component: NativeProjectRow }]],
  ])
  const panelState = []
  const panelEffects = []
  const panelHooks = new Map()
  let activeHookBag = null
  let activeHookIdx = 0
  let panelMod
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const expandPanel = (node, path = 'root') => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((item, idx) => expandPanel(item, `${path}.${idx}`))
    if (typeof node === 'object') {
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        let bag = panelHooks.get(key)
        if (!bag) { bag = []; panelHooks.set(key, bag) }
        const prevBag = activeHookBag, prevIdx = activeHookIdx
        activeHookBag = bag; activeHookIdx = 0
        try {
          const rendered = expandPanel(node.type({ ...(node.props ?? {}), children: node.children }), key)
          return { type: node.type, props: node.props ?? {}, children: [rendered] }
        } finally {
          activeHookBag = prevBag; activeHookIdx = prevIdx
        }
      }
      const nextProps = { ...(node.props ?? {}) }
      if (nextProps.footer) nextProps.footer = expandPanel(nextProps.footer, `${path}.footer`)
      if (nextProps.anchor) nextProps.anchor = expandPanel(nextProps.anchor, `${path}.anchor`)
      return { ...node, props: nextProps, children: (node.children ?? []).map((c, idx) => expandPanel(c, `${path}.${idx}`)) }
    }
    return node
  }
  const panelReact = {
    Fragment: 'fragment',
    createElement: h,
    createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
    useContext: c => c.defaultValue,
    useState(init) { const bag = activeHookBag, i = activeHookIdx++; if (!(i in bag)) bag[i] = typeof init === 'function' ? init() : init; return [bag[i], v => { bag[i] = typeof v === 'function' ? v(bag[i]) : v }] },
    useRef(init) { const bag = activeHookBag, i = activeHookIdx++; return (bag[i] ??= { current: init }) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, get) => get(),
    useEffect(fn, deps) {
      const bag = activeHookBag, i = activeHookIdx++
      const prev = bag[i]
      if (!prev || !deps || !prev.deps || deps.some((v, idx) => !Object.is(v, prev.deps[idx]))) {
        prev?.cleanup?.()
        const e = { deps }
        bag[i] = e
        panelEffects.push(() => { e.cleanup = fn() })
      }
    },
  }
  const panelFetch = async (url, init) => {
    const target = String(url)
    if (target.startsWith('/api/kode/worktrees/ledger')) return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
    if (target.startsWith('/api/kode/worktrees/action')) {
      const body = JSON.parse(init.body)
      actionRequests.push(body)
      return body.action === 'sync-primary'
        ? { ok: true, status: 200, text: async () => JSON.stringify(syncResponse), json: async () => syncResponse }
        : { ok: true, status: 200, text: async () => '{"ok":true}', json: async () => ({ ok: true }) }
    }
    if (target.startsWith('/api/kode/session-environment')) {
      const sid = new URL(target, 'http://localhost').searchParams.get('sessionId')
      const git = sid === 'sess-primary'
        ? { root: '/repo', kind: 'primary', branch: 'hotfix/temp', commit: '11111111' }
        : { root: '/Users/dev/.local/share/kode/worktrees/repo-squash', kind: 'worktree', branch: 'feat/squash-ui', commit: '22222222' }
      return { ok: true, status: 200, text: async () => JSON.stringify({ git }), json: async () => ({ git }) }
    }
    if (target.startsWith('/api/kode/review-status')) {
      return { ok: true, status: 200, text: async () => JSON.stringify({ 'https://github.com/org/repo/pull/88': 'merged' }), json: async () => ({ 'https://github.com/org/repo/pull/88': 'merged' }) }
    }
    return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
  }
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { panelMod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { hidden: false, visibilityState: 'visible', documentElement: { classList: { toggle() {}, remove() {} } }, head: { append() {} }, body: { append() {} }, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), addEventListener() {}, removeEventListener() {} },
    globalThis: { requestAnimationFrame: fn => fn() }, requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: panelFetch, URL, URLSearchParams, AbortController, AbortSignal, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, console,
  })
  const panelSlots = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = panelSlotsMap.get(options.name) ?? []
      list.push({ options, component })
      panelSlotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => panelSlotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  panelMod.factory(id => id === 'react' ? panelReact : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: panelSlots,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    provide() {}, effect() {}, get: () => undefined, inject() {},
  })

  const ProjectWrapper = panelSlots.entries('conversation.session.panel.environment.row').find(e => e.options.id === 'project').component
  const ReviewLinks = panelSlots.entries('conversation.session.panel.section').find(e => e.options.id === 'kode-review-links').component

  const flushPanel = async () => {
    while (panelEffects.length) {
      for (const fn of panelEffects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }

  const projections = {
    workingDirectory: '/Users/dev/.local/share/kode/worktrees/repo-squash',
    kodeSessionPanel: {
      reviews: [{ url: 'https://github.com/org/repo/pull/88', repo: 'palm/repo', kind: 'MR', number: '88', status: 'open' }],
    },
  }
  const renderPanel = () => expandPanel(h('div', null,
    ProjectWrapper({
      sessionId: 'sess-squash',
      useProjection: (key, sel = v => v) => sel(projections[key]),
      useSessions: sel => sel({ byId: { 'sess-squash': { cwd: '/Users/dev/.local/share/kode/worktrees/repo-squash', running: false } } }),
    }),
    ReviewLinks({
      sessionId: 'sess-squash',
      slots: panelSlots,
      useProjection: (key, sel = v => v) => sel(projections[key]),
      renderFactorySlot: () => null,
    })))

  renderPanel()
  await flushPanel()
  let panelTree = renderPanel()
  await flushPanel()
  panelTree = renderPanel()

  const collapsedText = visibleText(panelTree)
  assert.match(collapsedText, /feat\/squash-ui → main/)
  assert.match(collapsedText, /主目录待同步/)
  assert.doesNotMatch(collapsedText, /只提 MR 不合入/, 'P1 keeps worktree controls collapsed until the branch row is clicked')
  const branchToggle = collectNodes(panelTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('kode-environment-git-toggle'))[0]
  assert.ok(branchToggle)
  assert.equal(branchToggle.props['aria-expanded'], false)
  assert.ok(collectNodes(branchToggle, n => n.props?.['data-branch-dot'] === 'warning')[0], 'branch icon carries unified bottom-right status dot')

  // Click P1 branch row to expand worktree details
  branchToggle.props.onClick()
  panelTree = renderPanel()
  const panelText = visibleText(panelTree)
  assert.match(panelText, /feat\/squash-ui → main/)
  assert.match(panelText, /已合入 · Squash/)
  assert.match(panelText, /主目录待同步/)
  assert.match(panelText, /只提 MR 不合入/)

  // Verify MR status resolved to 'merged' was automatically synced once to /api/kode/worktrees/action (action: 'policy')
  const mrPolicyCalls = actionRequests.filter(req => req.action === 'policy' && req.mr)
  assert.equal(mrPolicyCalls.length, 1)
  assert.deepEqual(mrPolicyCalls[0], {
    action: 'policy',
    worktree_path: '/Users/dev/.local/share/kode/worktrees/repo-squash',
    mr: { iid: 88, url: 'https://github.com/org/repo/pull/88', state: 'merged' },
  })

  // Toggle 只提 MR 不合入 switch
  const mrOnlySwitch = collectNodes(panelTree, n => n.type === 'input' && n.props?.role === 'switch')[0]
  assert.ok(mrOnlySwitch)
  assert.equal(mrOnlySwitch.props.checked, false)
  await mrOnlySwitch.props.onChange({ target: { checked: true } })
  assert.deepEqual(actionRequests.at(-1), {
    action: 'policy',
    worktree_path: '/Users/dev/.local/share/kode/worktrees/repo-squash',
    merge_policy: 'mr_only',
  })

  // Click 同步主目录 in session panel -> surfaces conflicting_dirty_files
  const panelSyncBtn = collectNodes(panelTree, n => n.type === 'Button' && visibleText(n).trim() === '同步主目录')[0]
  assert.ok(panelSyncBtn)
  panelSyncBtn.props.onClick()
  await flushPanel()
  panelTree = renderPanel()
  assert.match(visibleText(panelTree), /kode\/apps\/gui\/src\/App\.svelte/)

  // Primary workspace session shows compact drift/unsynced prompt + 同步主目录
  panelHooks.clear()
  const renderPrimaryPanel = () => expandPanel(ProjectWrapper({
    sessionId: 'sess-primary',
    useProjection: key => key === 'workingDirectory' ? '/repo' : undefined,
    useSessions: sel => sel({ byId: { 'sess-primary': { cwd: '/repo', running: false } } }),
  }))
  renderPrimaryPanel()
  await flushPanel()
  let primaryTree = renderPrimaryPanel()
  const collapsedPrimaryText = visibleText(primaryTree)
  assert.match(collapsedPrimaryText, /主目录偏离 main/)
  assert.equal(collectNodes(primaryTree, n => n.type === 'Button' && visibleText(n).trim() === '同步主目录').length, 0, 'P1 keeps primary sync button collapsed by default')
  const primaryToggle = collectNodes(primaryTree, n => n.type === 'button' && String(n.props?.className ?? '').includes('kode-environment-git-toggle'))[0]
  assert.ok(primaryToggle)
  primaryToggle.props.onClick()
  primaryTree = renderPrimaryPanel()
  const primaryText = visibleText(primaryTree)
  assert.match(primaryText, /主目录偏离 main/)
  assert.match(primaryText, /1 个已合入待同步/)
  assert.ok(collectNodes(primaryTree, n => n.type === 'Button' && visibleText(n).trim() === '同步主目录')[0])
  void browserHarness
})

test('worktree ledger API coalesces concurrent identical scans and UI retries after transient failure', async () => {
  const routes = new Map()
  let backendCalls = 0
  let releaseScan
  const gate = new Promise(resolve => { releaseScan = resolve })
  const dispose = registerWorktreeApi({
    webServer: {
      register(spec) {
        routes.set(spec.path, spec.handler)
        return () => routes.delete(spec.path)
      },
    },
    get: () => undefined,
  }, {
    backendClient: {
      async call(endpoint) {
        backendCalls++
        await gate
        return { effective_root_dir: '/wt', settings: {}, repositories: [{ primary_path: '/repo', endpoint }] }
      },
    },
  })

  const callLedger = url => new Promise(resolve => {
    const req = Object.assign(Readable.from([]), { method: 'GET', url, headers: {} })
    let status = 200
    let body = ''
    const res = {
      writeHead(code) { status = code; return this },
      end(chunk = '') { body += chunk; resolve({ status, body: JSON.parse(body) }) },
    }
    void routes.get('/api/kode/worktrees/ledger')(req, res, { principal: { kind: 'owner' } })
  })

  const [first, second] = [callLedger('/api/kode/worktrees/ledger'), callLedger('/api/kode/worktrees/ledger')]
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(backendCalls, 1, 'concurrent identical ledger reads share one backend scan')
  releaseScan()
  const [res1, res2] = await Promise.all([first, second])
  assert.equal(res1.status, 200)
  assert.equal(res2.status, 200)
  assert.equal(res1.body.repositories[0].primary_path, '/repo')

  const third = await callLedger('/api/kode/worktrees/ledger')
  assert.equal(third.status, 200)
  assert.equal(backendCalls, 2, 'subsequent sequential reads run a fresh scan')
  await callLedger('/api/kode/worktrees/ledger?cached=1')
  assert.equal(backendCalls, 2, 'the opt-in TTL reuses the last ledger snapshot')
  const forced = callLedger('/api/kode/worktrees/ledger?force=1')
  const follower = callLedger('/api/kode/worktrees/ledger')
  const [fresh, joined] = await Promise.all([forced, follower])
  assert.equal(backendCalls, 3, 'a regular reader joins the force refresh already in flight')
  assert.deepEqual(fresh, joined)
  dispose()

  // Verify WorkspaceWorktreeDock recovers when the initial ledger fetch fails (e.g. timeout HTTP 400)
  let ledgerAttempt = 0
  const scheduled = []
  const hooks = new Map()
  let activeBag = []
  let activeIdx = 0
  const sbEffects = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const expandWithHooks = (node, path = 'root') => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((c, idx) => expandWithHooks(c, `${path}[${idx}]`))
    if (typeof node === 'object') {
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        let bag = hooks.get(key)
        if (!bag) { bag = []; hooks.set(key, bag) }
        const prevB = activeBag, prevI = activeIdx
        activeBag = bag; activeIdx = 0
        try { return { type: node.type, props: node.props ?? {}, children: [expandWithHooks(node.type({ ...(node.props ?? {}), children: node.children }), key)] } }
        finally { activeBag = prevB; activeIdx = prevI }
      }
      return { ...node, props: node.props ?? {}, children: (node.children ?? []).map((c, idx) => expandWithHooks(c, `${path}.${idx}`)) }
    }
    return node
  }
  let mod
  const react = {
    Fragment: 'fragment',
    createElement: h,
    createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
    useContext: c => c.defaultValue,
    useState(init) { const bag = activeBag, i = activeIdx++; if (!(i in bag)) bag[i] = typeof init === 'function' ? init() : init; return [bag[i], v => { bag[i] = typeof v === 'function' ? v(bag[i]) : v }] },
    useRef(init) { const bag = activeBag, i = activeIdx++; return (bag[i] ??= { current: init }) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore(sub, get) { const bag = activeBag, i = activeIdx++; if (!bag[i]) bag[i] = { u: sub(() => {}) }; return get() },
    useEffect(fn, deps) {
      const bag = activeBag, i = activeIdx++
      const prev = bag[i]
      if (!prev || !deps || !prev.deps || deps.some((v, idx) => !Object.is(v, prev.deps[idx]))) {
        prev?.cleanup?.()
        const e = { deps }
        bag[i] = e
        sbEffects.push(() => { e.cleanup = fn() })
      }
    },
  }
  const recoveredPayload = {
    effective_root_dir: '/wt',
    settings: {},
    repositories: [{
      primary_path: '/repo-recover',
      default_branch: 'main',
      expected_branch: 'main',
      primary: { path: '/repo-recover', branch: 'feat/drift', branch_drifted: true, unsynced_merged_count: 0 },
      counts: { total: 1, cleanable: 0, prunable: 0 },
      worktrees: [{ path: '/repo-recover', is_primary: true, branch: 'feat/drift', lifecycle: 'clean' }],
    }],
  }
  const hostsPayload = { current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-rec', title: 'palm-tools', path: '/repo-recover', sessionIds: ['s1'] }], sessions: [] }] }
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: { hidden: false, visibilityState: 'visible', documentElement: { classList: { toggle() {}, remove() {} } }, head: { append() {} }, body: { append() {} }, createElement: () => ({ setAttribute() {}, remove() {}, style: {} }), addEventListener() {}, removeEventListener() {} },
    globalThis: { requestAnimationFrame: fn => fn() }, requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: async url => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) {
        ledgerAttempt++
        if (ledgerAttempt <= 2) return { ok: false, status: 400, text: async () => '{"error":"timeout"}', json: async () => ({ error: 'timeout' }) }
        return { ok: true, status: 200, text: async () => JSON.stringify(recoveredPayload), json: async () => recoveredPayload }
      }
      if (target.startsWith('/api/kode/project-hosts')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(hostsPayload), json: async () => hostsPayload }
      }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
    URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout: (fn, ms) => { scheduled.push({ fn, ms }); return { unref() {} } },
    clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console,
  })
  const retrySlots = new Map()
  const slotsApi = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = retrySlots.get(options.name) ?? []
      list.push({ options, component })
      retrySlots.set(options.name, list)
      return () => {}
    },
    entries: name => retrySlots.get(name) ?? [],
    subscribe: () => () => {},
  }
  const sessionsSvc = { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } }
  mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: slotsApi,
    sessions: sessionsSvc,
    provide() {},
    effect() {},
    get: () => undefined,
    inject: (deps, fn) => {
      if (deps.includes('layout')) {
        fn({ slots: slotsApi, sessions: sessionsSvc, layout: { selectPanel() {} }, get: () => undefined, effect() {} })
      }
    },
  })
  const flushSb = async () => {
    while (sbEffects.length) {
      for (const fn of sbEffects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }
  const mainWtPage = retrySlots.get('main').find(e => e.options.key === 'kode-worktrees').component
  const renderSb = () => expandWithHooks(h(mainWtPage, {}))
  renderSb()
  await flushSb()
  assert.equal(ledgerAttempt, 1)
  const retryTimers = scheduled.filter(t => t.ms === 3000)
  assert.equal(retryTimers.length, 1, 'failed initial ledger load schedules an automatic retry')

  retryTimers[0].fn()
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
  await flushSb()
  assert.equal(ledgerAttempt, 2)
  const backoff = scheduled.filter(t => t.ms === 6000)
  assert.equal(backoff.length, 1, 'repeated failure backs off instead of repeatedly scanning')
  backoff[0].fn()
  for (let i = 0; i < 10; i++) await new Promise(r => setImmediate(r))
  await flushSb()
  assert.equal(ledgerAttempt, 3)
  assert.match(visibleText(renderSb()), /主目录偏离 main/)
})

test('Worktree sidebar trailing and main page bind class-based workspace/session stores and open panel on row click', async () => {
  const hooks = new Map()
  let activeBag = []
  let activeIdx = 0
  const effects = []
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  const expand = (node, path = 'root') => {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map((c, idx) => expand(c, `${path}[${idx}]`))
    if (typeof node === 'object') {
      if (typeof node.type === 'function') {
        const key = `${path}:${node.type.name || 'fn'}`
        let bag = hooks.get(key)
        if (!bag) { bag = []; hooks.set(key, bag) }
        const prevB = activeBag, prevI = activeIdx
        activeBag = bag; activeIdx = 0
        try { return { type: node.type, props: node.props ?? {}, children: [expand(node.type({ ...(node.props ?? {}), children: node.children }), key)] } }
        finally { activeBag = prevB; activeIdx = prevI }
      }
      return { ...node, props: node.props ?? {}, children: (node.children ?? []).map((c, idx) => expand(c, `${path}.${idx}`)) }
    }
    return node
  }
  const react = {
    Fragment: 'fragment',
    createElement: h,
    createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
    useContext: c => c.defaultValue,
    useState(init) { const bag = activeBag, i = activeIdx++; if (!(i in bag)) bag[i] = typeof init === 'function' ? init() : init; return [bag[i], v => { bag[i] = typeof v === 'function' ? v(bag[i]) : v }] },
    useRef(init) { const bag = activeBag, i = activeIdx++; return (bag[i] ??= { current: init }) },
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useSyncExternalStore(sub, get) { const bag = activeBag, i = activeIdx++; if (!bag[i]) bag[i] = { u: sub(() => {}) }; return get() },
    useEffect(fn, deps) {
      const bag = activeBag, i = activeIdx++
      const prev = bag[i]
      if (!prev || !deps || !prev.deps || deps.some((v, idx) => !Object.is(v, prev.deps[idx]))) {
        prev?.cleanup?.()
        const e = { deps }
        bag[i] = e
        effects.push(() => { e.cleanup = fn() })
      }
    },
  }

  class BoundWorkspaceListStore {
    constructor(items) { this._snap = { items } }
    refreshSnapshot() { return this._snap }
    subscribe(listener) { if (!this || typeof this.refreshSnapshot !== 'function') throw new TypeError("Cannot read properties of undefined (reading 'refreshSnapshot')"); void listener; return () => {} }
    getSnapshot() { return this.refreshSnapshot() }
  }
  class BoundSessionListStore {
    constructor(byId) { this._snap = { byId } }
    refreshSnapshot() { return this._snap }
    subscribe(listener) { if (!this || typeof this.refreshSnapshot !== 'function') throw new TypeError("Cannot read properties of undefined (reading 'refreshSnapshot')"); void listener; return () => {} }
    getSnapshot() { return this.refreshSnapshot() }
  }

  const wsList = new BoundWorkspaceListStore([
    { workspaceId: 'ws-a', title: 'alpha', path: '/repos/alpha', sessionIds: [] },
    { workspaceId: 'ws-b', title: 'beta', path: '/repos/beta', sessionIds: [] },
  ])
  const sessList = new BoundSessionListStore({ 'sess-a1': { id: 'sess-a1', title: 'Alpha WT' } })

  const ledgerPayload = {
    effective_root_dir: '/wt',
    settings: {},
    repositories: [
      {
        primary_path: '/repos/alpha',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/alpha', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 2, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/repos/alpha', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/wt/alpha-1', is_primary: false, branch: 'feat/a1', base_branch: 'main', lifecycle: 'running', session_online: true, owner_session_id: 'sess-a1' },
        ],
      },
      {
        primary_path: '/repos/beta',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/beta', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 2, cleanable: 1, prunable: 0 },
        worktrees: [
          { path: '/repos/beta', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/wt/beta-1', is_primary: false, branch: 'feat/b1', base_branch: 'main', lifecycle: 'cleanable', cleanable: true },
        ],
      },
    ],
  }
  const hostsPayload = { current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [], sessions: [] }] }

  const captureListeners = []
  const rowAttrs = new Map()
  let insertedBox = null
  const mockDoc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: tag => ({ tag, className: '', setAttribute() {}, remove() { insertedBox = null }, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  const fakeEntry = { ownerDocument: mockDoc, after(box) { insertedBox = box } }
  const fakeRow = {
    addEventListener(type, fn, capture) { if (type === 'click' && capture) captureListeners.push(fn) },
    removeEventListener(type, fn) { const idx = captureListeners.indexOf(fn); if (idx >= 0) captureListeners.splice(idx, 1) },
    setAttribute(k, v) { rowAttrs.set(k, v) },
    removeAttribute(k) { rowAttrs.delete(k) },
  }

  let mod
  const storage = new Map([['kode.dsh.worktreesCollapsed', '1']])
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: mockDoc,
    CustomEvent: class CustomEvent { constructor(t) { this.type = t } },
    globalThis: { requestAnimationFrame: fn => fn() },
    requestAnimationFrame: fn => fn(),
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) },
    fetch: async url => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      if (target.startsWith('/api/kode/project-hosts')) return { ok: true, status: 200, text: async () => JSON.stringify(hostsPayload), json: async () => hostsPayload }
      if (target.startsWith('/api/kode/bots')) return { ok: true, status: 200, text: async () => '{"revision":1,"watches":[],"runs":[],"tasks":[],"bots":[]}', json: async () => ({ revision: 1, watches: [], runs: [], tasks: [], bots: [] }) }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
    URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console,
  })

  const slotsMap = new Map([['sidebar.workspaces', [{ options: { name: 'sidebar.workspaces', id: 'native' }, store: true, component: () => 'native-tree' }]]])
  const slotsApi = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = slotsMap.get(options.name) ?? []
      list.push({ options, component })
      slotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => slotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  const selectedPanels = []
  const getSvc = key => key === 'workspaces' ? { list: wsList } : undefined
  mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: slotsApi,
    sessions: { list: sessList },
    provide() {},
    effect() {},
    get: getSvc,
    inject: (deps, fn) => {
      if (deps.includes('layout')) {
        fn({ slots: slotsApi, sessions: { list: sessList }, layout: { selectPanel: id => selectedPanels.push(id) }, get: getSvc, effect() {} })
      }
    },
  })

  const flush = async () => {
    while (effects.length) {
      for (const fn of effects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }

  const browserComp = slotsMap.get('sidebar.workspaces')[0].component
  const mainPageComp = slotsMap.get('main').find(e => e.options.key === 'kode-worktrees').component
  const browserProps = {
    wide: true,
    useSessions: sel => sel({ ids: ['sess-a1'], byId: sessList.getSnapshot().byId, projectionsBySession: {}, phase: 'ready' }),
    useWorkspaces: sel => sel({ items: wsList.getSnapshot().items, archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    open() {}, renderSlot: () => null,
    startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
  }

  // Starts collapsed with count pill in header
  let browserTree = expand(h(browserComp, browserProps))
  await flush()
  browserTree = expand(h(browserComp, browserProps))
  let wtSection = collectNodes(browserTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.ok(wtSection)
  let wtHeader = collectNodes(wtSection, n => n.props?.className === 'kode-worktrees-section-header')[0]
  let collapseBtn = collectNodes(wtHeader, n => n.props?.className?.includes?.('kode-worktrees-collapse-btn'))[0]
  assert.equal(collapseBtn.props['aria-expanded'], false)

  // Clicking non-action area of Worktree header expands it
  wtHeader.props.onClick({ target: { closest: () => null }, currentTarget: wtHeader })
  assert.equal(storage.get('kode.dsh.worktreesCollapsed'), '0')

  browserTree = expand(h(browserComp, browserProps))
  wtSection = collectNodes(browserTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  const nestText = visibleText(wtSection)
  assert.match(nestText, /alpha/)
  assert.match(nestText, /beta/)
  assert.doesNotMatch(nestText, /feat\/a1/, 'multi-repo tree starts collapsed per project to stay compact')

  // Expand alpha in sidebar tree
  const alphaToggle = collectNodes(wtSection, n => n.props?.className === 'kode-wt-tree-parent' && visibleText(n).includes('alpha'))[0]
  alphaToggle.props.onClick({ stopPropagation() {}, target: { closest: () => null } })
  browserTree = expand(h(browserComp, browserProps))
  wtSection = collectNodes(browserTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.match(visibleText(wtSection), /feat\/a1/)

  // Clicking title-adjacent chevron collapses Worktree again
  wtHeader = collectNodes(wtSection, n => n.props?.className === 'kode-worktrees-section-header')[0]
  collapseBtn = collectNodes(wtHeader, n => n.props?.className?.includes?.('kode-worktrees-collapse-btn'))[0]
  collapseBtn.props.onClick({ stopPropagation() {} })
  assert.equal(storage.get('kode.dsh.worktreesCollapsed'), '1')

  // Main page also renders cleanly with class-bound stores
  expand(h(mainPageComp, {}))
  await flush()
  const mainRendered = expand(h(mainPageComp, {}))
  assert.match(visibleText(mainRendered), /全部 \(2\)/)
  assert.match(visibleText(mainRendered), /alpha/)
  assert.match(visibleText(mainRendered), /beta/)
  void selectedPanels
})

test('Worktree peer sidebar section uses workspace-aligned tree rows, neutral collapsed pill with activity dot, and hides internal bare stores from sidebar only', async () => {
  const clientSource = await readAgentClientSource()

  // Style regressions for peer Worktree section aligned 1:1 with workspace [role="tree"]
  assert.match(clientSource, /\.kode-worktrees-section\{flex:none;display:flex;flex-direction:column;gap:0;min-width:0;margin-bottom:2px\}/)
  assert.match(clientSource, /\.kode-worktrees-section-header\{[^}]*height:var\(--workspace-toolbar-height,30px\);/)
  assert.doesNotMatch(clientSource, /\.kode-wt-nav-badge\.is-attention\{/, 'Worktree count pill must never be tinted orange')
  assert.match(clientSource, /\.kode-wt-tree-parent\{position:relative;display:flex;align-items:center;gap:8px;width:100%;height:29px;/)
  assert.match(clientSource, /\.kode-wt-folder-seat\{position:relative;width:18px;height:18px;/)
  assert.match(clientSource, /\.kode-wt-tree-parent\[aria-expanded=false\] \.kode-wt-folder-seat \.glyph-caret\{transform:rotate\(-90deg\)\}/)
  assert.match(clientSource, /\.kode-wt-tree-child\{position:relative;display:flex;align-items:center;gap:8px;width:100%;min-height:29px;/)
  assert.doesNotMatch(clientSource, /\.kode-wt-nest-footer\b/, 'removed unused sidebar nest footer styles')

  const states = new Map()
  const effects = []
  let activeKey = 'root'
  let hookIdx = 0
  const slot = () => `${activeKey}:${hookIdx++}`
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) })
  const react = {
    createElement: h,
    useState(init) {
      const k = slot()
      if (!states.has(k)) states.set(k, typeof init === 'function' ? init() : init)
      return [states.get(k), next => { states.set(k, typeof next === 'function' ? next(states.get(k)) : next) }]
    },
    useRef(init) { const k = slot(); if (!states.has(k)) states.set(k, { current: init }); return states.get(k) },
    useMemo(fn, deps) {
      const k = slot()
      const prev = states.get(k)
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps?.[i]))) {
        const value = fn()
        states.set(k, { deps, value })
        return value
      }
      return prev.value
    },
    useCallback: fn => fn,
    useEffect(fn, deps) {
      const k = slot()
      const prev = states.get(k)
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps?.[i]))) {
        effects.push(() => { prev?.cleanup?.(); states.set(k, { deps, cleanup: fn() }) })
      }
    },
    useSyncExternalStore: (_sub, get) => get(),
  }
  const expand = (node, path = 'root') => {
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}.${i}`))
    if (!node || typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const prevKey = activeKey, prevIdx = hookIdx
      activeKey = `${path}:${node.type.name || 'fn'}`
      hookIdx = 0
      const rendered = node.type({ ...node.props, children: node.children })
      activeKey = prevKey
      hookIdx = prevIdx
      return expand(rendered, `${path}>`)
    }
    return { ...node, children: (node.children ?? []).map((c, i) => expand(c, `${path}.${i}`)) }
  }
  const collectNodes = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) { for (const c of node) collectNodes(c, pred, out); return out }
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) collectNodes(c, pred, out)
    return out
  }
  const visibleText = node => {
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(visibleText).join(' ')
    if (!node || typeof node !== 'object') return ''
    return (node.children ?? []).map(visibleText).join(' ')
  }

  const wsList = {
    subscribe: () => () => {},
    getSnapshot: () => ({
      items: [
        { workspaceId: 'ws-a', title: 'kode', path: '/repos/kode', sessionIds: [] },
        { workspaceId: 'ws-b', title: 'palm-device', path: '/repos/palm-device', sessionIds: [] },
        { workspaceId: 'ws-c', title: 'clean-repo', path: '/repos/clean-repo', sessionIds: [] },
      ],
    }),
  }
  const sessList = { subscribe: () => () => {}, getSnapshot: () => ({ byId: { 'sess-run': { id: 'sess-run', title: 'Run' } } }) }
  const ledgerPayload = {
    effective_root_dir: '/wt',
    settings: {},
    repositories: [
      {
        common_dir: '/repos/kode/.git',
        primary_path: '/repos/kode',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/kode', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 2, cleanable: 1, prunable: 0 },
        worktrees: [
          { path: '/repos/kode', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/wt/kode-run', is_primary: false, branch: 'feat/run', base_branch: 'main', lifecycle: 'running', session_online: true, owner_session_id: 'sess-run' },
          { path: '/wt/kode-clean', is_primary: false, branch: 'feat/old', base_branch: 'main', lifecycle: 'synced', primary_synced: true, cleanable: true },
        ],
      },
      {
        common_dir: '/repos/palm-device/.git',
        primary_path: '/repos/palm-device',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/palm-device', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 1, prunable: 0 },
        worktrees: [
          { path: '/repos/palm-device', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/wt/palm-clean', is_primary: false, branch: 'fix/ota', base_branch: 'main', lifecycle: 'synced', primary_synced: true, cleanable: true },
        ],
      },
      {
        common_dir: '/repos/clean-repo/.git',
        primary_path: '/repos/clean-repo',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/clean-repo', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/repos/clean-repo', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/wt/clean-idle', is_primary: false, branch: 'chore/idle', base_branch: 'main', lifecycle: 'active', ahead_of_base: 1, cleanable: false },
        ],
      },
      {
        common_dir: '/repos/drifted-only/.git',
        primary_path: '/repos/drifted-only',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/drifted-only', branch: 'hotfix/x', branch_drifted: true, unsynced_merged_count: 0 },
        counts: { total: 0, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/repos/drifted-only', is_primary: true, branch: 'hotfix/x', lifecycle: 'clean' },
        ],
      },
      {
        // Internal bare git store with no workspace: must be hidden from sidebar tree, kept in management page
        common_dir: '/Users/dev/.local/share/kode/git-store.git',
        primary_path: '/Users/dev/.local/share/kode/git-store.git',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/Users/dev/.local/share/kode/git-store.git', branch: null, branch_drifted: true, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/Users/dev/.local/share/kode/git-store.git', is_primary: true, branch: null, lifecycle: 'clean' },
          { path: '/Users/dev/.local/share/kode/internal-wt', is_primary: false, branch: 'internal/sync', base_branch: 'main', lifecycle: 'active' },
        ],
      },
    ],
  }
  const hostsPayload = { current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [], sessions: [] }] }
  const mockDoc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: tag => ({ tag, className: '', setAttribute() {}, remove() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  const fakeEntry = { ownerDocument: mockDoc, after() {} }
  const fakeRow = { addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {} }

  let mod
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: mockDoc,
    CustomEvent: class CustomEvent { constructor(t) { this.type = t } },
    globalThis: { requestAnimationFrame: fn => fn() },
    requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => '0', setItem() {}, removeItem() {} },
    fetch: async url => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      if (target.startsWith('/api/kode/project-hosts')) return { ok: true, status: 200, text: async () => JSON.stringify(hostsPayload), json: async () => hostsPayload }
      if (target.startsWith('/api/kode/bots')) return { ok: true, status: 200, text: async () => '{"bots":[]}', json: async () => ({ bots: [] }) }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
    URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console,
  })

  const slotsMap = new Map([['sidebar.workspaces', [{ options: { name: 'sidebar.workspaces', id: 'native' }, store: true, component: () => 'native-tree' }]]])
  const slotsApi = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = slotsMap.get(options.name) ?? []
      list.push({ options, component })
      slotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => slotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  const getSvc = key => key === 'workspaces' ? { list: wsList } : undefined
  mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: slotsApi,
    sessions: { list: sessList },
    provide() {},
    effect() {},
    get: getSvc,
    inject: (deps, fn) => {
      if (deps.includes('layout')) {
        fn({ slots: slotsApi, sessions: { list: sessList }, layout: { selectPanel() {} }, get: getSvc, effect() {} })
      }
    },
  })

  const flush = async () => {
    while (effects.length) {
      for (const fn of effects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }

  const browserComp = slotsMap.get('sidebar.workspaces')[0].component
  const mainPageComp = slotsMap.get('main').find(e => e.options.key === 'kode-worktrees').component
  const browserProps = {
    wide: true,
    useSessions: sel => sel({ ids: ['sess-run'], byId: sessList.getSnapshot().byId, projectionsBySession: {}, phase: 'ready' }),
    useWorkspaces: sel => sel({ items: wsList.getSnapshot().items, archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    open() {}, renderSlot: () => null,
    startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
  }

  let tree = expand(h(browserComp, browserProps))
  await flush()
  tree = expand(h(browserComp, browserProps))

  // 1. Sidebar Worktree tree hides git-store.git and renders workspace-aligned [role="tree"] folder rows
  const wtSection = collectNodes(tree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.ok(wtSection)
  const nestRegion = collectNodes(wtSection, n => n.props?.className?.includes?.('kode-worktrees-nest-body'))[0]
  assert.ok(nestRegion)
  assert.doesNotMatch(visibleText(nestRegion), /git-store\.git/, 'internal bare store is filtered from sidebar tree')
  const projectRows = collectNodes(nestRegion, n => n.props?.className === 'kode-wt-tree-parent')
  assert.equal(projectRows.length, 3)

  for (const row of projectRows) {
    assert.equal(row.props.role, 'treeitem')
    assert.equal(row.children[0]?.props?.className, 'kode-wt-folder-seat')
    assert.equal(row.children[1]?.props?.className, 'kode-wt-tree-title-wrap')
    assert.equal(row.children[2]?.props?.className, 'kode-wt-row-trailing-rest')
    assert.equal(row.children[3]?.props?.className, 'kode-wt-row-trailing-actions')
  }

  // 2. Folder status dot & neutral branch count on aligned rows
  const kodeRow = projectRows.find(row => visibleText(row.children[1]).trim() === 'kode')
  const palmRow = projectRows.find(row => visibleText(row.children[1]).trim() === 'palm-device')
  const cleanRow = projectRows.find(row => visibleText(row.children[1]).trim() === 'clean-repo')
  const kodeDot = collectNodes(kodeRow.children[0], n => n.props?.className === 'kode-workspace-status')[0]
  const palmDot = collectNodes(palmRow.children[0], n => n.props?.className === 'kode-workspace-status')[0]
  const cleanDot = collectNodes(cleanRow.children[0], n => n.props?.className === 'kode-workspace-status')[0]
  assert.equal(kodeDot?.props?.['data-status'], 'awaiting', 'kode has cleanable attention worktree')
  assert.equal(palmDot?.props?.['data-status'], 'awaiting', 'palm-device shows attention dot')
  assert.equal(cleanDot?.props?.['data-status'], 'done', 'clean repo shows done folder status')
  assert.equal(visibleText(kodeRow.children[2]).trim(), '2')
  assert.equal(visibleText(palmRow.children[2]).trim(), '1')

  // 3. Bottom summary footer is removed; header cleanup & manage buttons and expandable repo rows carry actions
  const footers = collectNodes(nestRegion, n => n.props?.className === 'kode-wt-nest-footer')
  assert.equal(footers.length, 0, 'bottom summary footer must not render in sidebar nest')
  assert.doesNotMatch(visibleText(nestRegion), /项可清理|个主目录偏离|处理 ›/)
  const cleanAllBtn = collectNodes(wtSection, n => n.type === 'button' && n.props?.className?.includes?.('kode-worktrees-clean-btn'))[0]
  assert.ok(cleanAllBtn, 'header cleanup button remains available')
  assert.equal(cleanAllBtn.props['aria-label'], '一键清理 2 个 Worktree')
  const manageAllBtn = collectNodes(wtSection, n => n.type === 'button' && n.props?.['aria-label'] === '全部 Worktree')[0]
  assert.ok(manageAllBtn, 'header manage button remains available')
  kodeRow.props.onClick({ stopPropagation() {} })
  const expandedTree = expand(h(browserComp, browserProps))
  const expandedNest = collectNodes(expandedTree, n => n.props?.className?.includes?.('kode-worktrees-nest-body'))[0]
  assert.ok(collectNodes(expandedNest, n => n.props?.className === 'kode-wt-tree-child').length >= 2, 'expanding repo row still reveals branch rows')

  // 4. Narrow rail renders compact Worktree hub icon without throwing
  const railTree = expand(h(browserComp, { ...browserProps, wide: false }))
  const railWt = collectNodes(railTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  assert.ok(railWt.props.className.includes('is-rail-compact'))
  assert.ok(collectNodes(railWt, n => n.props?.className?.includes?.('kode-worktrees-rail-hub')).length === 1)

  // 5. Management page still exposes git-store.git (total 5) so users can inspect/clean it
  expand(h(mainPageComp, {}))
  await flush()
  const mainRendered = expand(h(mainPageComp, {}))
  assert.match(visibleText(mainRendered), /全部 \(5\)/)
  assert.match(visibleText(mainRendered), /git-store\.git/)
})

test('Worktree audit fixes: sidebar quick cleanup/sync avoid ReferenceError & report skipped/errors, cleanupRepo ignores SyntheticEvent, and rejected force delete errors instead of reporting success', async () => {
  assert.doesNotMatch(clientSource, /\brefreshWorktreesLedger\b/, 'plural refreshWorktreesLedger typo must not exist')

  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) })
  const hookStore = new Map()
  const effects = []
  let activeKey = ''
  let activeIdx = 0
  const react = {
    Fragment: 'fragment',
    createElement: h,
    createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
    useContext: c => c.defaultValue,
    useState(init) {
      const k = `${activeKey}:${activeIdx++}`
      if (!hookStore.has(k)) hookStore.set(k, typeof init === 'function' ? init() : init)
      return [hookStore.get(k), next => hookStore.set(k, typeof next === 'function' ? next(hookStore.get(k)) : next)]
    },
    useRef(init) {
      const k = `${activeKey}:${activeIdx++}`
      if (!hookStore.has(k)) hookStore.set(k, { current: init })
      return hookStore.get(k)
    },
    useMemo(fn, deps) {
      const k = `${activeKey}:${activeIdx++}`
      const prev = hookStore.get(k)
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps?.[i]))) {
        const value = fn()
        hookStore.set(k, { deps, value })
        return value
      }
      return prev.value
    },
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, snap) => snap(),
    useEffect(fn, deps) {
      const k = `${activeKey}:${activeIdx++}`
      const prev = hookStore.get(k)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const entry = { deps }
        hookStore.set(k, entry)
        effects.push(() => { entry.cleanup = fn() })
      }
    },
  }
  const expand = (node, path = 'r') => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}.${i}`))
    if (typeof node.type === 'function') {
      const pk = activeKey, pi = activeIdx
      activeKey = `${path}:${node.type.name || 'anon'}`
      activeIdx = 0
      const out = node.type({ ...(node.props ?? {}), children: node.children })
      activeKey = pk; activeIdx = pi
      return expand(out, `${path}>`)
    }
    const nextProps = { ...(node.props ?? {}) }
    if (nextProps.footer) nextProps.footer = expand(nextProps.footer, `${path}.f`)
    return { ...node, props: nextProps, children: (node.children ?? []).map((c, i) => expand(c, `${path}.${i}`)) }
  }
  const flush = async () => {
    while (effects.length) {
      for (const fn of effects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }

  const actionRequests = []
  let ledgerCalls = 0
  let actionHandler = async () => ({ ok: true, status: 200, text: async () => '{}', json: async () => ({}) })
  const ledgerPayload = {
    effective_root_dir: '/Users/dev/.local/share/kode/worktrees',
    settings: {},
    repositories: [{
      common_dir: '/repos/kode/.git',
      primary_path: '/repos/kode',
      default_branch: 'main',
      expected_branch: 'main',
      primary: { path: '/repos/kode', branch: 'hotfix/x', branch_drifted: true, unsynced_merged_count: 1 },
      counts: { total: 2, cleanable: 1, prunable: 0 },
      worktrees: [
        { path: '/repos/kode', is_primary: true, branch: 'hotfix/x', lifecycle: 'clean' },
        { path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt', is_primary: false, branch: 'feat/done-wt', base_branch: 'main', lifecycle: 'synced', merge_evidence: 'ancestor', primary_synced: true, cleanable: true },
        { path: '/Users/dev/.local/share/kode/worktrees/kode/parent-wt', is_primary: false, branch: 'feat/parent-wt', base_branch: 'main', lifecycle: 'active', ahead_of_base: 2, cleanable: false },
      ],
    }],
  }
  const hostsPayload = { current: 'local', hosts: [{ id: 'local', name: '此计算机', workspaces: [{ id: 'ws-kode', title: 'kode', path: '/repos/kode' }], sessions: [] }] }
  const wsList = { subscribe: () => () => {}, getSnapshot: () => ({ phase: 'ready', items: [{ workspaceId: 'ws-kode', title: 'kode', path: '/repos/kode', sessionIds: [] }] }) }
  const sessList = { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) }
  const mockDoc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: tag => ({ tag, className: '', setAttribute() {}, remove() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  let selectedPanel = null
  let mod
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: mockDoc,
    CustomEvent: class CustomEvent { constructor(t) { this.type = t } },
    globalThis: { requestAnimationFrame: fn => fn() },
    requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => '0', setItem() {}, removeItem() {} },
    fetch: async (url, init) => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) {
        ledgerCalls += 1
        return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      }
      if (target.startsWith('/api/kode/worktrees/action')) {
        const body = JSON.parse(init.body)
        actionRequests.push(body)
        return actionHandler(body)
      }
      if (target.startsWith('/api/kode/project-hosts')) return { ok: true, status: 200, text: async () => JSON.stringify(hostsPayload), json: async () => hostsPayload }
      if (target.startsWith('/api/kode/bots')) return { ok: true, status: 200, text: async () => '{"bots":[]}', json: async () => ({ bots: [] }) }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
    URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console,
  })

  const slotsMap = new Map([['sidebar.workspaces', [{ options: { name: 'sidebar.workspaces', id: 'native' }, store: true, component: () => 'native-tree' }]]])
  const slotsApi = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = slotsMap.get(options.name) ?? []
      list.push({ options, component })
      slotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => slotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  const getSvc = key => key === 'workspaces' ? { list: wsList } : undefined
  mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: slotsApi,
    sessions: { list: sessList },
    provide() {},
    effect() {},
    get: getSvc,
    inject: (deps, fn) => {
      if (deps.includes('layout')) {
        fn({ slots: slotsApi, sessions: { list: sessList }, layout: { selectPanel: key => { selectedPanel = key } }, get: getSvc, effect() {} })
      }
    },
  })

  const browserComp = slotsMap.get('sidebar.workspaces')[0].component
  const mainPageComp = slotsMap.get('main').find(e => e.options.key === 'kode-worktrees').component
  const browserProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {}, phase: 'ready' }),
    useWorkspaces: sel => sel({ items: wsList.getSnapshot().items, archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    open() {}, renderSlot: () => null,
    startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
  }

  let sidebarTree = expand(h(browserComp, browserProps), 'sb')
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')

  // 1a. Sidebar repo-row trash button runs cleanup without ReferenceError and surfaces ignored_files skip via feedback + Toast
  actionHandler = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      removed: [],
      pruned: [],
      skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt', reason: 'ignored_files' }],
    }),
    json: async () => ({
      removed: [],
      pruned: [],
      skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt', reason: 'ignored_files' }],
    }),
  })
  const ledgerBefore = ledgerCalls
  const repoCleanBtn = collectNodes(sidebarTree, n => n.type === 'button' && n.props?.['aria-label'] === '清理 kode 已合入 Worktree')[0]
  assert.ok(repoCleanBtn, 'repo-row trash button rendered')
  repoCleanBtn.props.onClick({ stopPropagation() {} })
  await flush()
  assert.deepEqual(actionRequests.at(-1), { action: 'cleanup', repo_path: '/repos/kode' })
  assert.ok(ledgerCalls > ledgerBefore, 'runWorktreeAction refreshed worktree ledger once without ReferenceError')

  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  const feedbackBar = collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback')[0]
  assert.ok(feedbackBar, 'skipped cleanup surfaces inline feedback in WorktreesSidebarSection')
  assert.match(visibleText(feedbackBar), /因含被忽略文件未删除/)
  const toastNode = collectNodes(sidebarTree, n => n.type === 'Toast' && /因含被忽略文件未删除/.test(String(n.props?.text ?? '')))[0]
  assert.ok(toastNode, 'skipped cleanup also surfaces a Toast notification')

  // Clicking 前往管理页 navigates to management page and clears the feedback
  const manageLink = collectNodes(feedbackBar, n => n.type === 'button' && visibleText(n).trim() === '前往管理页')[0]
  assert.ok(manageLink)
  manageLink.props.onClick({ stopPropagation() {} })
  assert.equal(selectedPanel, 'kode-worktrees')
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  assert.equal(collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback').length, 0)

  // 1b. Sidebar header clean-all trash button reports ignored_files skip and surfaces errors from catch(err)
  const headerCleanBtn = collectNodes(sidebarTree, n => n.type === 'button' && n.props?.className?.includes?.('kode-worktrees-clean-btn'))[0]
  assert.ok(headerCleanBtn)
  await headerCleanBtn.props.onClick({ stopPropagation() {} })
  await flush()
  assert.deepEqual(actionRequests.at(-1), { action: 'cleanup' })
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  assert.match(visibleText(collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback')[0]), /因含被忽略文件未删除/)

  actionHandler = async () => ({
    ok: false,
    status: 500,
    text: async () => JSON.stringify({ error: '清理服务暂时不可用' }),
    json: async () => ({ error: '清理服务暂时不可用' }),
  })
  const repoSyncBtn = collectNodes(sidebarTree, n => n.type === 'button' && n.props?.['aria-label'] === '同步 kode 主目录')[0]
  assert.ok(repoSyncBtn)
  repoSyncBtn.props.onClick({ stopPropagation() {} })
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  const errBar = collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback' && n.props?.['data-tone'] === 'error')[0]
  assert.ok(errBar, 'quick action error is surfaced instead of swallowed')
  assert.match(visibleText(errBar), /清理服务暂时不可用/)

  // 2. Management page repo cleanupRepo ignores mock SyntheticEvent (discard_ignored must NOT be true)
  actionHandler = async body => {
    const payload = body.discard_ignored
      ? { removed: ['/Users/dev/.local/share/kode/worktrees/kode/done-wt'], pruned: [], skipped: [] }
      : { removed: [], pruned: [], skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt', reason: 'ignored_files' }] }
    return { ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload }
  }
  let pageTree = expand(h(mainPageComp, {}), 'page')
  await flush()
  pageTree = expand(h(mainPageComp, {}), 'page')
  const repoCleanupBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '清理已同步/失效项')[0]
  assert.ok(repoCleanupBtn)
  const mockSyntheticEvent = { type: 'click', nativeEvent: {}, stopPropagation() {}, preventDefault() {} }
  await repoCleanupBtn.props.onClick(mockSyntheticEvent)
  await flush()
  const sentCleanup = actionRequests.at(-1)
  assert.equal(Boolean(sentCleanup.discard_ignored), false, 'SyntheticEvent must not be coerced into discard_ignored=true')
  assert.equal(sentCleanup.discard_ignored, undefined)
  pageTree = expand(h(mainPageComp, {}), 'page')
  assert.match(visibleText(pageTree), /确认强制清理？/, 'ForceCleanupBar still appears for user confirmation')

  // 3. Management page forced single-row delete rejected by has_children / removal_failed / session_online reports error, never green success
  for (const [reason, expectedPattern] of [
    ['has_children', /无法移除工作树：存在未清理的子工作树/],
    ['removal_failed: directory busy', /无法移除工作树：移除目录失败：directory busy/],
    ['session_online', /无法移除工作树：会话仍在运行/],
  ]) {
    actionHandler = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        removed: [],
        pruned: [],
        skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/parent-wt', reason }],
      }),
      json: async () => ({
        removed: [],
        pruned: [],
        skipped: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/parent-wt', reason }],
      }),
    })
    const trashBtn = collectNodes(pageTree, n => n.type === 'Button' && n.props?.['aria-label'] === '删除 feat/parent-wt')[0]
    assert.ok(trashBtn, `delete trigger present before ${reason}`)
    trashBtn.props.onClick()
    pageTree = expand(h(mainPageComp, {}), 'page')
    const confirmForceBtn = collectNodes(pageTree, n => n.type === 'Button' && visibleText(n).trim() === '确认强制删除')[0]
    assert.ok(confirmForceBtn, `force delete confirm button present before ${reason}`)
    await confirmForceBtn.props.onClick()
    await flush()
    pageTree = expand(h(mainPageComp, {}), 'page')
    const alertNode = collectNodes(pageTree, n => n.props?.role === 'alert')[0]
    assert.ok(alertNode, `alert rendered when force delete skipped with ${reason}`)
    assert.match(visibleText(alertNode), expectedPattern)
    assert.doesNotMatch(visibleText(pageTree), /已移除分支工作树 feat\/parent-wt/, `must not falsely report success for ${reason}`)
  }
})

test('Worktree UI fixes: sidebar + opens WorktreeForm with repo picker, management toolbar has global create button, bare stores show clear badge, and global cleanup surfaces skipped broken repos', async () => {
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(v => v !== false && v != null) })
  const hookStore = new Map()
  const effects = []
  let activeKey = ''
  let activeIdx = 0
  const react = {
    Fragment: 'fragment',
    createElement: h,
    createContext: d => ({ defaultValue: d, Provider: ({ children }) => children }),
    useContext: c => c.defaultValue,
    useState(init) {
      const k = `${activeKey}:${activeIdx++}`
      if (!hookStore.has(k)) hookStore.set(k, typeof init === 'function' ? init() : init)
      return [hookStore.get(k), next => hookStore.set(k, typeof next === 'function' ? next(hookStore.get(k)) : next)]
    },
    useRef(init) {
      const k = `${activeKey}:${activeIdx++}`
      if (!hookStore.has(k)) hookStore.set(k, { current: init })
      return hookStore.get(k)
    },
    useMemo(fn, deps) {
      const k = `${activeKey}:${activeIdx++}`
      const prev = hookStore.get(k)
      if (!prev || !deps || deps.some((v, i) => !Object.is(v, prev.deps?.[i]))) {
        const value = fn()
        hookStore.set(k, { deps, value })
        return value
      }
      return prev.value
    },
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, snap) => snap(),
    useEffect(fn, deps) {
      const k = `${activeKey}:${activeIdx++}`
      const prev = hookStore.get(k)
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((v, i) => !Object.is(v, prev.deps[i]))
      if (changed) {
        prev?.cleanup?.()
        const entry = { deps }
        hookStore.set(k, entry)
        effects.push(() => { entry.cleanup = fn() })
      }
    },
  }
  const expand = (node, path = 'r') => {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${path}.${i}`))
    if (typeof node.type === 'function') {
      const pk = activeKey, pi = activeIdx
      activeKey = `${path}:${node.type.name || 'anon'}`
      activeIdx = 0
      const out = node.type({ ...(node.props ?? {}), children: node.children })
      activeKey = pk; activeIdx = pi
      return expand(out, `${path}>`)
    }
    const nextProps = { ...(node.props ?? {}) }
    if (nextProps.footer) nextProps.footer = expand(nextProps.footer, `${path}.f`)
    return { ...node, props: nextProps, children: (node.children ?? []).map((c, i) => expand(c, `${path}.${i}`)) }
  }
  const flush = async () => {
    while (effects.length) {
      for (const fn of effects.splice(0)) fn()
      await new Promise(r => setImmediate(r))
    }
    await new Promise(r => setImmediate(r))
  }

  const inspectedIds = []
  const createdRequests = []
  const createdWorkspaces = []
  const renamedWorkspaces = []
  const openedWorkspaces = []
  let selectedPanel = null
  let cleanupResponse = { removed: [], pruned: [], skipped: [] }

  const ledgerPayload = {
    effective_root_dir: '/Users/dev/.local/share/kode/worktrees',
    settings: {},
    repositories: [
      {
        common_dir: '/repos/kode/.git',
        primary_path: '/repos/kode',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/kode', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 1, prunable: 0 },
        worktrees: [
          { path: '/repos/kode', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt', is_primary: false, branch: 'feat/done', base_branch: 'main', lifecycle: 'synced', primary_synced: true, cleanable: true },
        ],
      },
      {
        common_dir: '/repos/palm-device/.git',
        primary_path: '/repos/palm-device',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/repos/palm-device', branch: 'main', branch_drifted: false, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/repos/palm-device', is_primary: true, branch: 'main', lifecycle: 'clean' },
          { path: '/Users/dev/.local/share/kode/worktrees/palm/active-wt', is_primary: false, branch: 'feat/active', base_branch: 'main', lifecycle: 'active', ahead_of_base: 1, cleanable: false },
        ],
      },
      {
        common_dir: '/Users/dev/.local/share/kode/git-store.git',
        primary_path: '/Users/dev/.local/share/kode/git-store.git',
        default_branch: 'main',
        expected_branch: 'main',
        primary: { path: '/Users/dev/.local/share/kode/git-store.git', branch: null, branch_drifted: true, unsynced_merged_count: 0 },
        counts: { total: 1, cleanable: 0, prunable: 0 },
        worktrees: [
          { path: '/Users/dev/.local/share/kode/git-store.git', is_primary: true, branch: null, lifecycle: 'clean' },
          { path: '/Users/dev/.local/share/kode/internal-wt', is_primary: false, branch: 'internal/sync', base_branch: 'main', lifecycle: 'active' },
        ],
      },
    ],
  }
  const hostsPayload = {
    current: 'local',
    hosts: [{
      id: 'local',
      name: '此计算机',
      workspaces: [
        { id: 'ws-kode', title: 'kode', path: '/repos/kode' },
        { id: 'ws-palm', title: 'palm-device', path: '/repos/palm-device' },
      ],
      sessions: [],
    }],
  }
  let workspaceItems = [
    { workspaceId: 'ws-kode', title: 'kode', path: '/repos/kode', sessionIds: [] },
    { workspaceId: 'ws-palm', title: 'palm-device', path: '/repos/palm-device', sessionIds: [] },
  ]
  const wsList = { subscribe: () => () => {}, getSnapshot: () => ({ phase: 'ready', items: workspaceItems }) }
  const workspacesSvc = {
    list: wsList,
    create: async ({ path }) => {
      const ws = { workspaceId: `ws-created-${createdWorkspaces.length + 1}`, path }
      createdWorkspaces.push(ws)
      return ws
    },
    rename: async (workspaceId, title) => { renamedWorkspaces.push({ workspaceId, title }) },
  }
  const sessList = { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) }
  const mockDoc = {
    hidden: false,
    visibilityState: 'visible',
    documentElement: { classList: { toggle() {}, remove() {} } },
    head: { append() {} },
    body: { append() {} },
    createElement: tag => ({ tag, className: '', setAttribute() {}, remove() {}, style: {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  let mod
  vm.runInNewContext(clientSource, {
    window: { __ModuleLoader__: { load: m => { mod = m } }, location: { href: 'http://localhost/', origin: 'http://localhost' }, addEventListener() {}, removeEventListener() {}, dispatchEvent() {}, matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) },
    document: mockDoc,
    CustomEvent: class CustomEvent { constructor(t) { this.type = t } },
    globalThis: { requestAnimationFrame: fn => fn() },
    requestAnimationFrame: fn => fn(),
    localStorage: { getItem: () => '0', setItem() {}, removeItem() {} },
    crypto: { randomUUID: (() => { let n = 0; return () => `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}` })() },
    fetch: async (url, init) => {
      const target = String(url)
      if (target.startsWith('/api/kode/worktrees/ledger')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(ledgerPayload), json: async () => ledgerPayload }
      }
      if (target.startsWith('/api/kode/worktrees/action')) {
        return { ok: true, status: 200, text: async () => JSON.stringify(cleanupResponse), json: async () => cleanupResponse }
      }
      if (target.startsWith('/api/kode/worktrees?workspaceId=')) {
        const wsId = new URL(target, 'http://localhost').searchParams.get('workspaceId')
        inspectedIds.push(wsId)
        const info = {
          repository: wsId === 'ws-palm' ? '/repos/palm-device' : '/repos/kode',
          commit: 'abcdef1234567890',
          branch: 'main',
          branches: [{ ref: 'refs/heads/main', name: 'main', commit: 'abcdef1234567890' }],
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(info), json: async () => info }
      }
      if (target === '/api/kode/worktrees' && init?.method === 'POST') {
        const body = JSON.parse(init.body)
        createdRequests.push(body)
        const res = {
          path: `/Users/dev/.local/share/kode/worktrees/${body.workspaceId === 'ws-palm' ? 'palm-device' : 'kode'}/wt-new`,
          branch: body.branch || 'kode/wt-new',
        }
        return { ok: true, status: 200, text: async () => JSON.stringify(res), json: async () => res }
      }
      if (target.startsWith('/api/kode/project-hosts')) return { ok: true, status: 200, text: async () => JSON.stringify(hostsPayload), json: async () => hostsPayload }
      if (target.startsWith('/api/kode/bots')) return { ok: true, status: 200, text: async () => '{"bots":[]}', json: async () => ({ bots: [] }) }
      return { ok: true, status: 200, text: async () => '{}', json: async () => ({}) }
    },
    URL, URLSearchParams, AbortController, AbortSignal,
    setTimeout: () => ({ unref() {} }), clearTimeout() {}, setInterval: () => 0, clearInterval() {}, console,
  })

  const slotsMap = new Map([['sidebar.workspaces', [{ options: { name: 'sidebar.workspaces', id: 'native' }, store: true, component: () => 'native-tree' }]]])
  const slotsApi = {
    inject: (_s, fn) => { const r = fn(); if (r?.[Symbol.iterator]) for (const _ of r) {} },
    register: (options, component) => {
      const list = slotsMap.get(options.name) ?? []
      list.push({ options, component })
      slotsMap.set(options.name, list)
      return () => {}
    },
    entries: name => slotsMap.get(name) ?? [],
    subscribe: () => () => {},
  }
  const getSvc = key => {
    if (key === 'workspaces') return workspacesSvc
    if (key === 'uiWorkspace') return { openWorkspace: async id => { openedWorkspaces.push(id) }, openSession: async () => {} }
    return undefined
  }
  mod.factory(id => id === 'react' ? react : id === 'react-dom' ? { createPortal: c => c } : new Proxy({}, { get: (_, k) => String(k) })).apply({
    slots: slotsApi,
    sessions: { list: sessList },
    provide() {},
    effect() {},
    get: getSvc,
    inject: (deps, fn) => {
      if (deps.includes('layout')) {
        fn({ slots: slotsApi, sessions: { list: sessList }, layout: { selectPanel: key => { selectedPanel = key } }, get: getSvc, effect() {} })
      }
    },
  })

  const browserComp = slotsMap.get('sidebar.workspaces')[0].component
  const mainPageComp = slotsMap.get('main').find(e => e.options.key === 'kode-worktrees').component
  const browserProps = {
    wide: true,
    useSessions: sel => sel({ ids: [], byId: {}, projectionsBySession: {}, phase: 'ready' }),
    useWorkspaces: sel => sel({ items: wsList.getSnapshot().items, archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
    useStore: sel => sel({ archivedFilter: 'default', groupExpansion: {}, sessionOrderByAccount: {} }),
    open() {}, renderSlot: () => null,
    startSession() {}, renameWorkspace() {}, deleteWorkspace() {}, insertWorkspaceBefore() {}, unarchiveSession() {},
  }

  let sidebarTree = expand(h(browserComp, browserProps), 'sb')
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')

  // 1. Clicking sidebar "+" opens WorktreeForm directly (not just selectPanel('kode-worktrees'))
  const wtSectionBefore = collectNodes(sidebarTree, n => n.type === 'section' && n.props?.['data-kode-section-key'] === 'worktrees')[0]
  const plusBtn = collectNodes(wtSectionBefore, n => n.type === 'button' && n.props?.className?.includes?.('kode-worktrees-create-btn'))[0]
  assert.ok(plusBtn, 'sidebar + create button rendered')
  assert.equal(plusBtn.props['aria-label'], '新建 Worktree')
  assert.equal(collectNodes(wtSectionBefore, n => n.type === 'Modal').length, 0, 'WorktreeForm modal is not mounted until clicked')
  plusBtn.props.onClick({ stopPropagation() {} })
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  assert.equal(selectedPanel, null, 'clicking sidebar + opens create modal instead of only switching panel')
  const sidebarModal = collectNodes(sidebarTree, n => n.type === 'Modal' && n.props?.open === true)[0]
  assert.ok(sidebarModal, 'WorktreeForm modal opened from sidebar +')
  assert.equal(sidebarModal.props.title, '在 worktree 中新建会话')
  const repoSelect = collectNodes(sidebarModal, n => n.type === 'select' && n.props?.['aria-label'] === '所属项目')[0]
  assert.ok(repoSelect, 'multi-repo selector rendered inside WorktreeForm')
  const optionValues = collectNodes(repoSelect, n => n.type === 'option').map(o => o.props.value)
  assert.deepEqual(optionValues, ['ws-kode', 'ws-palm'], 'internal bare store is excluded from create repo selector')
  assert.equal(inspectedIds.at(-1), 'ws-kode')

  // Switching repo in selector re-inspects the newly chosen repo and submits against it
  repoSelect.props.onChange({ target: { value: 'ws-palm' } })
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  assert.equal(inspectedIds.at(-1), 'ws-palm')
  const submitBtn = collectNodes(sidebarTree, n => n.type === 'Button' && visibleText(n).trim() === '创建并进入')[0]
  assert.ok(submitBtn && !submitBtn.props.disabled)
  await submitBtn.props.onClick()
  await flush()
  assert.equal(createdRequests.at(-1)?.workspaceId, 'ws-palm')
  assert.deepEqual(renamedWorkspaces.at(-1), { workspaceId: 'ws-created-1', title: 'palm-device · kode/wt-new' })
  assert.equal(openedWorkspaces.at(-1), 'ws-created-1')
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  assert.equal(collectNodes(sidebarTree, n => n.type === 'Modal' && n.props?.open === true).length, 0, 'modal closes after creation')

  // 2. Sidebar global cleanup surfaces skipped broken repository with path + reason even when healthy worktrees were removed
  cleanupResponse = {
    removed: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt' }],
    pruned: [],
    skipped: [{ repo_path: '/broken/corrupt-repo', reason: 'invalid_path', message: 'InvalidPath: bad symlink' }],
  }
  const cleanAllBtn = collectNodes(sidebarTree, n => n.type === 'button' && n.props?.className?.includes?.('kode-worktrees-clean-btn'))[0]
  assert.ok(cleanAllBtn)
  await cleanAllBtn.props.onClick({ stopPropagation() {} })
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  let fb = collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback')[0]
  assert.ok(fb, 'inline feedback rendered for global cleanup with skipped broken repo')
  assert.match(visibleText(fb), /已清理 1 个已同步或失效的工作树/)
  assert.match(visibleText(fb), /\/broken\/corrupt-repo（仓库异常：InvalidPath: bad symlink）/)

  // Mixed skips (ignored_files + broken repo) preserve both repo error and ignored-files guidance
  cleanupResponse = {
    removed: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt' }],
    pruned: [],
    skipped: [
      { path: '/Users/dev/.local/share/kode/worktrees/kode/ignored-wt', reason: 'ignored_files' },
      { path: '/Users/dev/.local/share/kode/git-store.git', reason: 'repo_invalid: InvalidPath' },
    ],
  }
  await cleanAllBtn.props.onClick({ stopPropagation() {} })
  await flush()
  sidebarTree = expand(h(browserComp, browserProps), 'sb')
  fb = collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback')[0]
  assert.ok(fb)
  assert.match(visibleText(fb), /含未追踪或被忽略的文件 1 个/)
  assert.match(visibleText(fb), /~\/\.local\/share\/kode\/git-store\.git（仓库异常：InvalidPath）/)
  assert.match(visibleText(fb), /含 1 个被忽略文件拦下的工作树，可在管理页确认强制清理/)

  // 3. Management page top toolbar has global 新建 Worktree button, bare store has clear semantics, and batch cleanup surfaces skipped broken repos
  let pageTree = expand(h(mainPageComp, {}), 'page')
  await flush()
  pageTree = expand(h(mainPageComp, {}), 'page')
  const pageText = visibleText(pageTree)
  assert.match(pageText, /主目录状态 \(0\)/, 'internal bare store is not counted as primary branch drift')
  const bareCard = collectNodes(pageTree, n => n.type === 'section' && String(n.props?.className ?? '').includes('kode-wt-repo-card') && visibleText(n).includes('git-store.git'))[0]
  assert.ok(bareCard, 'internal bare store remains visible on management page')
  assert.match(visibleText(bareCard), /内部 Bare 仓库/)
  assert.doesNotMatch(visibleText(bareCard), /主目录偏离|同步主目录/, 'internal bare store does not offer invalid primary-branch sync')

  const toolbarCreateBtn = collectNodes(pageTree, n => n.type === 'Button' && String(n.props?.className ?? '').includes('kode-wt-toolbar-create-btn'))[0]
  assert.ok(toolbarCreateBtn, 'management page top toolbar renders global 新建 Worktree button')
  assert.equal(toolbarCreateBtn.props.disabled, false)
  assert.match(visibleText(toolbarCreateBtn), /新建 Worktree/)
  toolbarCreateBtn.props.onClick()
  pageTree = expand(h(mainPageComp, {}), 'page')
  await flush()
  pageTree = expand(h(mainPageComp, {}), 'page')
  const pageModal = collectNodes(pageTree, n => n.type === 'Modal' && n.props?.open === true)[0]
  assert.ok(pageModal, 'toolbar create button opens WorktreeForm')
  assert.ok(collectNodes(pageModal, n => n.type === 'select' && n.props?.['aria-label'] === '所属项目').length === 1)

  // Management page batch cleanup surfaces skipped broken repo cleanly without false ForceCleanupBar
  cleanupResponse = {
    removed: [{ path: '/Users/dev/.local/share/kode/worktrees/kode/done-wt' }],
    pruned: [],
    skipped: [{ repo_path: '/broken/corrupt-repo', reason: 'invalid_repo', message: 'InvalidPath' }],
  }
  const batchCleanBtn = collectNodes(pageTree, n => n.type === 'Button' && /^一键清理 \(\d+\)$/.test(visibleText(n).trim()))[0]
  assert.ok(batchCleanBtn)
  await batchCleanBtn.props.onClick()
  await flush()
  pageTree = expand(h(mainPageComp, {}), 'page')
  const noticeNode = collectNodes(pageTree, n => n.props?.role === 'status' && String(n.props?.className ?? '').includes('kode-memory-notice'))[0]
  assert.ok(noticeNode, 'batch cleanup notice rendered')
  assert.match(visibleText(noticeNode), /已清理 1 个已同步或失效的工作树；跳过 1 个：\/broken\/corrupt-repo（仓库异常：InvalidPath）/)
  assert.doesNotMatch(visibleText(pageTree), /确认强制清理？/)

  // 4. Sidebar "+" gracefully falls back to management page + warning feedback when no creatable projects exist
  workspaceItems = []
  hostsPayload.hosts[0].workspaces = []
  sidebarTree = expand(h(browserComp, {
    ...browserProps,
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
  }), 'sb')
  const emptyPlusBtn = collectNodes(sidebarTree, n => n.type === 'button' && n.props?.className?.includes?.('kode-worktrees-create-btn'))[0]
  emptyPlusBtn.props.onClick({ stopPropagation() {} })
  sidebarTree = expand(h(browserComp, {
    ...browserProps,
    useWorkspaces: sel => sel({ items: [], archivedSessionIds: [], pinnedSessionIds: [], phase: 'ready', state: 'idle' }),
  }), 'sb')
  assert.equal(selectedPanel, 'kode-worktrees', 'falls back to opening management page when no projects exist')
  const emptyFb = collectNodes(sidebarTree, n => n.props?.className === 'kode-wt-sidebar-feedback')[0]
  assert.ok(emptyFb)
  assert.match(visibleText(emptyFb), /当前暂无可创建 Worktree 的项目/)
})
