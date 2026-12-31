import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()

const flush = () => new Promise(resolve => setImmediate(resolve))

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

function findAll(node, pred, out = []) {
  if (node == null || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

function findOne(node, pred) {
  return findAll(node, pred)[0]
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return (node.children ?? []).map(textOf).join('')
}

function makeStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    getItem(key) { return data.has(key) ? data.get(key) : null },
    setItem(key, value) { data.set(String(key), String(value)) },
    removeItem(key) { data.delete(String(key)) },
    clear() { data.clear() },
    snapshot() { return Object.fromEntries(data.entries()) },
  }
}

/**
 * Mounts the real @kode/dsh client bundle inside a lightweight React hooks + slots harness
 * so TapdSection, BotSessionBoardSection, useTapdMetadata, useRowDismissal, SessionPanelRow,
 * PanelList, and installSessionPanel run end-to-end without a browser.
 */
function createHarness({ transport = null, fetch: customFetch = null, preSlots = [], localStorage: storage = undefined, localStorageThrows = false, activeLocale = '' } = {}) {
  const timers = []
  const timeouts = []
  const docListeners = new Set()
  const winListeners = new Map()
  const registry = []
  const slotListeners = new Map()
  const disposers = []
  let now = 1_000_000

  const doc = {
    visibilityState: 'visible',
    hidden: false,
    documentElement: { classList: { toggle() {}, remove() {} } },
    body: { append() {} },
    head: { append() {} },
    createElement: () => ({ setAttribute() {}, remove() {}, textContent: '' }),
    addEventListener(type, fn) { if (type === 'visibilitychange') docListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'visibilitychange') docListeners.delete(fn) },
  }

  // Stateful React hooks per mounted root component.
  let activeRoot = null
  const hooks = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => {
      const flat = children.flat()
      return {
        type,
        props: typeof type === 'function' ? { ...(props ?? {}), children: flat.length <= 1 ? flat[0] : flat } : (props ?? {}),
        children: flat,
      }
    },
    useState(initial) {
      const r = activeRoot
      const idx = r.cursor++
      if (!(idx in r.states)) r.states[idx] = typeof initial === 'function' ? initial() : initial
      const setState = value => {
        r.states[idx] = typeof value === 'function' ? value(r.states[idx]) : value
      }
      return [r.states[idx], setState]
    },
    useRef(initial) {
      const r = activeRoot
      const idx = r.cursor++
      if (!(idx in r.refs)) r.refs[idx] = { current: initial }
      return r.refs[idx]
    },
    useMemo(fn) { return fn() },
    useCallback(fn) { return fn },
    useEffect(fn, deps) {
      const r = activeRoot
      const idx = r.cursor++
      const prev = r.effects[idx]
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps[i]))
      if (changed) {
        r.pendingEffects.push({ idx, fn, deps, prevCleanup: prev?.cleanup })
      }
    },
    useSyncExternalStore(subscribe, getSnapshot) {
      const r = activeRoot
      const idx = r.cursor++
      if (!r.subscriptions[idx]) {
        const unsub = subscribe(() => { r.externalNotified++ })
        r.subscriptions[idx] = typeof unsub === 'function' ? unsub : () => {}
      }
      return getSnapshot()
    },
  }

  const primitives = new Proxy({}, {
    get(_target, key) {
      if (key === 'Tooltip') return ({ label, children }) => ({ type: 'Tooltip', props: { label }, children: Array.isArray(children) ? children : [children] })
      return String(key)
    },
  })

  let plugin
  const origDateNow = Date.now
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    Date: Object.assign(function (...args) { return new Date(...args) }, { now: () => now, parse: Date.parse, UTC: Date.UTC }),
    setInterval(fn, ms) {
      const handle = { fn, ms, live: true }
      timers.push(handle)
      return handle
    },
    clearInterval(handle) { if (handle) handle.live = false },
    setTimeout(fn, ms) {
      const handle = { fn, ms, live: true }
      timeouts.push(handle)
      return handle
    },
    clearTimeout(handle) { if (handle) handle.live = false },
    requestAnimationFrame(fn) { fn() },
    document: doc,
    window: {
      addEventListener(type, fn) {
        const set = winListeners.get(type) ?? new Set()
        winListeners.set(type, set)
        set.add(fn)
      },
      removeEventListener(type, fn) { winListeners.get(type)?.delete(fn) },
      __ModuleLoader__: {
        load(def) {
          plugin = def.factory(name => name === 'react' ? hooks : primitives)
        },
      },
    },
    fetch: customFetch ?? (async () => response(200, { rows: [] })),
  }
  sandbox.globalThis = sandbox
  if (localStorageThrows) {
    const throwStorage = () => { throw new Error('SecurityError: storage unavailable') }
    Object.defineProperty(sandbox, 'localStorage', { configurable: true, get: throwStorage })
    Object.defineProperty(sandbox.window, 'localStorage', { configurable: true, get: throwStorage })
  } else if (storage !== undefined) {
    sandbox.localStorage = storage
    sandbox.window.localStorage = storage
  }

  vm.runInNewContext(source, sandbox)

  const slots = {
    entries(name) { return registry.filter(row => row.options.name === name) },
    subscribe(name, fn) {
      const set = slotListeners.get(name) ?? new Set()
      slotListeners.set(name, set)
      set.add(fn)
      return () => set.delete(fn)
    },
    inject(_name, callback) {
      const res = callback()
      if (res?.next) { for (const _ of res) {} }
      if (typeof res === 'function') disposers.push(res)
    },
    register(options, component) {
      const entry = { options, component }
      registry.push(entry)
      for (const fn of slotListeners.get(options.name) ?? []) fn()
      return () => {
        const i = registry.indexOf(entry)
        if (i >= 0) registry.splice(i, 1)
      }
    },
  }

  for (const pre of preSlots) slots.register(pre.options, pre.component)

  const localeDicts = new Map()
  const localeService = activeLocale
    ? {
      register(ns, id, dict) {
        let byLang = localeDicts.get(ns)
        if (!byLang) { byLang = new Map(); localeDicts.set(ns, byLang) }
        byLang.set(id, dict)
        return () => byLang.delete(id)
      },
      bind(ns) {
        return (key, params) => {
          const dict = localeDicts.get(ns)?.get(activeLocale)
          const template = (dict && Object.hasOwn(dict, key)) ? dict[key] : key
          return params ? template.replace(/\{(\w+)\}/g, (m, name) => name in params ? String(params[name]) : m) : template
        }
      },
      getSnapshot: () => ({ active: activeLocale, revision: 1 }),
      subscribe: () => () => {},
    }
    : undefined

  let sessionStatusesMap = new Map()
  const sessionStatusListeners = new Set()
  const sessionStatusStore = {
    subscribe(fn) {
      sessionStatusListeners.add(fn)
      return () => sessionStatusListeners.delete(fn)
    },
    getSnapshot: () => sessionStatusesMap,
  }
  let sessionCatalogSnapshot = { byId: {} }
  const sessionCatalogListeners = new Set()
  const sessionCatalogStore = {
    subscribe(fn) {
      sessionCatalogListeners.add(fn)
      return () => sessionCatalogListeners.delete(fn)
    },
    getSnapshot: () => sessionCatalogSnapshot,
  }

  const ctx = {
    kodeTransport: transport,
    locale: localeService,
    uiSession: { sessionStatus: sessionStatusStore },
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    slots,
    sessions: { list: sessionCatalogStore },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    inject(names, callback) {
      if (names.includes('kodeTransport') && !transport) return
      if (names.includes('locale') && !localeService) return
      callback(ctx)
    },
    effect(callback) {
      const res = callback()
      if (typeof res === 'function') disposers.push(res)
    },
  }
  plugin.apply(ctx)

  function expandNode(node, rootMap, path = '0') {
    if (node == null || typeof node !== 'object') return node
    if (Array.isArray(node)) return node.map((c, i) => expandNode(c, rootMap, `${path}.${i}`))
    if (typeof node.type === 'function') {
      const key = `${path}:${node.type.name || 'fn'}:${node.props?.key ?? ''}`
      let inst = rootMap.get(key)
      if (!inst) {
        inst = { cursor: 0, states: [], refs: [], effects: [], subscriptions: [], pendingEffects: [], externalNotified: 0 }
        rootMap.set(key, inst)
      }
      const prev = activeRoot
      activeRoot = inst
      inst.cursor = 0
      inst.pendingEffects = []
      const rendered = node.type(node.props)
      activeRoot = prev
      for (const eff of inst.pendingEffects) {
        eff.prevCleanup?.()
        inst.effects[eff.idx] = { deps: eff.deps, cleanup: eff.fn() }
      }
      return expandNode(rendered, rootMap, key)
    }
    return { ...node, children: (node.children ?? []).map((c, i) => expandNode(c, rootMap, `${path}.${i}`)) }
  }

  function mount(Component, initialProps) {
    const rootMap = new Map()
    let currentProps = initialProps
    const render = (nextProps = currentProps) => {
      currentProps = nextProps
      return expandNode({ type: Component, props: currentProps, children: [] }, rootMap, 'root')
    }
    render.unmount = () => {
      for (const inst of rootMap.values()) {
        for (const eff of inst.effects) eff?.cleanup?.()
        for (const unsub of inst.subscriptions) unsub?.()
      }
      rootMap.clear()
    }
    return render
  }

  return {
    slots,
    registry,
    doc,
    timers,
    timeouts,
    docListeners,
    disposers,
    liveTimers: () => timers.filter(t => t.live),
    liveTimeouts: () => timeouts.filter(t => t.live),
    tickInterval(ms) {
      now += ms
      for (const t of [...timers]) if (t.live && t.ms <= ms) t.fn()
    },
    flushTimeouts() {
      for (const t of [...timeouts]) {
        if (t.live) {
          t.live = false
          t.fn()
        }
      }
    },
    showDoc() {
      doc.visibilityState = 'visible'
      for (const fn of docListeners) fn()
    },
    dispatchWindowEvent(type, event = {}) {
      for (const fn of winListeners.get(type) ?? []) fn(event)
    },
    setSessionStatuses(nextMap) {
      sessionStatusesMap = nextMap instanceof Map ? nextMap : new Map(Object.entries(nextMap ?? {}))
      for (const fn of sessionStatusListeners) fn()
    },
    setSessionCatalog(nextById) {
      sessionCatalogSnapshot = { byId: nextById ?? {} }
      for (const fn of sessionCatalogListeners) fn()
    },
    entryById: id => registry.find(row => row.options.id === id),
    mount,
    restore() { Date.now = origDateNow },
  }
}

function makeTransport(initialHost = 'local', handler = async () => response(200, { rows: [] })) {
  const listeners = new Set()
  const state = { current: initialHost, switching: false }
  return {
    get current() { return state.current },
    set current(value) { state.current = value },
    get switching() { return state.switching },
    set switching(value) { state.switching = value },
    getSnapshot() { return { current: state.current, switching: state.switching } },
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit() { for (const fn of listeners) fn() },
    fetch: (url, init, host) => {
      if (!String(url).startsWith('/api/kode/tapd-')) return Promise.resolve(response(200, {}))
      return handler(url, init, host)
    },
    path: url => url,
  }
}

test('registers kode-tapd-links slot at order 60 and silences legacy palm-tapd-links regardless of load order', () => {
  let legacyPreCalls = 0
  let legacyPostCalls = 0
  let activityCalls = 0
  let buildCalls = 0

  // Case 1: legacy palm-tapd-links registered BEFORE @kode/dsh loads.
  const pre = createHarness({
    preSlots: [
      { options: { name: 'conversation.session.panel.section', id: 'palm-device-activity', order: 50 }, component: () => { activityCalls++; return 'device-activity' } },
      { options: { name: 'conversation.session.panel.section', id: 'palm-build-host', order: 55 }, component: () => { buildCalls++; return 'build-host' } },
      { options: { name: 'conversation.session.panel.section', id: 'palm-tapd-links', order: 60 }, component: () => { legacyPreCalls++; return 'legacy-tapd' } },
    ],
  })
  const kodeEntry = pre.entryById('kode-tapd-links')
  assert.ok(kodeEntry, 'kode-tapd-links slot is registered')
  assert.equal(kodeEntry.options.order, 60)
  assert.equal(kodeEntry.options.label(), 'TAPD')
  assert.equal(pre.entryById('palm-tapd-links').component({}), null)
  assert.equal(legacyPreCalls, 0, 'legacy TapdSection never mounts or starts polling')
  assert.equal(pre.entryById('palm-device-activity').component({}), 'device-activity')
  assert.equal(pre.entryById('palm-build-host').component({}), 'build-host')
  assert.equal(activityCalls, 1)
  assert.equal(buildCalls, 1)

  // Case 2: legacy palm-tapd-links registered AFTER @kode/dsh loads.
  const post = createHarness()
  post.slots.register({ name: 'conversation.session.panel.section', id: 'palm-tapd-links', order: 60 }, () => { legacyPostCalls++; return 'legacy-tapd' })
  assert.equal(post.entryById('palm-tapd-links').component({}), null)
  assert.equal(legacyPostCalls, 0, 'late-loaded legacy TapdSection is also silenced immediately')
})

