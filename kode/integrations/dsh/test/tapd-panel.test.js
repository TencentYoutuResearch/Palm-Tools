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

/**
 * Mounts the real @kode/dsh client bundle inside a lightweight React hooks + slots harness
 * so TapdSection, useTapdMetadata, useRowDismissal, SessionPanelRow, PanelList, and
 * installSessionPanel run end-to-end without a browser.
 */
function createHarness({ transport = null, fetch: customFetch = null, preSlots = [] } = {}) {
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
    Date: Object.assign(function (...args) { return new Date(...args) }, { now: () => now }),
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

  const ctx = {
    kodeTransport: transport,
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    slots,
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    inject(names, callback) {
      if (names.includes('kodeTransport') && !transport) return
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

test('renders kodeTapdLinks grouped by dimension, recognizes /bugtrace/bugs/view?bug_id=, filters unsafe URLs and folds past 3 items per group', async () => {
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

  // Grouped by dimension (task -> bug -> story), newest first within each group, bug group folds past 3.
  const groups = findAll(tree, n => n.props && 'data-tapd-group' in n.props)
  assert.deepEqual(groups.map(g => g.props['data-tapd-group']), ['task', 'bug', 'story'])

  const taskAnchors = findAll(groups[0], n => n.type === 'a')
  assert.equal(taskAnchors.length, 1)
  assert.equal(taskAnchors[0].props.href, taskViewUrl)
  assert.equal(textOf(taskAnchors[0]), '任务 #9988')

  const bugAnchors = findAll(groups[1], n => n.type === 'a')
  assert.equal(bugAnchors.length, 3, 'bug group folds past 3 items')
  assert.equal(bugAnchors[0].props.href, bugtraceUrl)
  assert.equal(textOf(bugAnchors[0]), '缺陷 #1170139249001001234')
  assert.equal(bugAnchors[0].props['aria-label'], '缺陷 #1170139249001001234')
  // Bug icon is inline SVG inside .kode-tapd-symbol.
  const bugSymbol = findOne(bugAnchors[0], n => n.props?.className === 'kode-tapd-symbol')
  assert.equal(findOne(bugSymbol, n => n.type === 'svg')?.type, 'svg')
  assert.equal(bugAnchors[1].props.href, bugDetailUrl2)
  assert.equal(bugAnchors[2].props.href, bugDetailUrl1)

  const storyAnchors = findAll(groups[2], n => n.type === 'a')
  assert.equal(storyAnchors.length, 1)
  assert.equal(storyAnchors[0].props.href, storyFeUrl)
  assert.equal(textOf(storyAnchors[0]), '需求 #1170139249001002222')

  assert.equal(folds.at(-1).label, '显示另外 1 项')
  folds.at(-1).onToggle()
  tree = draw()
  const expandedBugGroup = findOne(tree, n => n.props?.['data-tapd-group'] === 'bug')
  const expandedBugAnchors = findAll(expandedBugGroup, n => n.type === 'a')
  assert.equal(expandedBugAnchors.length, 4)
  assert.equal(textOf(expandedBugAnchors[3]), '缺陷 #789')
  assert.equal(folds.at(-1).label, '收起')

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
  // Ordered by dimension groups: task -> bug -> story.
  let anchors = findAll(draw(), n => n.type === 'a')
  assert.deepEqual(anchors.map(a => textOf(a)), ['修复 构建 脚本', '缺陷 #556677', '需求 #456'])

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
      ['修复 构建 脚本', '任务，修复 构建 脚本，开发中'],
      ['登录态过期偶发白屏', '缺陷，登录态过期偶发白屏，已解决'],
      ['资料卡 TAPD 状态对齐', '需求，资料卡 TAPD 状态对齐，已实现'],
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

test('supports top dimension filter pills with toggle/all reset, empty dimension copy, and partner-board semantics', async () => {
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

  const filterBar = findOne(tree, n => n.props?.role === 'group' && n.props?.['aria-label'] === '按类型筛选')
  assert.ok(filterBar, 'filter bar exposes role=group and accessible label')
  const pills = root => findAll(root, n => n.type === 'button' && n.props && 'data-tapd-filter' in n.props)
  const pillByKey = (root, key) => pills(root).find(p => p.props['data-tapd-filter'] === key)

  // Initial state: 全部 active, 任务=0 / 缺陷=2 / 需求=1, and no 其他 pill when no unknown types exist.
  assert.deepEqual(pills(tree).map(p => [p.props['data-tapd-filter'], textOf(p), p.props['aria-pressed']]), [
    ['all', '全部 3', true],
    ['task', '任务 0', false],
    ['bug', '缺陷 2', false],
    ['story', '需求 1', false],
  ])
  assert.deepEqual(findAll(tree, n => n.props && 'data-tapd-group' in n.props).map(g => g.props['data-tapd-group']), ['bug', 'story'])

  // Click 缺陷 -> filters to bug only.
  pillByKey(tree, 'bug').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], false)
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], true)
  assert.deepEqual(findAll(tree, n => n.props && 'data-tapd-group' in n.props).map(g => g.props['data-tapd-group']), ['bug'])
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['内存泄漏', '白屏问题'])

  // Click 缺陷 again -> toggles back to 全部.
  pillByKey(tree, 'bug').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], false)
  assert.deepEqual(findAll(tree, n => n.props && 'data-tapd-group' in n.props).map(g => g.props['data-tapd-group']), ['bug', 'story'])

  // Click empty dimension 任务 0 -> shows empty state copy.
  pillByKey(tree, 'task').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'task').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'a').length, 0)
  assert.equal(textOf(findOne(tree, n => /\bkode-tapd-empty\b/.test(n.props?.className ?? ''))), '当前筛选条件下暂无单据。')

  // Click 全部 -> restores full grouped view.
  pillByKey(tree, 'all').props.onClick()
  tree = draw()
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'a').length, 3)

  draw.unmount()
  h.restore()
})