test('renders kodeTapdLinks in shared flat partner-board list, recognizes /bugtrace/bugs/view?bug_id=, filters unsafe URLs and reuses PanelList 2x+5 folding', async () => {
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component
  const folds = []
  const bugtraceUrl = 'https://tapd.woa.com/70139249/bugtrace/bugs/view?bug_id=1170139249001001234'
  const storyFeUrl = 'https://tapd.woa.com/tapd_fe/70139249/prong/stories/view/1170139249001002222'
  const taskViewUrl = 'https://tapd.cn/123/task_view?id=9988'
  const bugViewUrl = 'https://www.tapd.cn/123/bug_view?id=789'
  const bugDetailUrl1 = 'https://tapd.cn/123/bug/detail/101'
  const bugDetailUrl2 = 'https://tapd.cn/123/bug/detail/102'

  const links = [
    { url: 'javascript:alert(1)', title: 'bad', devices: [] },
    { url: 'https://user:pass@tapd.cn/123/bug/detail/1', title: 'creds', devices: [] },
    { url: 'https://evil.example/123/bug/detail/2', title: 'wrong host', devices: [] },
    { url: bugViewUrl, devices: [] },
    { url: bugDetailUrl1, devices: [] },
    { url: taskViewUrl, devices: [] },
    { url: storyFeUrl, devices: [] },
    { url: bugDetailUrl2, devices: [] },
    { url: bugtraceUrl, devices: [] },
  ]
  const props = {
    sessionId: 'sess-1',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: (name, p) => (folds.push(p), { type: name, props: p, children: [] }),
  }
  const draw = h.mount(TapdSection, props)
  let tree = draw()
  await flush()

  // Reuses shared partner-board flat structure with zero colored group boxes.
  assert.equal(tree.props.className, 'kode-session-bot-board')
  assert.equal(findAll(tree, n => n.props && 'data-tapd-group' in n.props).length, 0, 'no colored group containers')
  assert.equal(findAll(tree, n => /\bkode-tapd-group\b/.test(n.props?.className ?? '')).length, 0)
  const listWrap = findOne(tree, n => n.props?.className === 'kode-session-bot-list')
  assert.ok(listWrap, 'renders flat rows inside shared .kode-session-bot-list')

  // Newest first, folding past visibleLimit=3 via PanelList.
  const anchors = findAll(listWrap, n => n.type === 'a')
  assert.equal(anchors.length, 3, 'flat list folds past 3 items')
  assert.equal(anchors[0].props.href, bugtraceUrl)
  assert.equal(textOf(anchors[0]), '缺陷 #1170139249001001234')
  assert.equal(anchors[0].props['aria-label'], '缺陷 #1170139249001001234')
  // Bug icon is inline SVG inside .kode-tapd-symbol.
  const bugSymbol = findOne(anchors[0], n => n.props?.className === 'kode-tapd-symbol')
  assert.equal(findOne(bugSymbol, n => n.type === 'svg')?.type, 'svg')
  assert.equal(anchors[1].props.href, bugDetailUrl2)
  assert.equal(anchors[2].props.href, storyFeUrl)
  assert.equal(textOf(anchors[2]), '需求 #1170139249001002222')

  assert.equal(folds.at(-1).label, '显示另外 3 项')
  folds.at(-1).onToggle()
  tree = draw()
  const expandedAnchors = findAll(tree, n => n.type === 'a')
  assert.equal(expandedAnchors.length, 6)
  assert.deepEqual(expandedAnchors.map(a => textOf(a)), [
    '缺陷 #1170139249001001234',
    '缺陷 #102',
    '需求 #1170139249001002222',
    '任务 #9988',
    '缺陷 #101',
    '缺陷 #789',
  ])
  assert.equal(folds.at(-1).label, '收起')

  draw.unmount()
  h.restore()
})

test('reuses PanelList 2x+5 progressive expansion and early collapse on flat TAPD list', async () => {
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component
  const folds = []
  const links = Array.from({ length: 16 }, (_, idx) => {
    const kind = ['task', 'bug', 'story'][idx % 3]
    return { url: `https://tapd.cn/123/${kind}/detail/${idx + 1}`, title: `单据 ${idx + 1}`, devices: [] }
  })
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-fold-2x5',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: (name, p) => (folds.push(p), { type: name, props: p, children: [] }),
  })
  let tree = draw()
  await flush()

  const collapseBtn = root => findOne(root, n => n.type === 'button' && n.props?.className === 'kode-panel-fold-collapse')
  assert.equal(findAll(tree, n => n.type === 'a').length, 3)
  assert.equal(folds.at(-1).label, '显示另外 5 项')
  assert.equal(collapseBtn(tree), undefined)

  // Step 1: 3 -> 8 with early collapse button.
  folds.at(-1).onToggle()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'a').length, 8)
  assert.equal(folds.at(-1).label, '显示另外 5 项')
  assert.ok(collapseBtn(tree), 'early collapse button appears after first +5 step')

  // Step 2: 8 -> 13 with "展开全部剩余 3 项" + early collapse button.
  folds.at(-1).onToggle()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'a').length, 13)
  assert.equal(folds.at(-1).label, '展开全部剩余 3 项')
  assert.ok(collapseBtn(tree), 'early collapse button remains available before full expansion')

  // Early collapse returns immediately to 3 rows.
  collapseBtn(tree).props.onClick()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'a').length, 3)
  assert.equal(folds.at(-1).label, '显示另外 5 项')

  // Expand all the way: 3 -> 8 -> 13 -> 16.
  folds.at(-1).onToggle()
  tree = draw()
  folds.at(-1).onToggle()
  tree = draw()
  folds.at(-1).onToggle()
  tree = draw()
  assert.equal(findAll(tree, n => n.type === 'a').length, 16)
  assert.equal(folds.at(-1).label, '收起')
  assert.equal(collapseBtn(tree), undefined)

  draw.unmount()
  h.restore()
})