test('classifies unknown/custom TAPD types into 其他 fallback dimension and recovers cleanly when last 其他 ticket is dismissed', async () => {
  const transport = makeTransport('local', async url => {
    if (String(url).startsWith('/api/kode/tapd-dismiss')) return response(200, { removed: true })
    return response(200, { rows: [] })
  })
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const iterationUrl = 'https://tapd.woa.com/70139249/iterations/card_view/42'
  const epicUrl = 'https://tapd.cn/123/story/detail/88'
  const taskUrl = 'https://tapd.cn/123/task/detail/7'
  const links = [
    { url: taskUrl, title: '构建流水线', status: 'developing', devices: [] },
    { url: iterationUrl, devices: [] },
    { url: epicUrl, type: 'epic', title: '年度路线图', status: 'planning', devices: [] },
  ]
  const draw = h.mount(TapdSection, {
    sessionId: 'sess-other',
    useProjection: key => key === 'kodeTapdLinks' ? links : undefined,
    renderFactorySlot: () => null,
  })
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
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['年度路线图', '其他 #42'])

  // Dismiss both 其他 items while filtered to 其他 -> pill disappears and filter falls back to 全部 without orphaned state.
  findAll(tree, n => n.props?.['data-row-part'] === 'remove')[0].props.onClick({})
  await flush()
  tree = draw()
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['其他 #42'])

  findAll(tree, n => n.props?.['data-row-part'] === 'remove')[0].props.onClick({})
  await flush()
  tree = draw()
  assert.equal(pillByKey(tree, 'other'), undefined, '其他 pill hides when count drops to 0')
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'activeFilter resets to all cleanly')
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['构建流水线'])

  draw.unmount()
  h.restore()
})

test('resets active dimension filter immediately on session switch and host switch without stale empty state', async () => {
  const transport = makeTransport('local', async () => response(200, { rows: [] }))
  const h = createHarness({ transport })
  const TapdSection = h.entryById('kode-tapd-links').component

  const bySession = {
    'sess-a': [
      { url: 'https://tapd.cn/123/bug/detail/1', title: '会话A缺陷', devices: [] },
      { url: 'https://tapd.cn/123/task/detail/2', title: '会话A任务', devices: [] },
    ],
    'sess-b': [
      { url: 'https://tapd.cn/123/story/detail/3', title: '会话B需求', devices: [] },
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
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话A缺陷'])

  // Switch to sess-b (which has NO bugs): very first render immediately shows 全部 with 会话B需求!
  tree = draw(makeProps('sess-b'))
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'session switch resets filter on first render')
  assert.equal(pillByKey(tree, 'bug').props['aria-pressed'], false)
  assert.deepEqual(findAll(tree, n => n.type === 'a').map(a => textOf(a)), ['会话B需求'])

  // Switch back to sess-a: filter remains reset to 全部 (does not leak prior sess-a filter).
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true)
  assert.equal(findAll(tree, n => n.type === 'a').length, 2)

  // Filter to 任务 on local, then switch host to ssh-m4 on same sessionId -> resets to 全部 immediately.
  pillByKey(tree, 'task').props.onClick()
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'task').props['aria-pressed'], true)
  transport.current = 'ssh-m4'
  transport.emit()
  tree = draw(makeProps('sess-a'))
  assert.equal(pillByKey(tree, 'all').props['aria-pressed'], true, 'host switch resets filter on first render')
  assert.equal(findAll(tree, n => n.type === 'a').length, 2)

  draw.unmount()
  h.restore()
})

test('bundled client stylesheet includes light/dark [data-ticket-tone], .kode-tapd-remove*, and kanban board styles', () => {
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
  assert.match(source, /\.kode-tapd-board\{display:flex;flex-direction:column;gap:8px;min-width:0\}/)
  assert.match(source, /\.kode-tapd-counts\{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:0 6px\}/)
  assert.match(source, /\.kode-tapd-group\{[^}]*background:var\(--dsw-alias-bg-module-platform\)/)
  assert.match(source, /\.kode-tapd-group\.is-blue\{/)
  assert.match(source, /\.kode-tapd-group\.is-rose\{/)
  assert.match(source, /\.kode-tapd-group\.is-green\{/)
  assert.match(source, /body\[data-ds-dark-theme\] \.kode-tapd-filter-pill\.is-blue\{/)
})