test('strips markdown decorators and placeholders, and immediately overrides with real metadata title', async () => {
  const bugUrl = 'https://tapd.woa.com/70139249/bugtrace/bugs/view?bug_id=556677'
  const storyUrl = 'https://tapd.cn/123/story/detail/456'
  const taskUrl = 'https://tapd.cn/123/task/detail/789'
  let resolveMeta
  const transport = makeTransport('local', () => new Promise(resolve => { resolveMeta = resolve }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const links = [
    { url: taskUrl, title: '`修复 **构建** 脚本`', status: 'developing', devices: [] },
    { url: storyUrl, title: '查看', devices: [] },
    { url: bugUrl, title: '`TAPD #556677`', devices: [] },
  ]
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-md',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })

  // Before metadata returns: placeholders fall back consistently; markdown decorators stripped from real title.
  // Ordered newest first in the flat list: bug -> story -> task.
  let anchors = findAll(draw(), n => n.type === 'a')
  assert.deepEqual(anchors.map(a => textOf(a)), ['缺陷 #556677', '需求 #456', '修复 构建 脚本'])

  // Metadata returns real titles for placeholders, and an empty/placeholder title for taskUrl (must not erase real title).
  resolveMeta(response(200, {
    rows: [
      { url: bugUrl, title: '登录态过期偶发白屏', status: '已解决' },
      { url: storyUrl, title: '资料卡 TAPD 状态对齐', status: '已实现' },
      { url: taskUrl, title: 'TAPD #789', status: '   ' },
      { url: 'https://tapd.cn/123/story/detail/999', title: '不在此会话' },
    ],
  }))
  await flush()

  anchors = findAll(draw(), n => n.type === 'a')
  assert.equal(anchors.length, 3, 'unknown metadata URLs are never injected')
  assert.deepEqual(
    anchors.map(a => [textOf(a), a.props['aria-label']]),
    [
      ['登录态过期偶发白屏', '缺陷，登录态过期偶发白屏，已解决'],
      ['资料卡 TAPD 状态对齐', '需求，资料卡 TAPD 状态对齐，已实现'],
      ['修复 构建 脚本', '任务，修复 构建 脚本，开发中'],
    ],
  )

  draw.unmount()
  h.restore()
})

test('maps Chinese v_status and English workflow statuses to expected tones, preserves unknown custom status, and filters deferred tickets', async () => {
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const cases = [
    ['已上线', '已上线', 'closed'],
    ['已实现', '已实现', 'verify'],
    ['已发布', '已发布', 'closed'],
    ['已完成', '已完成', 'closed'],
    ['已关闭', '已关闭', 'closed'],
    ['已解决', '已解决', 'verify'],
    ['开发中', '开发中', 'pending'],
    ['处理中', '处理中', 'pending'],
    ['待处理', '待处理', 'pending'],
    ['挂起', '挂起', 'closed'],
    ['已拒绝', '已拒绝', 'closed'],
    ['重新打开', '重新打开', 'pending'],
    ['resolved', '已解决', 'verify'],
    ['closed', '已关闭', 'closed'],
    ['done', '已完成', 'closed'],
    ['new', '新建', 'pending'],
    ['in_progress', '处理中', 'pending'],
    ['reopened', '重新打开', 'pending'],
    ['rejected', '已拒绝', 'closed'],
    ['suspended', '挂起', 'closed'],
    ['自定义流转中', '自定义流转中', 'custom'],
  ]

  for (const [rawStatus, expectedLabel, expectedTone] of cases) {
    const draw = h.mount(TapdSection, {
      sessionId: `s-${rawStatus}`,
      useProjection: key => key === 'kodeTapdLinks'
        ? [{ url: 'https://tapd.cn/123/story/detail/10', title: '单据', status: rawStatus, devices: [] }]
        : undefined,
      renderFactorySlot: () => null,
    })
    const tree = draw()
    const badge = findOne(tree, n => n.props && 'data-ticket-tone' in n.props)
    const link = findOne(tree, n => n.type === 'a')
    assert.equal(badge?.props?.['data-ticket-tone'], expectedTone, `status "${rawStatus}" tone`)
    assert.equal(link?.props?.['aria-label'], `需求，单据，${expectedLabel}`, `status "${rawStatus}" label`)
    draw.unmount()
  }

  // Deferred tickets (postponed / deferred / 延期解决 / 延期) stay out of the live list.
  const deferredDraw = h.mount(TapdSection, {
    sessionId: 's-deferred',
    useProjection: key => key === 'kodeTapdLinks'
      ? [
        { url: 'https://tapd.cn/123/bug/detail/1', title: '延期一', status: 'postponed', devices: [] },
        { url: 'https://tapd.cn/123/bug/detail/2', title: '延期二', status: '延期解决', devices: [] },
        { url: 'https://tapd.cn/123/bug/detail/3', title: '延期三', status: '延期', devices: [] },
        { url: 'https://tapd.cn/123/bug/detail/4', title: '活跃单', status: '开发中', devices: [] },
      ]
      : undefined,
    renderFactorySlot: () => null,
  })
  const anchors = findAll(deferredDraw(), n => n.type === 'a')
  assert.deepEqual(anchors.map(a => textOf(a)), ['活跃单'])
  deferredDraw.unmount()

  // Prototype property names (__proto__, constructor, toString) never resolve Object.prototype methods/objects.
  for (const protoStatus of ['__proto__', 'constructor', 'toString']) {
    const drawProto = h.mount(TapdSection, {
      sessionId: `s-proto-${protoStatus}`,
      useProjection: key => key === 'kodeTapdLinks'
        ? [{ url: 'https://tapd.cn/123/story/detail/11', title: '安全单据', status: protoStatus, devices: [] }]
        : undefined,
      renderFactorySlot: () => null,
    })
    const tree = drawProto()
    const badge = findOne(tree, n => n.props && 'data-ticket-tone' in n.props)
    const link = findOne(tree, n => n.type === 'a')
    assert.equal(badge?.props?.['data-ticket-tone'], 'custom', `proto status "${protoStatus}" tone`)
    assert.equal(link?.props?.['aria-label'], `需求，安全单据，${protoStatus}`, `proto status "${protoStatus}" label`)
    drawProto.unmount()
  }

  h.restore()
})

test('reacts to transport host switches via useSyncExternalStore, resets stale host data and refetches for the new host', async () => {
  const calls = []
  const pendingByHost = new Map()
  const transport = makeTransport('local', (url, init, host) => {
    calls.push({ url, method: init?.method, host })
    return new Promise(resolve => {
      pendingByHost.set(host, resolve)
    })
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component
  const storyUrl = 'https://tapd.cn/123/story/detail/100'
  const props = {
    sessionId: 'sess-host',
    useProjection: key => key === 'kodeTapdLinks' ? [{ url: storyUrl, devices: [] }] : undefined,
    renderFactorySlot: () => null,
  }

  const draw = h.mount(TapdSection, props)
  draw()
  assert.deepEqual(calls, [{ url: '/api/kode/tapd-metadata?sessionId=sess-host', method: 'GET', host: 'local' }])
  pendingByHost.get('local')(response(200, { rows: [{ url: storyUrl, title: '本机标题', status: '开发中' }] }))
  await flush()
  assert.equal(textOf(findOne(draw(), n => n.type === 'a')), '本机标题')

  // Begin switching to ssh-m4: while switching=true, no request fires yet.
  transport.current = 'ssh-m4'
  transport.switching = true
  transport.emit()
  draw()
  assert.equal(calls.length, 1, 'does not fetch while transport is mid-switch')
  // Immediately drops local host metadata instead of leaking it under ssh-m4.
  assert.equal(textOf(findOne(draw(), n => n.type === 'a')), '需求 #100')

  // Switch finishes: subscribes re-render with switching=false and fetch for ssh-m4.
  transport.switching = false
  transport.emit()
  draw()
  assert.equal(calls.length, 2)
  assert.equal(calls[1].host, 'ssh-m4')

  // Resolve ssh-m4 response.
  pendingByHost.get('ssh-m4')(response(200, { rows: [{ url: storyUrl, title: '远端标题', status: '已上线' }] }))
  await flush()
  const link = findOne(draw(), n => n.type === 'a')
  assert.equal(textOf(link), '远端标题')
  assert.equal(link.props['aria-label'], '需求，远端标题，已上线')

  // Switch back to local while an ssh-m4 poll is in-flight: stale ssh-m4 reply is discarded.
  h.tickInterval(120000)
  assert.equal(calls.length, 3)
  const staleSshResolver = pendingByHost.get('ssh-m4')
  transport.current = 'local'
  transport.emit()
  draw()
  staleSshResolver(response(200, { rows: [{ url: storyUrl, title: '串台脏数据' }] }))
  await flush()
  assert.notEqual(textOf(findOne(draw(), n => n.type === 'a')), '串台脏数据')

  draw.unmount()
  h.restore()
})

test('polling respects 120s interval, visibilitychange, forces refresh=1 on statusDigest change even when complete, and prevents stale metadata from overwriting newer projection status', async () => {
  const calls = []
  let nextRows = []
  const transport = makeTransport('local', async url => {
    calls.push(url)
    return response(200, { rows: nextRows })
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component
  const storyUrl = 'https://tapd.cn/123/story/detail/1'
  const bugUrl = 'https://tapd.cn/123/bug/detail/2'

  let links = [{ url: storyUrl, devices: ['D1'] }, { url: bugUrl, status: 'new', devices: [] }]
  const makeProps = () => ({
    sessionId: 'sess-poll',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
  const baselineTimers = h.liveTimers().length
  const draw = h.mount(TapdSection, makeProps())
  draw()
  await flush()
  assert.equal(calls.length, 1, 'initial mount fetches once')
  assert.equal(calls[0], '/api/kode/tapd-metadata?sessionId=sess-poll')
  assert.equal(h.liveTimers().length, baselineTimers + 1, 'adds exactly one 120s metadata interval')

  // Reorder + unrelated devices change: no refetch.
  links = [{ url: bugUrl, status: 'new', devices: ['D2'] }, { url: storyUrl, devices: ['D1', 'D2'] }]
  draw(makeProps())
  h.flushTimeouts()
  await flush()
  assert.equal(calls.length, 1, 'reordered links or unrelated projection changes do not refetch')

  // Status digest changes -> debounced single refetch with refresh=1.
  links = [{ url: bugUrl, status: 'in_progress', devices: [] }, { url: storyUrl, devices: [] }]
  draw(makeProps())
  assert.equal(calls.length, 1, 'status digest refetch is debounced, not synchronous')
  // A second rapid status change coalesces into the same debounced fetch.
  links = [{ url: bugUrl, status: 'resolved', devices: [] }, { url: storyUrl, devices: [] }]
  draw(makeProps())
  nextRows = [
    { url: storyUrl, title: '真实需求标题', status: '开发中' },
    { url: bugUrl, title: '真实缺陷标题', status: '已解决' },
  ]
  h.flushTimeouts()
  await flush()
  assert.equal(calls.length, 2, 'rapid status changes coalesce into one debounced fetch')
  assert.equal(calls[1], '/api/kode/tapd-metadata?sessionId=sess-poll&refresh=1')

  // Re-render with resolved metadata: no loop.
  draw(makeProps())
  h.flushTimeouts()
  await flush()
  assert.equal(calls.length, 2, 'metadata state update never triggers another fetch')

  // Even when all links already have real title + status: a projection status change
  // immediately displays the new projection status (not stale cached metadata) AND triggers refresh=1!
  links = [{ url: bugUrl, title: '真实缺陷标题', status: 'closed', devices: [] }, { url: storyUrl, title: '真实需求标题', status: '延期解决', devices: [] }]
  const immediateTree = draw(makeProps())
  const immediateAnchors = findAll(immediateTree, n => n.type === 'a')
  // storyUrl became '延期解决' in projection: stale meta.status ('开发中') must NOT keep it visible,
  // and bugUrl became 'closed': stale meta.status ('已解决') must NOT override '已关闭'!
  assert.deepEqual(
    immediateAnchors.map(a => [textOf(a), a.props['aria-label']]),
    [['真实缺陷标题', '缺陷，真实缺陷标题，已关闭']],
  )
  nextRows = [
    { url: storyUrl, title: '真实需求标题', status: '延期解决' },
    { url: bugUrl, title: '真实缺陷标题', status: '已关闭' },
  ]
  h.flushTimeouts()
  await flush()
  assert.equal(calls.length, 3, 'statusDigest change triggers refresh=1 even when all rows already had title and status')
  assert.equal(calls[2], '/api/kode/tapd-metadata?sessionId=sess-poll&refresh=1')

  // 120s interval polls when visible (without refresh=1), skips when hidden, catches up on visibilitychange.
  h.tickInterval(120000)
  await flush()
  assert.equal(calls.length, 4)
  assert.equal(calls[3], '/api/kode/tapd-metadata?sessionId=sess-poll')

  h.doc.visibilityState = 'hidden'
  h.tickInterval(120000)
  await flush()
  assert.equal(calls.length, 4, 'hidden page never polls')

  h.showDoc()
  await flush()
  assert.equal(calls.length, 5, 'visibilitychange catches up after 120s')

  draw.unmount()
  assert.equal(h.liveTimers().length, baselineTimers, 'unmount clears the TAPD metadata interval')
  h.restore()
})

test('remove interaction posts to /api/kode/tapd-dismiss, supports Delete/Backspace, moves focus, and surfaces errors inline', async () => {
  const dismissCalls = []
  let answer = response(200, { removed: true })
  const transport = makeTransport('ssh-m4', async (url, init, host) => {
    if (String(url).startsWith('/api/kode/tapd-metadata')) return response(200, { rows: [] })
    dismissCalls.push({ url, init, host })
    return typeof answer === 'function' ? answer() : answer
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const links = [
    { url: 'https://tapd.cn/123/bug/detail/1', title: '单据1', devices: [] },
    { url: 'https://tapd.cn/123/bug/detail/2', title: '单据2', devices: [] },
    { url: 'https://tapd.cn/123/bug/detail/3', title: '单据3', devices: [] },
  ]
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-rm',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
  let tree = draw()
  await flush()

  const removes = root => findAll(root, n => n.props?.['data-row-part'] === 'remove')
  assert.equal(removes(tree).length, 3)
  assert.match(removes(tree)[0].props.className, /\bkode-tapd-remove\b/)
  assert.equal(removes(tree)[0].props['aria-label'], '从此会话移除 缺陷，单据3')

  // Delete key on the link triggers dismiss and shifts focus to the neighbouring row body.
  const firstLink = findAll(tree, n => n.type === 'a')[0]
  assert.equal(firstLink.props['aria-keyshortcuts'], 'Delete')
  let focused = null
  let prevented = false
  const nextRow = { matches: () => true, querySelector: sel => sel === '[data-row-part=body]' ? { focus() { focused = '单据2' } } : null }
  firstLink.props.onKeyDown({
    key: 'Delete',
    preventDefault() { prevented = true },
    currentTarget: { closest: () => ({ nextElementSibling: nextRow }) },
  })
  await flush()

  assert.equal(prevented, true)
  assert.equal(focused, '单据2')
  assert.deepEqual(
    dismissCalls.map(c => [c.url, c.init.method, JSON.parse(c.init.body), c.host]),
    [['/api/kode/tapd-dismiss', 'POST', { sessionId: 'sess-rm', url: links[2].url }, 'ssh-m4']],
  )
  tree = draw()
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['单据2', '单据1'])

  // Backend error preserves the row and shows role="alert" error inline.
  answer = response(503, { error: '暂时无法保存移除结果，请重试。' })
  removes(tree)[0].props.onClick({})
  await flush()
  tree = draw()
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['单据2', '单据1'])
  const alert = findOne(tree, n => n.props?.role === 'alert')
  assert.equal(textOf(alert), '暂时无法保存移除结果，请重试。')
  assert.match(alert.props.className, /\bkode-tapd-remove-error\b/)

  // Pending state disables duplicate clicks and shows aria-busy.
  let release
  answer = () => new Promise(resolve => { release = () => resolve(response(200, { removed: true })) })
  removes(tree)[0].props.onClick({})
  tree = draw()
  const busyBtn = removes(tree)[0]
  assert.equal(busyBtn.props['aria-busy'], true)
  assert.equal(busyBtn.props['aria-disabled'], true)
  busyBtn.props.onClick({})
  assert.equal(dismissCalls.length, 3, 'duplicate click ignored while busy')
  release()
  await flush()
  tree = draw()
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['单据1'])

  // 403 without body falls back to owner permission copy.
  answer = response(403, null)
  removes(tree)[0].props.onClick({})
  await flush()
  assert.equal(textOf(findOne(draw(), n => n.props?.role === 'alert')), '需要主机所有者权限才能移除。')

  draw.unmount()
  h.restore()
})

test('works with same-origin fetch when transport is absent and clears stale dismiss on host switch', async () => {
  const fetchCalls = []
  const noTransport = createHarness({
    transport: null,
    fetch: async (url, init) => {
      if (!String(url).startsWith('/api/kode/tapd-')) return response(200, {})
      fetchCalls.push({ url, method: init?.method, credentials: init?.credentials })
      return String(url).startsWith('/api/kode/tapd-metadata')
        ? response(200, { rows: [{ url: 'https://tapd.cn/1/story/detail/2', title: '本地拉取标题', status: '已发布' }] })
        : response(200, { removed: true })
    },
  })
  const TapdNoTransport = noTransport.entryById('kode-tapd-links').component
  const drawLocal = noTransport.mount(TapdNoTransport, {
    sessionId: 's 1',
    useProjection: key => key === 'kodeTapdLinks' ? [{ url: 'https://tapd.cn/1/story/detail/2', devices: [] }] : undefined,
    renderFactorySlot: () => null,
  })
  drawLocal()
  await flush()
  const link = findOne(drawLocal(), n => n.type === 'a')
  assert.equal(textOf(link), '本地拉取标题')
  assert.equal(link.props['aria-label'], '需求，本地拉取标题，已发布')
  findOne(drawLocal(), n => n.props?.['data-row-part'] === 'remove').props.onClick({})
  await flush()
  assert.equal(drawLocal(), null)
  assert.deepEqual(fetchCalls, [
    { url: '/api/kode/tapd-metadata?sessionId=s%201', method: 'GET', credentials: 'same-origin' },
    { url: '/api/kode/tapd-dismiss', method: 'POST', credentials: 'same-origin' },
  ])
  drawLocal.unmount()
  noTransport.restore()

  // Stale host switch during dismiss clears pending without hiding the row.
  let resolveDismiss
  const transport = makeTransport('ssh-a', url => {
    if (String(url).startsWith('/api/kode/tapd-metadata')) return Promise.resolve(response(200, { rows: [] }))
    return new Promise(resolve => { resolveDismiss = resolve })
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component
  const draw = h.mount(TapdSection, {
    sessionId: 's-stale',
    useProjection: key => key === 'kodeTapdLinks' ? [{ url: 'https://tapd.cn/1/story/detail/9', title: '跨主机单据', devices: [] }] : undefined,
    renderFactorySlot: () => null,
  })
  findOne(draw(), n => n.props?.['data-row-part'] === 'remove').props.onClick({})
  transport.current = 'local'
  transport.emit()
  resolveDismiss(response(200, { removed: true }))
  await flush()
  transport.current = 'ssh-a'
  transport.emit()
  const tree = draw()
  assert.equal(textOf(findOne(tree, n => n.type === 'a')), '跨主机单据', 'stale dismiss answer does not hide row')
  assert.equal(findOne(tree, n => n.props?.['data-row-part'] === 'remove').props['aria-busy'], undefined, 'pending state cleared')
  draw.unmount()
  h.restore()
})

test('supports top dimension filter pills with toggle/all reset, empty dimension copy, and shared partner-board structure', async () => {
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const links = [
    { url: 'https://tapd.cn/123/bug/detail/10', title: '白屏问题', status: 'open', devices: [] },
    { url: 'https://tapd.cn/123/story/detail/20', title: '看板改造需求', status: 'developing', devices: [] },
    { url: 'https://tapd.cn/123/bug/detail/11', title: '内存泄漏', status: 'resolved', devices: [] },
  ]
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-filter',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
  let tree = draw()
  await flush()

  assert.equal(tree.props.className, 'kode-session-bot-board')
  const filterBar = findOne(tree, n => n.props?.role === 'group' && n.props?.['aria-label'] === '按类型筛选')
  assert.ok(filterBar, 'filter bar exposes role=group and accessible label')
  assert.equal(filterBar.props.className, 'kode-session-bot-counts')
  const pills = root => findAll(root, n => n.type === 'button' && n.props && 'data-tapd-filter' in n.props)
  const pillByKey = (root, key) => pills(root).find(p => p.props['data-tapd-filter'] === key)

  // Initial state: 全部 active, 任务=0 / 缺陷=2 / 需求=1, and no 其他 pill when no unknown types exist.
  assert.deepEqual(pills(tree).map(p => [p.props['data-tapd-filter'], textOf(p), p.props['aria-pressed'], p.props.className]), [
    ['all', '全部 3', true, 'kode-kanban-pill is-filter-btn is-slate'],
    ['task', '任务 0', false, 'kode-kanban-pill is-filter-btn is-blue'],
    ['bug', '缺陷 2', false, 'kode-kanban-pill is-filter-btn is-rose'],
    ['story', '需求 1', false, 'kode-kanban-pill is-filter-btn is-green'],
  ])
  assert.equal(findAll(tree, n => n.props && 'data-tapd-group' in n.props).length, 0)
  assert.ok(findOne(tree, n => n.props?.className === 'kode-session-bot-list'))
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['内存泄漏', '看板改造需求', '白屏问题'])

  // Click 缺陷 -> filters to bug only.
  pillByKey(tree, 'bug').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], true)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['内存泄漏', '白屏问题'])

  // Click 缺陷 again -> toggles back to 全部.
  pillByKey(tree, 'bug').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], false)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['内存泄漏', '看板改造需求', '白屏问题'])

  // Click empty dimension 任务 0 -> shows shared .kode-session-bot-empty empty state.
  pillByKey(tree, 'task').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'task').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'a').length, 0)
  const emptyNode = findOne(tree, n => n.props?.className === 'kode-secondary kode-session-bot-empty')
  assert.equal(textOf(emptyNode), '当前筛选条件下暂无单据。')

  // Click 全部 -> restores flat list.
  pillByKey(tree, 'all').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'a').length, 3)

  draw.unmount()
  h.restore()
})

test('classifies unknown/custom TAPD types into 其他 fallback dimension and sync-resets persisted filter when last 其他 ticket disappears', async () => {
  const storage = makeStorage()
  const transport = makeTransport('local', async url => {
    if (String(url).startsWith('/api/kode/tapd-dismiss')) return response(200, { removed: true })
    return response(200, { rows: [] })
  })
  const h = createHarness({ transport, localStorage: storage })
  const TapdSection = h.entryById('kode-tapd-links').component

  const iterationUrl = 'https://tapd.woa.com/70139249/iterations/card_view/42'
  const epicUrl = 'https://tapd.cn/123/story/detail/88'
  const taskUrl = 'https://tapd.cn/123/task/detail/7'
  let links = [
    { url: taskUrl, title: '构建流水线', status: 'developing', devices: [] },
    { url: iterationUrl, devices: [] },
    { url: epicUrl, type: 'epic', title: '年度路线图', status: 'planning', devices: [] },
  ]
  const makeProps = () => ({
    sessionId: 'sess-other',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
  const draw = h.mount(TapdSection, makeProps())
  let tree = draw()
  await flush()

  const pills = root => findAll(root, n => n.type === 'button' && n.props && 'data-tapd-filter' in n.props)
  const pillByKey = (root, key) => pills(root).find(p => p.props['data-tapd-filter'] === key)

  // Both unknown URL path (iterations/card_view/42) and explicit custom type ('epic') land in 其他, not 需求.
  assert.deepEqual(pills(tree).map(p => [p.props['data-tapd-filter'], textOf(p)]), [
    ['all', '全部 3'],
    ['task', '任务 1'],
    ['bug', '缺陷 0'],
    ['story', '需求 0'],
    ['other', '其他 2'],
  ])

  pillByKey(tree, 'other').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'other').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'other', 'selecting 其他 persists to localStorage')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['年度路线图', '其他 #42'])

  // Dismiss both 其他 items while filtered to 其他 -> pill disappears and effect resets & persists filter to ''.
  findAll(tree, n => n.props?.['data-row-part'] === 'remove')[0].props.onClick({})
  await flush()
  tree = draw()
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'other', 'still persisted as other while one 其他 ticket remains')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['其他 #42'])

  findAll(tree, n => n.props?.['data-row-part'] === 'remove')[0].props.onClick({})
  await flush()
  tree = draw()
  assert.equal(pillByKey(tree, 'other'), undefined, '其他 pill hides when count drops to 0')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'activeFilter resets to all cleanly')
  assert.equal(storage.getItem('kode.panel.filter.tapd'), '', 'removing last 其他 ticket resets and persists empty filter')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['构建流水线'])

  // P3 regression: when a brand-new unknown ticket arrives later in the same session, filter stays on 全部
  // rather than snapping back to 其他 (proving persisted filter was actually reset by effect, not merely masked).
  links = [
    ...links,
    { url: 'https://tapd.woa.com/70139249/iterations/card_view/99', title: '新迭代卡片', devices: [] },
  ]
  tree = draw(makeProps())
  assert.equal(textOf(pillByKey(tree, 'other')), '其他 1', '其他 pill reappears for newly arrived unknown ticket')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'filter remains on 全部 after new 其他 ticket arrives')
  assert.equal(pillByKey(tree, 'other').props['aria-pressed'], false, 'does not auto-snap back to 其他')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['新迭代卡片', '构建流水线'])

  draw.unmount()
  h.restore()
})

test('flat list preserves cross-dimension sibling focus handoff on row dismissal', async () => {
  const transport = makeTransport('local', async url => {
    if (String(url).startsWith('/api/kode/tapd-dismiss')) return response(200, { removed: true })
    return response(200, { rows: [] })
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const links = [
    { url: 'https://tapd.cn/123/task/detail/1', title: '跨维度任务', devices: [] },
    { url: 'https://tapd.cn/123/bug/detail/2', title: '跨维度缺陷', devices: [] },
    { url: 'https://tapd.cn/123/story/detail/3', title: '跨维度需求', devices: [] },
  ]
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-focus',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
  let tree = draw()
  await flush()

  // Extract direct panel-row children from the real rendered .kode-session-bot-list (unwrapping Fragments only).
  const unwrapFragments = node => {
    if (node == null || typeof node !== 'object') return []
    if (Array.isArray(node)) return node.flatMap(unwrapFragments)
    if (node.type === Symbol.for('react.fragment')) return (node.children ?? []).flatMap(unwrapFragments)
    return [node]
  }
  const buildSiblingDom = root => {
    const listWrap = findOne(root, n => n.props?.className === 'kode-session-bot-list')
    assert.ok(listWrap, 'flat .kode-session-bot-list exists')
    const directChildren = (listWrap.children ?? []).flatMap(unwrapFragments)
    const rowNodes = directChildren.filter(n => n.props && 'data-kode-panel-row' in n.props)
    assert.equal(rowNodes.length, findAll(root, n => n.type === 'a').length, 'all rows are direct siblings inside .kode-session-bot-list')
    const focused = []
    const domRows = rowNodes.map(rowNode => {
      const label = textOf(findOne(rowNode, n => n.type === 'a'))
      const removeBtn = findOne(rowNode, n => n.props?.['data-row-part'] === 'remove')
      return {
        label,
        removeBtn,
        nextElementSibling: null,
        previousElementSibling: null,
        matches: sel => /data-kode-panel-row|data-session-panel-row/.test(sel),
        querySelector: sel => sel === '[data-row-part=body]' ? { focus() { focused.push(label) } } : null,
      }
    })
    for (let i = 0; i < domRows.length; i++) {
      domRows[i].previousElementSibling = domRows[i - 1] ?? null
      domRows[i].nextElementSibling = domRows[i + 1] ?? null
    }
    return { domRows, focused }
  }

  // Rendered newest-first across dimensions: 跨维度需求 (story) -> 跨维度缺陷 (bug) -> 跨维度任务 (task).
  let dom = buildSiblingDom(tree)
  assert.deepEqual(dom.domRows.map(r => r.label), ['跨维度需求', '跨维度缺陷', '跨维度任务'])

  // Dismissing the first row (story) shifts focus across dimensions to nextElementSibling (bug).
  dom.domRows[0].removeBtn.props.onClick({
    currentTarget: { closest: () => dom.domRows[0] },
  })
  await flush()
  assert.deepEqual(dom.focused, ['跨维度缺陷'], 'deleting story focuses adjacent bug row via nextElementSibling')

  tree = draw()
  dom = buildSiblingDom(tree)
  assert.deepEqual(dom.domRows.map(r => r.label), ['跨维度缺陷', '跨维度任务'])

  // Dismissing the last row (task) shifts focus across dimensions to previousElementSibling (bug).
  dom.domRows[1].removeBtn.props.onClick({
    currentTarget: { closest: () => dom.domRows[1] },
  })
  await flush()
  assert.deepEqual(dom.focused, ['跨维度缺陷'], 'deleting trailing task focuses preceding bug row via previousElementSibling')

  draw.unmount()
  h.restore()
})

test('preserves active TAPD dimension filter across session switch and host switch while safely falling back for absent 其他 without clearing persisted preference', async () => {
  const storage = makeStorage()
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport, localStorage: storage })
  const TapdSection = h.entryById('kode-tapd-links').component

  const bySession = {
    'sess-a': [
      { url: 'https://tapd.cn/123/bug/detail/1', title: '会话A缺陷', devices: [] },
      { url: 'https://tapd.cn/123/task/detail/2', title: '会话A任务', devices: [] },
    ],
    'sess-b': [
      { url: 'https://tapd.cn/123/story/detail/3', title: '会话B需求', devices: [] },
    ],
    'sess-other': [
      { url: 'https://tapd.woa.com/70139249/iterations/card_view/42', title: '迭代单据', devices: [] },
      { url: 'https://tapd.cn/123/bug/detail/9', title: '其他会话缺陷', devices: [] },
    ],
  }
  const makeProps = sessionId => ({
    sessionId,
    useProjection: key => key === 'kodeTapdLinks' ? bySession[sessionId] : undefined,
    renderFactorySlot: () => null,
  })
  const pillByKey = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-tapd-filter'] === key)[0]

  const draw = h.mount(TapdSection, makeProps('sess-a'))
  let tree = draw()
  await flush()

  // Filter to 缺陷 in sess-a.
  pillByKey(tree, 'bug').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'bug')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话A缺陷'])

  // Switch to sess-b (which has 0 bugs): bug filter stays active and shows empty-state copy cleanly.
  tree = draw(makeProps('sess-b'))
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], true, 'session switch preserves persisted bug filter')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  assert.equal(findAll(tree, n => n.type === 'a').length, 0)
  assert.equal(textOf(findOne(tree, n => n.props?.className === 'kode-secondary kode-session-bot-empty')), '当前筛选条件下暂无单据。')

  // Switch back to sess-a: bug filter remains active.
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], true)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话A缺陷'])

  // Filter to 任务 on local, then switch host to ssh-m4 on same sessionId -> 任务 filter stays active.
  pillByKey(tree, 'task').props.onClick()
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'task').props['aria-pressed'], true)
  transport.current = 'ssh-m4'
  transport.emit()
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'task').props['aria-pressed'], true, 'host switch preserves persisted task filter')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话A任务'])

  // Persisted 'other' safely falls back to 全部 on a session without 其他 tickets WITHOUT wiping storage.
  transport.current = 'local'
  transport.emit()
  tree = draw(makeProps('sess-other'))
  pillByKey(tree, 'other').props.onClick()
  tree = draw(makeProps('sess-other'))
  assert.equal(pillByKey(tree, 'other').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'other')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['迭代单据'])

  // Switch to sess-b (hasOther === false): view falls back to 全部 instead of empty list with missing pill,
  // while keeping 'other' persisted in localStorage.
  tree = draw(makeProps('sess-b'))
  assert.equal(pillByKey(tree, 'other'), undefined)
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'absent 其他 safely displays 全部')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话B需求'])
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'other', 'visiting session without 其他 does not wipe persisted other preference')

  // Switching back to sess-other restores the persisted 'other' preference automatically.
  tree = draw(makeProps('sess-other'))
  assert.equal(pillByKey(tree, 'other').props['aria-pressed'], true, 'returning to session with 其他 restores other preference')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['迭代单据'])

  draw.unmount()
  h.restore()

  // Simulated restart opening directly on sess-b (hasOther === false) while storage holds 'other':
  // safely displays 全部 without clearing 'other', and switching to sess-other restores 'other'.
  const hRestart = createHarness({ transport: makeTransport('local', async () => response(200, { rows: [] })), localStorage: storage })
  const TapdRestart = hRestart.entryById('kode-tapd-links').component
  const drawRestart = hRestart.mount(TapdRestart, makeProps('sess-b'))
  tree = drawRestart()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话B需求'])
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'other')
  tree = drawRestart(makeProps('sess-other'))
  assert.equal(pillByKey(tree, 'other').props['aria-pressed'], true)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['迭代单据'])
  drawRestart.unmount()
  hRestart.restore()
})

test('persists 伙伴看板 and TAPD filters independently across remount, session switch, simulated restart, and cross-window storage events', async () => {
  const storage = makeStorage()
  const botsFixture = {
    bots: [
      { id: 'bot-a', name: '伙伴A', main_session_id: 'sess-bot-a', sessions: [{ id: 'sess-bot-a-child', title: '子任务A' }] },
      { id: 'bot-b', name: '伙伴B', main_session_id: 'sess-bot-b', sessions: [{ id: 'sess-bot-b-child', title: '子任务B' }] },
    ],
  }
  const watchesFixture = {
    revision: 1,
    watches: [],
    runs: [],
    tasks: [
      { id: 't-a1', bot: 'bot-a', kind: 'task', status: 'needs_user', title: 'A待处理' },
      { id: 't-a2', bot: 'bot-a', kind: 'task', status: 'in_progress', title: 'A进行中' },
      { id: 't-a3', bot: 'bot-a', kind: 'task', status: 'waiting', title: 'A计划中' },
      { id: 't-b1', bot: 'bot-b', kind: 'task', status: 'needs_user', title: 'B待处理' },
      { id: 't-b2', bot: 'bot-b', kind: 'task', status: 'in_progress', title: 'B进行中' },
      { id: 't-b3', bot: 'bot-b', kind: 'task', status: 'waiting', title: 'B计划中' },
    ],
  }
  const tapdLinks = [
    { url: 'https://tapd.cn/123/bug/detail/10', title: '核心缺陷', status: 'open', devices: [] },
    { url: 'https://tapd.cn/123/story/detail/20', title: '核心需求', status: 'developing', devices: [] },
    { url: 'https://tapd.cn/123/task/detail/30', title: '核心任务', status: 'developing', devices: [] },
  ]
  const makePanelFetch = () => (url, init) => {
    const str = String(url)
    if (str.startsWith('/api/kode/bots?watches=1')) {
      if (str.includes('&after=')) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { onAbort(); return }
          init?.signal?.addEventListener?.('abort', onAbort, { once: true })
        })
      }
      return Promise.resolve(response(200, watchesFixture))
    }
    if (str.startsWith('/api/kode/bots')) return Promise.resolve(response(200, botsFixture))
    if (str.startsWith('/api/kode/project-hosts')) return Promise.resolve(response(200, { current: 'local', hosts: [{ id: 'local', name: '此计算机', sessions: [] }] }))
    if (str.startsWith('/api/kode/tapd-metadata')) return Promise.resolve(response(200, { rows: [] }))
    return Promise.resolve(response(200, {}))
  }
  const botPillByPrefix = (root, prefix) => findAll(root, n => n.type === 'button' && /\bkode-kanban-pill\b/.test(n.props?.className ?? ''))
    .find(btn => textOf(btn).startsWith(prefix))
  const botPill = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-bot-board-filter'] === key)[0]
  const botRowLabels = root => findAll(root, n => n.props?.['data-row-part'] === 'content').map(textOf)
  const tapdPill = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-tapd-filter'] === key)[0]

  async function mountBoth(harness, botSessionId = 'sess-bot-a', tapdSessionId = 'sess-tapd-a') {
    const BotSessionsSection = harness.entryById('kode-bot-sessions').component
    const BotBoard = harness.entryById('kode-bot-board').component
    const TapdSection = harness.entryById('kode-tapd-links').component
    // Mounting BotSessionsSection triggers refreshBots() to populate botsStore.
    const drawBotsSeed = harness.mount(BotSessionsSection, { sessionId: botSessionId, renderFactorySlot: () => null })
    const drawBoard = harness.mount(BotBoard, { sessionId: botSessionId, renderFactorySlot: () => null })
    const drawTapd = harness.mount(TapdSection, {
      sessionId: tapdSessionId,
      useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
      renderFactorySlot: () => null,
    })
    drawBotsSeed()
    drawBoard()
    drawTapd()
    harness.flushTimeouts()
    await flush()
    await flush()
    return {
      drawBoard,
      drawTapd,
      unmount() {
        drawBotsSeed.unmount()
        drawBoard.unmount()
        drawTapd.unmount()
      },
    }
  }

  // First session / initial app launch: both default to「全部」, then select 伙伴看板「进行中」 and TAPD「缺陷」.
  const h1 = createHarness({ fetch: makePanelFetch(), localStorage: storage })
  const m1 = await mountBoth(h1, 'sess-bot-a', 'sess-tapd-a')
  let boardTree = m1.drawBoard()
  let tapdTree = m1.drawTapd()
  assert.equal(boardTree.props['data-bot-board-filter'], 'all')
  assert.equal(botPill(boardTree, 'all').props['aria-pressed'], true)
  assert.deepEqual(botRowLabels(boardTree), ['A待处理', 'A进行中', 'A计划中'])
  assert.equal(tapdPill(tapdTree, 'all').props['aria-pressed'], true)

  botPillByPrefix(boardTree, '进行中').props.onClick()
  tapdPill(tapdTree, 'bug').props.onClick()
  boardTree = m1.drawBoard()
  tapdTree = m1.drawTapd()
  assert.equal(boardTree.props['data-bot-board-filter'], 'in_progress')
  assert.equal(botPill(boardTree, 'all').props['aria-pressed'], false)
  assert.equal(botPillByPrefix(boardTree, '进行中').props['aria-pressed'], true)
  assert.deepEqual(botRowLabels(boardTree), ['A进行中'])
  assert.equal(tapdPill(tapdTree, 'bug').props['aria-pressed'], true)
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['核心缺陷'])
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), 'in_progress')
  assert.equal(storage.getItem('kode.panel.filter.tapd'), 'bug')

  // Switch partner session to bot-b: 伙伴看板 filter stays「进行中」 and filters bot-b's tasks.
  boardTree = m1.drawBoard({ sessionId: 'sess-bot-b', renderFactorySlot: () => null })
  assert.equal(botPillByPrefix(boardTree, '进行中').props['aria-pressed'], true)
  assert.deepEqual(botRowLabels(boardTree), ['B进行中'])

  // Unmount and remount within the same page: both filters stay preserved.
  m1.unmount()
  const m1Remount = await mountBoth(h1, 'sess-bot-a', 'sess-tapd-b')
  boardTree = m1Remount.drawBoard()
  tapdTree = m1Remount.drawTapd()
  assert.equal(botPillByPrefix(boardTree, '进行中').props['aria-pressed'], true)
  assert.deepEqual(botRowLabels(boardTree), ['A进行中'])
  assert.equal(tapdPill(tapdTree, 'bug').props['aria-pressed'], true)
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['核心缺陷'])

  // Cross-window storage event updates each board independently and ignores unknown values safely.
  h1.dispatchWindowEvent('storage', { key: 'kode.panel.filter.botBoard', newValue: 'waiting' })
  h1.dispatchWindowEvent('storage', { key: 'kode.panel.filter.tapd', newValue: 'story' })
  boardTree = m1Remount.drawBoard()
  tapdTree = m1Remount.drawTapd()
  assert.equal(botPillByPrefix(boardTree, '计划').props['aria-pressed'], true)
  assert.deepEqual(botRowLabels(boardTree), ['A计划中'])
  assert.equal(tapdPill(tapdTree, 'story').props['aria-pressed'], true)
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['核心需求'])

  // Restore selections before simulating full app restart.
  botPillByPrefix(boardTree, '进行中').props.onClick()
  tapdPill(tapdTree, 'bug').props.onClick()
  m1Remount.unmount()
  h1.restore()

  // Simulated app restart: brand-new VM harness sharing only localStorage restores both filters immediately.
  const h2 = createHarness({ fetch: makePanelFetch(), localStorage: storage })
  const m2 = await mountBoth(h2, 'sess-bot-b', 'sess-tapd-z')
  boardTree = m2.drawBoard()
  tapdTree = m2.drawTapd()
  assert.equal(botPillByPrefix(boardTree, '进行中').props['aria-pressed'], true, 'bot board restores 进行中 after restart')
  assert.deepEqual(botRowLabels(boardTree), ['B进行中'])
  assert.equal(tapdPill(tapdTree, 'bug').props['aria-pressed'], true, 'TAPD restores 缺陷 after restart')
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['核心缺陷'])

  // Invalid storage event value safely resets to default 全部 without throwing.
  h2.dispatchWindowEvent('storage', { key: 'kode.panel.filter.botBoard', newValue: '__proto__' })
  h2.dispatchWindowEvent('storage', { key: 'kode.panel.filter.tapd', newValue: '__proto__' })
  boardTree = m2.drawBoard()
  tapdTree = m2.drawTapd()
  assert.equal(boardTree.props['data-bot-board-filter'], 'all')
  assert.equal(botPill(boardTree, 'all').props['aria-pressed'], true)
  assert.equal(tapdPill(tapdTree, 'all').props['aria-pressed'], true)

  m2.unmount()
  h2.restore()
})

test('falls back safely on invalid persisted filter values and throwing localStorage', async () => {
  const botsFixture = { bots: [{ id: 'bot-a', name: '伙伴A', main_session_id: 'sess-bot-a', sessions: [] }] }
  const watchesFixture = {
    revision: 1,
    watches: [],
    runs: [],
    tasks: [
      { id: 't1', bot: 'bot-a', kind: 'task', status: 'needs_user', title: '待处理任务' },
      { id: 't2', bot: 'bot-a', kind: 'task', status: 'in_progress', title: '进行中任务' },
    ],
  }
  const tapdLinks = [
    { url: 'https://tapd.cn/123/bug/detail/1', title: '缺陷一', devices: [] },
    { url: 'https://tapd.cn/123/task/detail/2', title: '任务一', devices: [] },
  ]
  const makePanelFetch = () => (url, init) => {
    const str = String(url)
    if (str.startsWith('/api/kode/bots?watches=1')) {
      if (str.includes('&after=')) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { onAbort(); return }
          init?.signal?.addEventListener?.('abort', onAbort, { once: true })
        })
      }
      return Promise.resolve(response(200, watchesFixture))
    }
    if (str.startsWith('/api/kode/bots')) return Promise.resolve(response(200, botsFixture))
    if (str.startsWith('/api/kode/project-hosts')) return Promise.resolve(response(200, { current: 'local', hosts: [{ id: 'local', name: '此计算机', sessions: [] }] }))
    if (str.startsWith('/api/kode/tapd-metadata')) return Promise.resolve(response(200, { rows: [] }))
    return Promise.resolve(response(200, {}))
  }
  const botPills = root => findAll(root, n => n.type === 'button' && /\bkode-kanban-pill\b/.test(n.props?.className ?? ''))
  const botPill = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-bot-board-filter'] === key)[0]
  const tapdPill = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-tapd-filter'] === key)[0]

  // Case 1: invalid/corrupted stored values (including prototype keys) fall back silently to defaults.
  for (const corrupted of ['bogus', '__proto__', 'constructor']) {
    const badStorage = makeStorage({
      'kode.panel.filter.botBoard': corrupted,
      'kode.panel.filter.tapd': corrupted,
    })
    const h = createHarness({ fetch: makePanelFetch(), localStorage: badStorage })
    const seed = h.mount(h.entryById('kode-bot-sessions').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
    const drawBoard = h.mount(h.entryById('kode-bot-board').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
    const drawTapd = h.mount(h.entryById('kode-tapd-links').component, {
      sessionId: 'sess-1',
      useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
      renderFactorySlot: () => null,
    })
    seed(); drawBoard(); drawTapd()
    h.flushTimeouts(); await flush(); await flush()

    const boardTree = drawBoard()
    const tapdTree = drawTapd()
    assert.equal(boardTree.props['data-bot-board-filter'], 'all')
    assert.equal(botPill(boardTree, 'all').props['aria-pressed'], true, `botBoard ignores corrupted "${corrupted}"`)
    assert.ok(botPills(boardTree).filter(p => p.props['data-bot-board-filter'] !== 'all').every(p => p.props['aria-pressed'] === false))
    assert.equal(findAll(boardTree, n => n.props?.['data-row-part'] === 'content').length, 2)
    assert.equal(tapdPill(tapdTree, 'all').props['aria-pressed'], true, `tapd ignores corrupted "${corrupted}"`)
    assert.equal(findAll(tapdTree, n => n.type === 'a').length, 2)

    seed.unmount(); drawBoard.unmount(); drawTapd.unmount(); h.restore()
  }

  // Case 2: localStorage methods throw (e.g. private mode / quota error) -> no crash, in-memory sync still works across sessions.
  const throwingStorage = {
    getItem() { throw new Error('SecurityError: getItem blocked') },
    setItem() { throw new Error('QuotaExceededError: setItem blocked') },
  }
  const hThrowMethods = createHarness({ fetch: makePanelFetch(), localStorage: throwingStorage })
  const drawTapdThrow = hThrowMethods.mount(hThrowMethods.entryById('kode-tapd-links').component, {
    sessionId: 'sess-1',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  let tree = drawTapdThrow()
  assert.equal(tapdPill(tree, 'all').props['aria-pressed'], true)
  tapdPill(tree, 'bug').props.onClick()
  tree = drawTapdThrow({
    sessionId: 'sess-2',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  assert.equal(tapdPill(tree, 'bug').props['aria-pressed'], true, 'in-memory sync preserves selection even when localStorage.setItem throws')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(textOf), ['缺陷一'])
  drawTapdThrow.unmount()
  hThrowMethods.restore()

  // Case 3: accessing global localStorage getter itself throws SecurityError -> falls back cleanly without throwing.
  const hThrowGetter = createHarness({ fetch: makePanelFetch(), localStorageThrows: true })
  const drawTapdGetter = hThrowGetter.mount(hThrowGetter.entryById('kode-tapd-links').component, {
    sessionId: 'sess-1',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  tree = drawTapdGetter()
  assert.equal(tapdPill(tree, 'all').props['aria-pressed'], true)
  tapdPill(tree, 'task').props.onClick()
  tree = drawTapdGetter()
  assert.equal(tapdPill(tree, 'task').props['aria-pressed'], true)
  drawTapdGetter.unmount()
  hThrowGetter.restore()

  // Case 4: read-only storage (getItem returns null, setItem throws) keeps in-memory state across 1 -> 0 -> 1 remount.
  const readOnlyStorage = {
    getItem() { return null },
    setItem() { throw new Error('QuotaExceededError: read-only storage') },
  }
  const hReadOnly = createHarness({ fetch: makePanelFetch(), localStorage: readOnlyStorage })
  const drawRo1 = hReadOnly.mount(hReadOnly.entryById('kode-tapd-links').component, {
    sessionId: 'sess-1',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  tree = drawRo1()
  tapdPill(tree, 'bug').props.onClick()
  tree = drawRo1()
  assert.equal(tapdPill(tree, 'bug').props['aria-pressed'], true)
  drawRo1.unmount()
  const drawRo2 = hReadOnly.mount(hReadOnly.entryById('kode-tapd-links').component, {
    sessionId: 'sess-2',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  tree = drawRo2()
  assert.equal(tapdPill(tree, 'bug').props['aria-pressed'], true, 'remounting after setItem failure preserves in-memory selection')
  drawRo2.unmount()
  hReadOnly.restore()
})

test('resyncs latest localStorage values on 0->1 subscribe (window B mounts after window A writes) and handles storage newValue:null / key:null clears', async () => {
  const storage = makeStorage()
  const botsFixture = { bots: [{ id: 'bot-a', name: '伙伴A', main_session_id: 'sess-bot-a', sessions: [] }] }
  const watchesFixture = {
    revision: 1,
    watches: [],
    runs: [],
    tasks: [
      { id: 't1', bot: 'bot-a', kind: 'task', status: 'needs_user', title: '待处理项' },
      { id: 't2', bot: 'bot-a', kind: 'task', status: 'in_progress', title: '进行中项' },
      { id: 't3', bot: 'bot-a', kind: 'task', status: 'waiting', title: '计划中项' },
    ],
  }
  const tapdLinks = [
    { url: 'https://tapd.cn/123/bug/detail/1', title: '缺陷条目', devices: [] },
    { url: 'https://tapd.cn/123/story/detail/2', title: '需求条目', devices: [] },
    { url: 'https://tapd.cn/123/task/detail/3', title: '任务条目', devices: [] },
  ]
  const makePanelFetch = () => (url, init) => {
    const str = String(url)
    if (str.startsWith('/api/kode/bots?watches=1')) {
      if (str.includes('&after=')) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { onAbort(); return }
          init?.signal?.addEventListener?.('abort', onAbort, { once: true })
        })
      }
      return Promise.resolve(response(200, watchesFixture))
    }
    if (str.startsWith('/api/kode/bots')) return Promise.resolve(response(200, botsFixture))
    if (str.startsWith('/api/kode/project-hosts')) return Promise.resolve(response(200, { current: 'local', hosts: [{ id: 'local', name: '此计算机', sessions: [] }] }))
    if (str.startsWith('/api/kode/tapd-metadata')) return Promise.resolve(response(200, { rows: [] }))
    return Promise.resolve(response(200, {}))
  }
  const botPills = root => findAll(root, n => n.type === 'button' && /\bkode-kanban-pill\b/.test(n.props?.className ?? ''))
  const botPillByPrefix = (root, prefix) => botPills(root).find(btn => textOf(btn).startsWith(prefix))
  const botRowLabels = root => findAll(root, n => n.props?.['data-row-part'] === 'content').map(textOf)
  const tapdPill = (root, key) => findAll(root, n => n.type === 'button' && n.props?.['data-tapd-filter'] === key)[0]

  // Scenario 1: Window B loads BEFORE Window A writes to localStorage (right panel not mounted yet in B).
  const winB = createHarness({ fetch: makePanelFetch(), localStorage: storage })
  // Window A updates localStorage while Window B has 0 subscribers (no storage listener attached yet).
  storage.setItem('kode.panel.filter.botBoard', 'in_progress')
  storage.setItem('kode.panel.filter.tapd', 'bug')

  // Window B now mounts its right panel (0 -> 1 subscribe): must immediately resync from localStorage.
  const mountWinB = async () => {
    const seed = winB.mount(winB.entryById('kode-bot-sessions').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
    const drawBoard = winB.mount(winB.entryById('kode-bot-board').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
    const drawTapd = winB.mount(winB.entryById('kode-tapd-links').component, {
      sessionId: 'sess-1',
      useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
      renderFactorySlot: () => null,
    })
    seed(); drawBoard(); drawTapd()
    winB.flushTimeouts(); await flush(); await flush()
    return {
      drawBoard,
      drawTapd,
      unmount() { seed.unmount(); drawBoard.unmount(); drawTapd.unmount() },
    }
  }

  let mounted = await mountWinB()
  let boardTree = mounted.drawBoard()
  let tapdTree = mounted.drawTapd()
  assert.equal(botPillByPrefix(boardTree, '进行中').props['aria-pressed'], true, 'window B syncs botBoard on 0->1 subscribe')
  assert.deepEqual(botRowLabels(boardTree), ['进行中项'])
  assert.equal(tapdPill(tapdTree, 'bug').props['aria-pressed'], true, 'window B syncs tapd on 0->1 subscribe')
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['缺陷条目'])

  // Unmount Window B right panel (1 -> 0), Window A updates again while B is unmounted, then B remounts (0 -> 1).
  mounted.unmount()
  storage.setItem('kode.panel.filter.botBoard', 'waiting')
  storage.setItem('kode.panel.filter.tapd', 'story')
  mounted = await mountWinB()
  boardTree = mounted.drawBoard()
  tapdTree = mounted.drawTapd()
  assert.equal(botPillByPrefix(boardTree, '计划').props['aria-pressed'], true, 'window B resyncs botBoard after 1->0->1 remount')
  assert.deepEqual(botRowLabels(boardTree), ['计划中项'])
  assert.equal(tapdPill(tapdTree, 'story').props['aria-pressed'], true, 'window B resyncs tapd after 1->0->1 remount')
  assert.deepEqual(findAll(tapdTree, n => n.type === 'a').map(textOf), ['需求条目'])

  // Scenario 2a: storage event with newValue: null (removeItem on single key) resets only that board.
  storage.removeItem('kode.panel.filter.tapd')
  winB.dispatchWindowEvent('storage', { key: 'kode.panel.filter.tapd', newValue: null })
  boardTree = mounted.drawBoard()
  tapdTree = mounted.drawTapd()
  assert.equal(tapdPill(tapdTree, 'all').props['aria-pressed'], true, 'newValue:null resets tapd to 全部')
  assert.equal(findAll(tapdTree, n => n.type === 'a').length, 3)
  assert.equal(botPillByPrefix(boardTree, '计划').props['aria-pressed'], true, 'botBoard unaffected by tapd key removal')

  // Scenario 2b: storage event with key: null (localStorage.clear()) resets both boards to defaults (全部).
  tapdPill(tapdTree, 'task').props.onClick()
  tapdTree = mounted.drawTapd()
  assert.equal(tapdPill(tapdTree, 'task').props['aria-pressed'], true)
  storage.clear()
  winB.dispatchWindowEvent('storage', { key: null, newValue: null })
  boardTree = mounted.drawBoard()
  tapdTree = mounted.drawTapd()
  const botAllPill = botPills(boardTree).find(p => p.props['data-bot-board-filter'] === 'all')
  assert.equal(boardTree.props['data-bot-board-filter'], 'all')
  assert.equal(botAllPill.props['aria-pressed'], true, 'key:null clears botBoard filter to 全部')
  assert.ok(botPills(boardTree).filter(p => p !== botAllPill).every(p => p.props['aria-pressed'] === false))
  assert.equal(botRowLabels(boardTree).length, 3)
  assert.equal(tapdPill(tapdTree, 'all').props['aria-pressed'], true, 'key:null clears tapd filter to 全部')
  assert.equal(findAll(tapdTree, n => n.type === 'a').length, 3)

  mounted.unmount()
  winB.restore()
})

test('renders 伙伴看板 with 全部 filter chip aligned to TAPD across loading, counts, toggle/re-click, empty status, persistence, and i18n', async () => {
  const storage = makeStorage()
  const botsFixture = {
    bots: [
      { id: 'bot-a', name: '伙伴A', main_session_id: 'sess-bot-a', sessions: [{ id: 'sess-bot-a-child', title: '子任务A' }] },
      { id: 'bot-sparse', name: '伙伴Sparse', main_session_id: 'sess-bot-sparse', sessions: [{ id: 'sess-bot-s-child', title: '子任务S' }] },
    ],
  }
  const watchesFixture = {
    revision: 1,
    watches: [
      { id: 'w-sched', spec: { name: '每日巡检', on: { topic: 'schedule' } } },
    ],
    runs: [
      // Deduplicated because t-a2 already tracks session_uuid 'sess-shared'
      { id: 'r-dup', bot: 'bot-a', watch_id: 'w-sched', session_uuid: 'sess-shared', status: 'running' },
      // Counted under needs_user (no task covers this session)
      { id: 'r-need', bot: 'bot-a', watch_id: 'w-sched', session_uuid: 'sess-run-need', status: 'needs_user' },
    ],
    tasks: [
      { id: 't-a1', bot: 'bot-a', kind: 'task', status: 'needs_user', title: '确认发布' },
      { id: 't-a2', bot: 'bot-a', kind: 'task', status: 'in_progress', session_uuid: 'sess-shared', title: '执行构建' },
      { id: 't-a3', bot: 'bot-a', kind: 'task', status: 'waiting', title: '等待联调' },
      { id: 't-a4', bot: 'bot-a', kind: 'task', status: 'planned', title: '整理文档' },
      // Completed and cancelled tasks must not inflate 全部 or status counts
      { id: 't-done', bot: 'bot-a', kind: 'task', status: 'done', title: '已归档任务' },
      { id: 't-cancel', bot: 'bot-a', kind: 'task', status: 'cancelled', title: '已取消任务' },
      // Sparse bot has only 1 in_progress task (needs_user = 0, waiting = 0)
      { id: 't-s1', bot: 'bot-sparse', kind: 'task', status: 'in_progress', title: '唯一进行中' },
    ],
  }
  const tapdLinks = [
    { url: 'https://tapd.cn/123/bug/detail/1', title: '对齐缺陷', status: 'open', devices: [] },
    { url: 'https://tapd.cn/123/task/detail/2', title: '对齐任务', status: 'developing', devices: [] },
  ]

  let resolveWatches
  const initialWatchesPromise = new Promise(resolve => { resolveWatches = resolve })
  let watchesLoaded = false
  const makePanelFetch = () => (url, init) => {
    const str = String(url)
    if (str.startsWith('/api/kode/bots?watches=1')) {
      if (str.includes('&after=')) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          if (init?.signal?.aborted) { onAbort(); return }
          init?.signal?.addEventListener?.('abort', onAbort, { once: true })
        })
      }
      return watchesLoaded ? Promise.resolve(response(200, watchesFixture)) : initialWatchesPromise
    }
    if (str.startsWith('/api/kode/bots')) return Promise.resolve(response(200, botsFixture))
    if (str.startsWith('/api/kode/project-hosts')) return Promise.resolve(response(200, { current: 'local', hosts: [{ id: 'local', name: '此计算机', sessions: [] }] }))
    if (str.startsWith('/api/kode/tapd-metadata')) return Promise.resolve(response(200, { rows: [] }))
    return Promise.resolve(response(200, {}))
  }

  const pills = root => findAll(root, n => n.type === 'button' && n.props && 'data-bot-board-filter' in n.props)
  const pillByKey = (root, key) => pills(root).find(p => p.props['data-bot-board-filter'] === key)
  const rowLabels = root => findAll(root, n => n.props?.['data-row-part'] === 'content').map(textOf)

  const h1 = createHarness({ fetch: makePanelFetch(), localStorage: storage })
  const BotSessionsSection = h1.entryById('kode-bot-sessions').component
  const BotBoard = h1.entryById('kode-bot-board').component
  const drawSeed = h1.mount(BotSessionsSection, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
  const drawBoard = h1.mount(BotBoard, {
    sessionId: 'sess-bot-a',
    renderFactorySlot: (_name, props) => ({ type: 'button', props: { type: 'button', 'data-fold': '' }, children: [props.label] }),
  })
  drawSeed()
  drawBoard()
  h1.flushTimeouts()
  await flush()

  // 1. Before watchData resolves: 全部 and all 3 statuses show "—", aria-busy=true, and 全部 is default active.
  let tree = drawBoard()
  assert.equal(tree.props.className, 'kode-session-bot-board')
  assert.equal(tree.props['aria-busy'], true)
  assert.equal(tree.props['data-bot-board-filter'], 'all')
  const filterBar = findOne(tree, n => n.props?.role === 'group' && n.props?.['aria-label'] === '按看板状态筛选')
  assert.ok(filterBar, '伙伴看板 filter bar exposes role=group and accessible label')
  assert.equal(filterBar.props.className, 'kode-session-bot-counts')
  assert.deepEqual(pills(tree).map(p => [p.props['data-bot-board-filter'], textOf(p), p.props['aria-pressed'], p.props.className]), [
    ['all', '全部 —', true, 'kode-kanban-pill is-filter-btn is-slate'],
    ['needs_user', '待处理 —', false, 'kode-kanban-pill is-filter-btn is-amber'],
    ['in_progress', '进行中 —', false, 'kode-kanban-pill is-filter-btn is-blue'],
    ['waiting', '计划 —', false, 'kode-kanban-pill is-filter-btn is-slate'],
  ])

  // 2. Resolve watchData: 全部 = 5 (待处理 2 + 进行中 1 + 计划 2), visibleLimit=3 folds remaining 2 items.
  watchesLoaded = true
  resolveWatches(response(200, watchesFixture))
  await flush()
  await flush()
  tree = drawBoard()
  assert.equal(tree.props['aria-busy'], undefined)
  assert.equal(tree.props['data-bot-board-filter'], 'all')
  assert.deepEqual(pills(tree).map(p => [p.props['data-bot-board-filter'], textOf(p), p.props['aria-pressed'], p.props.className]), [
    ['all', '全部 5', true, 'kode-kanban-pill is-filter-btn is-slate'],
    ['needs_user', '待处理 2', false, 'kode-kanban-pill is-filter-btn is-amber'],
    ['in_progress', '进行中 1', false, 'kode-kanban-pill is-filter-btn is-blue'],
    ['waiting', '计划 2', false, 'kode-kanban-pill is-filter-btn is-slate'],
  ])
  assert.deepEqual(rowLabels(tree), ['确认发布', '每日巡检', '执行构建'])

  // 3. Re-clicking 全部 while already active keeps 全部 pressed and persists ''.
  pillByKey(tree, 'all').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'all')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), '')
  assert.deepEqual(rowLabels(tree), ['确认发布', '每日巡检', '执行构建'])

  // 4. Switch across 待处理 -> 进行中 -> 计划, then click 全部 to return and verify persistence ''.
  pillByKey(tree, 'needs_user').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'needs_user')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  assert.equal(pillByKey(tree, 'needs_user').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), 'needs_user')
  assert.deepEqual(rowLabels(tree), ['确认发布', '每日巡检'])

  pillByKey(tree, 'in_progress').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'in_progress')
  assert.equal(pillByKey(tree, 'needs_user').props['aria-pressed'], false)
  assert.equal(pillByKey(tree, 'in_progress').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), 'in_progress')
  assert.deepEqual(rowLabels(tree), ['执行构建'])

  pillByKey(tree, 'waiting').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'waiting')
  assert.equal(pillByKey(tree, 'in_progress').props['aria-pressed'], false)
  assert.equal(pillByKey(tree, 'waiting').props['aria-pressed'], true)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), 'waiting')
  assert.deepEqual(rowLabels(tree), ['等待联调', '整理文档'])

  // Click 全部 -> restores all items, highlights 全部, and persists '' to localStorage.
  pillByKey(tree, 'all').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'all')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'waiting').props['aria-pressed'], false)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), '')
  assert.deepEqual(rowLabels(tree), ['确认发布', '每日巡检', '执行构建'])

  // 5. Clicking an active status chip a second time toggles off back to 全部 (identical to TAPD).
  pillByKey(tree, 'in_progress').props.onClick()
  tree = drawBoard()
  assert.equal(pillByKey(tree, 'in_progress').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  pillByKey(tree, 'in_progress').props.onClick()
  tree = drawBoard()
  assert.equal(tree.props['data-bot-board-filter'], 'all')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'in_progress').props['aria-pressed'], false)
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), '')

  // 6. Empty status on sparse bot shows empty state while keeping 全部 and other pills interactive.
  tree = drawBoard({
    sessionId: 'sess-bot-sparse',
    renderFactorySlot: () => null,
  })
  assert.deepEqual(pills(tree).map(p => [p.props['data-bot-board-filter'], textOf(p), p.props['aria-pressed']]), [
    ['all', '全部 1', true],
    ['needs_user', '待处理 0', false],
    ['in_progress', '进行中 1', false],
    ['waiting', '计划 0', false],
  ])
  pillByKey(tree, 'needs_user').props.onClick()
  tree = drawBoard()
  assert.equal(pillByKey(tree, 'needs_user').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  assert.equal(rowLabels(tree).length, 0)
  assert.equal(textOf(findOne(tree, n => n.props?.className === 'kode-secondary kode-session-bot-empty')), '当前筛选状态下没有条目。')

  // Switch back to 全部 and verify simulated restart echoes '' -> 全部 active.
  pillByKey(tree, 'all').props.onClick()
  tree = drawBoard()
  assert.equal(storage.getItem('kode.panel.filter.botBoard'), '')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.deepEqual(rowLabels(tree), ['唯一进行中'])
  drawSeed.unmount()
  drawBoard.unmount()
  h1.restore()

  // 7. Simulated restart in English locale: both 伙伴看板 and TAPD restore '' (All) and share kodeT('全部').
  const hEn = createHarness({ fetch: makePanelFetch(), localStorage: storage, activeLocale: 'en' })
  const drawEnSeed = hEn.mount(hEn.entryById('kode-bot-sessions').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
  const drawEnBoard = hEn.mount(hEn.entryById('kode-bot-board').component, { sessionId: 'sess-bot-a', renderFactorySlot: () => null })
  const drawEnTapd = hEn.mount(hEn.entryById('kode-tapd-links').component, {
    sessionId: 'sess-tapd-en',
    useProjection: key => key === 'kodeTapdLinks' ? tapdLinks : undefined,
    renderFactorySlot: () => null,
  })
  drawEnSeed()
  drawEnBoard()
  drawEnTapd()
  hEn.flushTimeouts()
  await flush()
  await flush()
  const enBoardTree = drawEnBoard()
  const enTapdTree = drawEnTapd()
  const enBoardAll = pillByKey(enBoardTree, 'all')
  const enTapdAll = findOne(enTapdTree, n => n.type === 'button' && n.props?.['data-tapd-filter'] === 'all')
  assert.equal(enBoardAll.props['aria-pressed'], true)
  assert.equal(enTapdAll.props['aria-pressed'], true)
  assert.equal(textOf(enBoardAll), 'All 5')
  assert.equal(textOf(enTapdAll), 'All 2')
  drawEnSeed.unmount()
  drawEnBoard.unmount()
  drawEnTapd.unmount()
  hEn.restore()
})

test('bundled client stylesheet includes light/dark [data-ticket-tone], .kode-tapd-remove*, shared partner-board styles, and removes TAPD group box styles', () => {
  assert.match(source, /\.kode-tapd-symbol\{position:relative;display:inline-flex\}/)
  assert.match(source, /\[data-ticket-tone=pending\]\{--kode-ticket-badge:#bf8700\}/)
  assert.match(source, /\[data-ticket-tone=verify\]\{--kode-ticket-badge:#0969da;/)
  assert.match(source, /\[data-ticket-tone=closed\]\{--kode-ticket-badge:#6e7781;/)
  assert.match(source, /\[data-ticket-tone=custom\]\{--kode-ticket-badge:#6e7781;/)
  assert.match(source, /body\[data-ds-dark-theme\] \[data-ticket-tone=pending\]\{--kode-ticket-badge:#d29922\}/)
  assert.match(source, /body\[data-ds-dark-theme\] \[data-ticket-tone=verify\]\{--kode-ticket-badge:#4493f8\}/)
  assert.match(source, /body\[data-ds-dark-theme\] :is\(\[data-ticket-tone=closed\],\[data-ticket-tone=custom\]\)\{--kode-ticket-badge:#7d8590\}/)
  assert.match(source, /\.kode-tapd-remove\{z-index:2\}/)
  assert.match(source, /\.kode-tapd-remove-error\{[^}]*color:var\(--dsw-alias-state-error-primary\)\}/)
  // Reuses shared partner-board flat layout & filter pills directly.
  assert.match(source, /\.kode-session-bot-board,\.kode-session-bot-connectors\{display:flex;flex-direction:column;gap:8px\}/)
  assert.match(source, /\.kode-session-bot-counts\{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 6px\}/)
  assert.match(source, /\.kode-session-bot-list\{display:flex;flex-direction:column;gap:0;min-width:0\}/)
  assert.match(source, /\.kode-session-bot-empty\{margin:0;padding:0 6px;font-size:12px\}/)
  assert.match(source, /\.kode-kanban-pill\.is-filter-btn\{/)
  // No duplicate colored TAPD group boxes or TAPD-specific board styles remain.
  assert.doesNotMatch(source, /\.kode-tapd-board\b|\.kode-tapd-counts\b|\.kode-tapd-filter-pill\b|\.kode-tapd-groups?\b|\.kode-tapd-group-|\.kode-tapd-empty\b/)
})

test('expands all active (awaiting/failed/running/delegating) child sessions without folding done/idle in 子任务与会话 and 子会话, auto-collapses when active rows drop, and preserves visibleLimit=3 when <=3 active', async () => {
  let botsResponse = {
    bots: [{
      id: 'bot-work',
      name: '工作伙伴',
      main_session_id: 'sess-bot-main',
      sessions: [
        { id: 'sess-bot-main', kind: 'main' },
        // 6 active rows across awaiting (status + live pendingInteraction), failed, running (status + live catalog), delegating
        { id: 'b-await-status', kind: 'subtask', status: 'waiting', title: '待确认A', updated_at: 600 },
        { id: 'b-await-live', kind: 'subtask', status: 'idle', title: '待确认B', updated_at: 590 },
        { id: 'b-failed', kind: 'subtask', status: 'failed', title: '报错C', updated_at: 580 },
        { id: 'b-run-status', kind: 'subtask', status: 'busy', title: '运行D', updated_at: 570 },
        { id: 'b-delegating', kind: 'subtask', status: 'delegating', title: '委派E', updated_at: 560 },
        { id: 'b-run-cat', kind: 'subtask', status: 'idle', title: '运行F', updated_at: 550 },
        // 3 non-active rows: 2 done (completed + unread) + 1 idle (stale busy downgraded by live running=false)
        { id: 'b-done-status', kind: 'subtask', status: 'completed', title: '已完成G', updated_at: 540 },
        { id: 'b-done-unread', kind: 'subtask', status: 'idle', title: '未读完成H', updated_at: 530 },
        { id: 'b-idle-stale', kind: 'subtask', status: 'busy', title: '空闲I', updated_at: 520 },
      ],
    }],
  }
  let treeResponse = {
    links: [
      { parent: 'sess-ord-main', child: 'c-await-status', kind: 'helper', status: 'needs_user', title: '子待确认A' },
      { parent: 'sess-ord-main', child: 'c-await-live', kind: 'helper', status: 'idle', title: '子待确认B' },
      { parent: 'sess-ord-main', child: 'c-failed', kind: 'helper', status: 'error', title: '子报错C' },
      { parent: 'sess-ord-main', child: 'c-run-status', kind: 'helper', status: 'in_progress', title: '子运行D' },
      { parent: 'sess-ord-main', child: 'c-delegating', kind: 'helper', status: 'delegating', title: '子委派E' },
      { parent: 'sess-ord-main', child: 'c-run-cat', kind: 'helper', status: 'idle', title: '子运行F' },
      { parent: 'sess-ord-main', child: 'c-done-status', kind: 'helper', status: 'done', title: '子已完成G' },
      { parent: 'sess-ord-main', child: 'c-done-unread', kind: 'helper', status: 'idle', title: '子未读完成H' },
      { parent: 'sess-ord-main', child: 'c-idle-stale', kind: 'helper', status: 'busy', title: '子空闲I' },
    ],
  }
  const fetchHandler = url => {
    const str = String(url)
    if (str.startsWith('/api/kode/bots?watches=1')) return Promise.resolve(response(200, { revision: 1, watches: [], runs: [], tasks: [] }))
    if (str.startsWith('/api/kode/bots')) return Promise.resolve(response(200, botsResponse))
    if (str.startsWith('/api/kode/session-tree')) return Promise.resolve(response(200, treeResponse))
    if (str.startsWith('/api/kode/project-hosts')) return Promise.resolve(response(200, { current: 'local', hosts: [{ id: 'local', name: '此计算机', sessions: [] }] }))
    return Promise.resolve(response(200, {}))
  }

  const h = createHarness({ fetch: fetchHandler })
  h.setSessionStatuses(new Map([
    ['b-await-live', { pendingInteraction: { kind: 'approval' } }],
    ['b-done-unread', { running: false, completionUnread: true }],
    ['b-idle-stale', { running: false, completionUnread: false }],
    ['c-await-live', { pendingInteraction: { kind: 'question' } }],
    ['c-done-unread', { running: false, completionUnread: true }],
    ['c-idle-stale', { running: false, completionUnread: false }],
  ]))
  h.setSessionCatalog({
    'b-run-cat': { running: true },
    'c-run-cat': { running: true },
  })

  const renderFold = (_name, props) => ({
    type: 'button',
    props: { type: 'button', 'data-fold-btn': '', 'data-expanded': String(props.expanded), onClick: props.onToggle },
    children: [props.label],
  })
  const BotSessionsSection = h.entryById('kode-bot-sessions').component
  const SessionChildSessionsSection = h.entryById('kode-child-sessions').component
  const drawBot = h.mount(BotSessionsSection, { sessionId: 'sess-bot-main', renderFactorySlot: renderFold })
  const drawOrd = h.mount(SessionChildSessionsSection, { sessionId: 'sess-ord-main', renderFactorySlot: renderFold })
  drawBot()
  drawOrd()
  h.flushTimeouts()
  await flush()
  await flush()

  const rowTitles = root => findAll(root, n => n.props?.['data-row-part'] === 'content').map(textOf)
  const rowAvatarStates = root => findAll(root, n => n.props?.className === 'kode-agent-avatar').map(n => n.props['data-avatar-state'])
  const foldLabel = root => {
    const btn = findOne(root, n => n.props && 'data-fold-btn' in n.props)
    return btn ? textOf(btn) : null
  }

  // 1. 6 active (awaiting/failed/running/delegating) + 3 done/idle: all 6 active visible, 3 done/idle folded.
  let botTree = drawBot()
  let ordTree = drawOrd()
  assert.deepEqual(rowTitles(botTree), ['待确认A', '待确认B', '报错C', '运行D', '委派E', '运行F'])
  assert.deepEqual(rowAvatarStates(botTree), ['awaiting', 'awaiting', 'failed', 'running', 'delegating', 'running'])
  assert.equal(foldLabel(botTree), '显示另外 3 项', '3 done/idle bot sessions remain folded')

  assert.deepEqual(rowTitles(ordTree), ['子待确认A', '子待确认B', '子报错C', '子运行D', '子委派E', '子运行F'])
  assert.deepEqual(rowAvatarStates(ordTree), ['awaiting', 'awaiting', 'failed', 'running', 'delegating', 'running'])
  assert.equal(foldLabel(ordTree), '显示另外 3 项', '3 done/idle child sessions remain folded')

  // 2. Active rows drop from 6 to 2 (4 active sessions finish into unread done):
  //    visibleLimit automatically drops from 6 back to 3 without leaving extra done rows expanded.
  botsResponse = {
    bots: [{
      ...botsResponse.bots[0],
      sessions: botsResponse.bots[0].sessions.map(row =>
        ['b-await-status', 'b-delegating'].includes(row.id)
          ? { ...row, status: 'completed' }
          : row),
    }],
  }
  treeResponse = {
    links: treeResponse.links.map(link =>
      ['c-await-status', 'c-delegating'].includes(link.child)
        ? { ...link, status: 'done' }
        : link),
  }
  // Trigger live status & catalog updates so b-await-live, b-run-cat (and c-await-live, c-run-cat) finish -> done;
  // only b-failed + b-run-status (2 active) and c-failed + c-run-status (2 active) remain active.
  h.setSessionStatuses(new Map([
    ['b-await-live', { running: false, completionUnread: true }],
    ['b-run-cat', { running: false, completionUnread: true }],
    ['b-done-unread', { running: false, completionUnread: true }],
    ['b-idle-stale', { running: false, completionUnread: false }],
    ['c-await-live', { running: false, completionUnread: true }],
    ['c-run-cat', { running: false, completionUnread: true }],
    ['c-done-unread', { running: false, completionUnread: true }],
    ['c-idle-stale', { running: false, completionUnread: false }],
  ]))
  h.setSessionCatalog({
    'b-run-cat': { running: false },
    'c-run-cat': { running: false },
  })
  // Advance fake clock past 15s refresh throttles and refresh stores via separate probes
  // so drawBot and drawOrd stay continuously mounted on the same sessionId & PanelList instance!
  h.tickInterval(20000)
  const drawBotProbe = h.mount(BotSessionsSection, { sessionId: 'sess-bot-probe', renderFactorySlot: renderFold })
  const drawOrdProbe = h.mount(SessionChildSessionsSection, { sessionId: 'sess-ord-probe', renderFactorySlot: renderFold })
  drawBotProbe()
  drawOrdProbe()
  await flush()
  await flush()
  drawBotProbe.unmount()
  drawOrdProbe.unmount()

  botTree = drawBot()
  ordTree = drawOrd()
  assert.equal(rowTitles(botTree).length, 3, 'bot section auto-collapses from 6 rows back to default 3 when active drops to 2')
  assert.deepEqual(rowAvatarStates(botTree), ['failed', 'running', 'done'], 'only 2 active + 1 top done visible; remaining 5 done + 1 idle stay folded')
  assert.equal(foldLabel(botTree), '显示另外 5 项')

  assert.equal(rowTitles(ordTree).length, 3, 'child section auto-collapses from 6 rows back to default 3 when active drops to 2')
  assert.deepEqual(rowAvatarStates(ordTree), ['failed', 'running', 'done'])
  assert.equal(foldLabel(ordTree), '显示另外 5 项')

  // 3. <= 3 active rows (3 active, 1 active, and 0 active) all preserve exact default visibleLimit=3 behavior.
  h.setSessionStatuses(new Map([
    ['b-await-live', { pendingInteraction: { kind: 'approval' } }],
    ['b-run-cat', { running: false, completionUnread: true }],
    ['b-done-unread', { running: false, completionUnread: true }],
    ['b-idle-stale', { running: false, completionUnread: false }],
    ['c-await-live', { pendingInteraction: { kind: 'question' } }],
    ['c-run-cat', { running: false, completionUnread: true }],
    ['c-done-unread', { running: false, completionUnread: true }],
    ['c-idle-stale', { running: false, completionUnread: false }],
  ]))
  // 3 active ('awaiting', 'failed', 'running') + 6 done/idle -> visibleLimit = 3.
  botTree = drawBot()
  ordTree = drawOrd()
  assert.equal(rowTitles(botTree).length, 3, '3 active + 6 done/idle keeps visibleLimit=3')
  assert.deepEqual(rowAvatarStates(botTree), ['awaiting', 'failed', 'running'])
  assert.equal(foldLabel(botTree), '显示另外 5 项')
  assert.equal(rowTitles(ordTree).length, 3, '3 active + 6 done/idle in 子会话 keeps visibleLimit=3')
  assert.deepEqual(rowAvatarStates(ordTree), ['awaiting', 'failed', 'running'])

  // 1 active ('failed') + 8 done/idle -> visibleLimit = 3 (1 active + 2 done visible).
  h.setSessionStatuses(new Map([
    ['b-run-status', { running: false, completionUnread: true }],
    ['b-await-live', { running: false, completionUnread: true }],
    ['b-run-cat', { running: false, completionUnread: true }],
    ['b-done-unread', { running: false, completionUnread: true }],
    ['b-idle-stale', { running: false, completionUnread: false }],
    ['c-run-status', { running: false, completionUnread: true }],
    ['c-await-live', { running: false, completionUnread: true }],
    ['c-run-cat', { running: false, completionUnread: true }],
    ['c-done-unread', { running: false, completionUnread: true }],
    ['c-idle-stale', { running: false, completionUnread: false }],
  ]))
  botTree = drawBot()
  ordTree = drawOrd()
  assert.equal(rowTitles(botTree).length, 3, '1 active + 8 done/idle preserves visibleLimit=3')
  assert.deepEqual(rowAvatarStates(botTree), ['failed', 'done', 'done'])
  assert.equal(foldLabel(botTree), '显示另外 5 项')
  assert.equal(rowTitles(ordTree).length, 3, '1 active + 8 done/idle in 子会话 preserves visibleLimit=3')
  assert.deepEqual(rowAvatarStates(ordTree), ['failed', 'done', 'done'])

  drawBot.unmount()
  drawOrd.unmount()
  h.restore()
})
