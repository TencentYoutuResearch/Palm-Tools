import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { installSidebarBrowserAgent } from '../packages/browser/agent-page.js'
import { pageOperation } from '../packages/browser/agent-page-dom.js'

function observable(first) {
  let value = first
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    set(next) { value = next; for (const listener of listeners) listener() },
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
  }
}

test('sidebar polling owns its host and tab, discards old references, reports Chinese/structured errors, and stops when hidden', { timeout: 3000 }, async t => {
  const url = 'https://example.com/'
  const current = observable({ key: 'session-a' })
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'hidden'
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Browser agent must use the captured Kode host') })
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const calls = [], seenAgent = []
  let pendingPoll, resolveResult, cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(path, init, host) {
      assert.equal(path, '/api/kode/browser-agent')
      assert.equal(init.headers['x-kode-browser-agent'], '1')
      const body = JSON.parse(init.body)
      calls.push({ host, ...body })
      if (body.action === 'poll') {
        return new Promise((resolve, reject) => {
          const abort = () => { pendingPoll = undefined; reject(init.signal.reason) }
          init.signal.addEventListener('abort', abort, { once: true })
          pendingPoll = command => {
            init.signal.removeEventListener('abort', abort)
            resolve(Response.json({ command }))
          }
        })
      }
      if (body.action === 'result') resolveResult(body)
      return new Response(null, { status: 204 })
    },
  }
  let tab = { id: 'tab-a', kind: 'browser' }
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    active: () => tab,
    isExpanded: () => true,
  }
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent({ inject(names, install) { install(scope) }, sidebarRight }, () => ({ ok: true }))
  t.after(() => {
    cleanup()
    delete globalThis.document
    delete globalThis.location
  })
  let writeStarted, finishWrite, pressChanged = false
  const fakePage = name => ({ frame: {
    agentReady: true,
    getSnapshot: () => ({ target: { url }, loading: false }),
    agent(kind, data) {
      seenAgent.push({ name, kind, data })
      if (data.input?.action === 'snapshot') return { title: name, text: name, url, documentId: 42, elements: [{ label: 'Open', role: 'button', identity: 'button' }] }
      if (data.input?.action === 'type') return new Promise(resolve => { finishWrite = resolve; writeStarted() })
      if (kind === 'screenshot' || kind === 'key' && pressChanged) return { changed: true }
      return { ok: true }
    },
  } })
  const a = new AbortController(), b = new AbortController()
  bind('session-a', { tabId: 'tab-a', signal: a.signal }, fakePage('first page'))
  bind('session-a', { tabId: 'tab-b', signal: b.signal }, fakePage('second tab'))
  const send = async (request, expiresAt = Date.now() + 5000) => {
    while (!pendingPoll) await new Promise(resolve => setImmediate(resolve))
    const delivered = new Promise(resolve => { resolveResult = resolve })
    const poll = pendingPoll
    pendingPoll = undefined
    poll({ id: 'command-1', request, expiresAt })
    return delivered
  }
  assert.deepEqual(calls, [])
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  const snapshot = await send({ action: 'snapshot' })
  const ref = snapshot.result.elements[0].ref
  assert.equal(snapshot.result.title, 'first page')
  const click = await send({ action: 'click', ref })
  assert.deepEqual(click.result, { ok: true })
  assert.equal(seenAgent.at(-1).data.input.ref.snapshotId, seenAgent[0].data.input.snapshotId)

  a.abort()
  bind('session-a', { tabId: 'tab-a', signal: new AbortController().signal }, fakePage('reopened page'))
  // Ordinary errors stay short Simplified Chinese strings
  assert.equal(typeof (await send({ action: 'click', ref })).error, 'string')
  assert.match((await send({ action: 'click', ref })).error, /重新获取侧栏浏览器页面快照/)
  const reopened = (await send({ action: 'snapshot' })).result
  assert.equal(reopened.title, 'reopened page')
  const writing = new Promise(resolve => { writeStarted = resolve })
  const write = send({ action: 'type', text: 'origin tab' })
  await writing
  tab = { id: 'tab-b', kind: 'browser' }
  finishWrite({ ok: true })
  assert.match((await write).error, /标签页已切换/)
  assert.match((await send({ action: 'click', ref: reopened.elements[0].ref })).error, /重新获取侧栏浏览器页面快照/)
  assert.equal((await send({ action: 'snapshot' })).result.title, 'second tab')
  assert.match((await send({ action: 'screenshot' })).error, /页面已发生变化/)
  pressChanged = true
  assert.match((await send({ action: 'press', key: 'Enter' })).error, /页面已发生变化/)
  // Known expired timeout returns structured error object
  const expiredPress = await send({ action: 'press', key: 'Enter' }, Date.now() - 1)
  assert.equal(expiredPress.error.code, 'OP_TIMEOUT')
  assert.match(expiredPress.error.message, /已过期/)

  const oldClient = calls[0].clientId
  hostState.set({ current: 'ssh-test', switching: true })
  assert.equal(calls.at(-1).action, 'release')
  assert.equal(calls.at(-1).host, 'local')
  assert.equal(calls.at(-1).clientId, oldClient)
  current.set({ key: 'session-b' })
  hostState.set({ current: 'ssh-test', switching: false })
  assert.equal(calls.at(-1).action, 'poll')
  assert.equal(calls.at(-1).host, 'ssh-test')
  assert.equal(calls.at(-1).sessionId, 'session-b')
  assert.notEqual(calls.at(-1).clientId, oldClient)
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls.at(-1).action, 'release')
  assert.equal(calls.at(-1).host, 'ssh-test')
})

test('navigate expands sidebar first, non-navigation auto-focuses/expands and waits for live race, and missing tab reports structured NO_TAB', { timeout: 4000 }, async t => {
  const current = observable({ key: 'session-nav' })
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  let pendingPoll, resolveResult, cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init) {
      const body = JSON.parse(init.body)
      if (body.action === 'poll') {
        return new Promise((resolve, reject) => {
          const abort = () => { pendingPoll = undefined; reject(init.signal.reason) }
          init.signal.addEventListener('abort', abort, { once: true })
          pendingPoll = command => {
            init.signal.removeEventListener('abort', abort)
            resolve(Response.json({ command }))
          }
        })
      }
      if (body.action === 'result') resolveResult(body)
      return new Response(null, { status: 204 })
    },
  }

  let expanded = false
  let active = { id: 'tab-files', kind: 'files' }
  const tabs = [active]
  const events = []
  let boundRef
  let liveFlag = true
  const sidebarRight = {
    commandTarget: () => ({ sessionId: 'session-nav' }),
    active: () => active,
    tabsIn: () => tabs,
    isExpanded: () => expanded,
    toggleExpanded() { expanded = !expanded; events.push(`toggleExpanded:${expanded}`) },
    focus(tabId) {
      events.push(`focus:${tabId}`)
      const found = tabs.find(item => item.id === tabId)
      if (found) active = found
    },
    openTab(kind, opts) {
      events.push(`openTab:${kind}:expanded=${expanded}`)
      const next = { id: 'tab-browser-1', kind }
      tabs.push(next)
      active = next
      const url = opts.params.url
      const page = {
        frame: {
          get agentReady() { return liveFlag },
          getSnapshot: () => ({
            address: 'observed',
            target: { url, title: 'Opened' },
            loading: false,
            navState: { statusCode: 200, initialUrl: url, finalUrl: url, redirectChain: [], domReady: true, settled: true, authSignal: null },
          }),
          loadUrl(target) { events.push(`loadUrl:${target.url}`) },
          agent(_kind, data) {
            if (data.input?.action === 'snapshot') return { title: 'Opened', text: 'OK', url, documentId: 7, elements: [] }
            return { ok: true }
          },
        },
      }
      boundRef('session-nav', { tabId: next.id, signal: new AbortController().signal }, page)
    },
  }
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  boundRef = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    href => ({ ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } }),
  )
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location })

  const send = async (request, expiresAt = Date.now() + 8000) => {
    while (!pendingPoll) await new Promise(resolve => setImmediate(resolve))
    const delivered = new Promise(resolve => { resolveResult = resolve })
    const poll = pendingPoll
    pendingPoll = undefined
    poll({ id: 'cmd-1', request, expiresAt })
    return delivered
  }

  // 1. Snapshot with no browser tab reports structured NO_TAB object
  const noTab = await send({ action: 'snapshot' })
  assert.deepEqual(noTab.error, {
    code: 'NO_TAB',
    message: 'NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址。',
  })

  // 2. Navigate expands sidebar BEFORE calling openTab
  const nav = await send({ action: 'navigate', url: 'https://example.org/docs' })
  assert.deepEqual(nav.result, { url: 'https://example.org/docs', title: 'Opened' })
  assert.equal(events[0], 'toggleExpanded:true')
  assert.equal(events[1], 'openTab:browser:expanded=true')

  // 3. Collapse sidebar & switch active tab to files; snapshot auto-switches back to browser tab and expands
  expanded = false
  active = tabs[0]
  const snap = await send({ action: 'snapshot' })
  assert.equal(snap.result.title, 'Opened')
  assert.equal(expanded, true)
  assert.equal(active.id, 'tab-browser-1')
  assert.ok(events.includes('focus:tab-browser-1'))

  // 4. Already-expanded active browser tab transiently not live (remount race) waits briefly instead of failing
  liveFlag = false
  setTimeout(() => { liveFlag = true }, 80)
  const recovered = await send({ action: 'snapshot' })
  assert.equal(recovered.result.title, 'Opened')
})

test('structured error objects sanitize query strings, never leak raw DOMException, and include loginHost for AUTH_REQUIRED', { timeout: 5000 }, async t => {
  const current = observable({ key: 'session-err' })
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  let pendingPoll, resolveResult, cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init) {
      const body = JSON.parse(init.body)
      if (body.action === 'poll') {
        return new Promise((resolve, reject) => {
          const abort = () => { pendingPoll = undefined; reject(init.signal.reason) }
          init.signal.addEventListener('abort', abort, { once: true })
          pendingPoll = command => {
            init.signal.removeEventListener('abort', abort)
            resolve(Response.json({ command }))
          }
        })
      }
      if (body.action === 'result') resolveResult(body)
      return new Response(null, { status: 204 })
    },
  }
  const sidebarRight = {
    commandTarget: () => ({ sessionId: 'session-err' }),
    active: () => ({ id: 'tab-e', kind: 'browser' }),
    isExpanded: () => true,
  }
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  let mode = 'timeout'
  const bind = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    href => ({ ok: true, target: { kind: 'https', url: href, title: 'Slow' } }),
  )
  bind('session-err', { tabId: 'tab-e', signal: new AbortController().signal }, {
    frame: {
      agentReady: true,
      getSnapshot: () => ({
        target: { url: 'https://slow.example.com/report?secret=123' },
        loading: false,
        navState: mode === 'auth' ? {
          authSignal: {
            code: 'AUTH_REQUIRED',
            url: 'https://bcp.passport.woa.com/login',
            loginHost: 'bcp.passport.woa.com',
            message: 'AUTH_REQUIRED：页面已重定向至统一认证/SSO 登录页（https://bcp.passport.woa.com/login），请先在桌面侧栏手动完成登录后重试。',
          },
        } : undefined,
      }),
      loadUrl() {},
      agent() {
        return Promise.reject(new DOMException('The signal has been aborted: signal timed out', 'TimeoutError'))
      },
    },
  })
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location })

  const send = async (request, expiresAt = Date.now() + 5000) => {
    while (!pendingPoll) await new Promise(resolve => setImmediate(resolve))
    const delivered = new Promise(resolve => { resolveResult = resolve })
    const poll = pendingPoll
    pendingPoll = undefined
    poll({ id: 'cmd-err', request, expiresAt })
    return delivered
  }

  // 1. TimeoutError -> structured OP_TIMEOUT with sanitized URL (no ?secret=123, no DOMException)
  const timeoutRes = await send({ action: 'snapshot' })
  assert.equal(timeoutRes.error.code, 'OP_TIMEOUT')
  assert.equal(timeoutRes.error.url, 'https://slow.example.com/report')
  assert.ok(!timeoutRes.error.message.includes('secret=123'))
  assert.ok(!/DOMException|signal timed out/i.test(timeoutRes.error.message))

  // 2. AUTH_REQUIRED -> structured object with loginHost + sanitized URL
  mode = 'auth'
  const authRes = await send({ action: 'snapshot' })
  assert.equal(authRes.error.code, 'AUTH_REQUIRED')
  assert.equal(authRes.error.url, 'https://bcp.passport.woa.com/login')
  assert.equal(authRes.error.loginHost, 'bcp.passport.woa.com')

  // 3. NAV_FORBIDDEN / NAV_NETWORK / NAV_CERTIFICATE -> structured objects with sanitized URL
  for (const [code, label] of [
    ['NAV_FORBIDDEN', '目标页面拒绝访问（HTTP 403，当前地址：https://denied.example.com/p?x=1）'],
    ['NAV_NETWORK', '页面加载失败（ERR_NAME_NOT_RESOLVED，地址：https://nx.example.com/a?b=2）'],
    ['NAV_CERTIFICATE', '页面加载失败（ERR_CERT_AUTHORITY_INVALID，地址：https://cert.example.com/c?d=3）'],
  ]) {
    mode = 'nav'
    const navPage = {
      frame: {
        agentReady: true,
        getSnapshot: () => ({
          target: { url: 'https://slow.example.com/report?secret=123' },
          loading: false,
          error: { code: -1, description: `${code}：${label}` },
        }),
        loadUrl() {},
        agent() { return { ok: true } },
      },
    }
    bind('session-err', { tabId: 'tab-e', signal: new AbortController().signal }, navPage)
    const navRes = await send({ action: 'navigate', url: 'https://slow.example.com/report?secret=123' })
    assert.equal(navRes.error.code, code)
    assert.ok(!navRes.error.url.includes('?'))
  }
})

test('desktop host-level background worker persists across visibilityState hidden, clamps near-expiry timeoutMs, and routes ephemeral commands', { timeout: 4000 }, async t => {
  const current = observable({ key: 'session-fg' })
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'hidden'
  const nativeCalls = []
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('http://127.0.0.1:43100/'), configurable: true },
    kodeDesktop: {
      value: {
        browser: {
          async request(action, data) {
            nativeCalls.push({ action, ...data })
            if (data.op === 'navigate') return { url: data.url, title: 'Offscreen Title' }
            if (data.op === 'snapshot') return { url: 'https://public.example.com/', title: 'Offscreen Title', text: 'Hi', elements: [] }
            return { ok: true }
          },
          onState: () => () => {},
        },
      },
      configurable: true,
    },
  })
  const calls = []
  let bgPoll, resolveBgResult, cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init, host) {
      const body = JSON.parse(init.body)
      calls.push({ host, ...body })
      if (body.action === 'poll' && body.scope === 'background') {
        return new Promise((resolve, reject) => {
          const abort = () => { bgPoll = undefined; reject(init.signal.reason) }
          init.signal.addEventListener('abort', abort, { once: true })
          bgPoll = command => {
            init.signal.removeEventListener('abort', abort)
            resolve(Response.json({ command }))
          }
        })
      }
      if (body.action === 'result' && body.scope === 'background') resolveBgResult(body)
      return new Response(null, { status: 204 })
    },
  }
  const scope = {
    uiSession: { adapter: { current } }, kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight: {} },
    (href, origin) => new URL(href).origin === origin ? { ok: false } : { ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } },
  )
  t.after(() => {
    cleanup?.()
    delete globalThis.document
    delete globalThis.location
    delete globalThis.kodeDesktop
  })

  // Even while document.visibilityState === 'hidden', background worker registers immediately!
  while (!bgPoll) await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.filter(c => c.scope === 'background' && c.action === 'poll').length, 1)
  assert.equal(calls.filter(c => !c.scope).length, 0, 'foreground lease must stay inactive while hidden')

  // Toggling visibilityState hidden -> visible -> hidden must NOT release the background worker
  doc.visibilityState = 'visible'
  doc.dispatchEvent(new Event('visibilitychange'))
  doc.visibilityState = 'hidden'
  doc.dispatchEvent(new Event('visibilitychange'))
  assert.equal(calls.filter(c => c.scope === 'background' && c.action === 'release').length, 0)

  // Route non-foreground WeCom session with ephemeral: true
  const delivered = new Promise(resolve => { resolveBgResult = resolve })
  const deliver = bgPoll
  bgPoll = undefined
  deliver({
    id: 'bg-cmd-1',
    sessionId: 'wecom-ext-42',
    ephemeral: true,
    request: { action: 'navigate', url: 'https://public.example.com/' },
    expiresAt: Date.now() + 20000,
  })
  const res = await delivered
  assert.deepEqual(res.result, { url: 'https://public.example.com/', title: 'Offscreen Title' })
  assert.equal(res.targetSessionId, 'wecom-ext-42')
  assert.equal(nativeCalls[0].action, 'background')
  assert.equal(nativeCalls[0].sessionId, 'wecom-ext-42')
  assert.equal(nativeCalls[0].ephemeral, true)
  assert.ok(nativeCalls[0].timeoutMs > 15000 && nativeCalls[0].timeoutMs <= 20000)

  // Near-expiry (< 1500ms) clamps timeoutMs to actual remaining ms instead of inflating to 1500ms
  while (!bgPoll) await new Promise(resolve => setImmediate(resolve))
  const nearExpiry = new Promise(resolve => { resolveBgResult = resolve })
  const deliverNear = bgPoll
  bgPoll = undefined
  deliverNear({
    id: 'bg-cmd-near',
    sessionId: 'wecom-ext-42',
    ephemeral: true,
    request: { action: 'snapshot' },
    expiresAt: Date.now() + 450,
  })
  await nearExpiry
  assert.ok(nativeCalls[1].timeoutMs > 0 && nativeCalls[1].timeoutMs <= 460, `expected clamped timeoutMs <= 460, got ${nativeCalls[1].timeoutMs}`)

  // Application origin is blocked with structured FORBIDDEN_ORIGIN object
  while (!bgPoll) await new Promise(resolve => setImmediate(resolve))
  const blocked = new Promise(resolve => { resolveBgResult = resolve })
  const deliverBlocked = bgPoll
  bgPoll = undefined
  deliverBlocked({
    id: 'bg-cmd-2',
    sessionId: 'wecom-ext-42',
    ephemeral: true,
    request: { action: 'navigate', url: 'http://127.0.0.1:43100/private?token=abc' },
    expiresAt: Date.now() + 20000,
  })
  const blockedRes = await blocked
  assert.equal(blockedRes.error.code, 'FORBIDDEN_ORIGIN')
  assert.equal(blockedRes.error.url, 'http://127.0.0.1:43100/private')
  assert.match(blockedRes.error.message, /不支持访问 DSH 自身地址/)

  // Host switching releases the background worker cleanly
  hostState.set({ current: 'ssh-1', switching: true })
  assert.equal(calls.filter(c => c.scope === 'background' && c.action === 'release').length, 1)
})

test('fixed DOM operations select the original element after reorder, reject detached/stale refs, and return Chinese errors', () => {
  const events = []
  class ElementMock {
    id = ''
    isConnected = true
    localName = 'button'
    innerText = 'Duplicate'
    disabled = false
    fileInput = false
    constructor(key) { this.key = key }
    click() { events.push(this.key) }
    getAttribute() { return null }
    getClientRects() { return [{}] }
    closest() { return null }
    matches(selector) {
      if (selector.includes(':disabled')) return this.disabled
      if (selector === 'input[type=file]') return this.fileInput
      return selector.startsWith('a[href]')
    }
    scrollIntoView() {}
    focus() {}
  }
  const first = new ElementMock('first'), second = new ElementMock('second')
  const fileEl = new ElementMock('file'); fileEl.fileInput = true
  let elements = [first, second, fileEl]
  const url = 'https://example.com/'
  const context = vm.createContext({
    location: { href: url }, performance: { timeOrigin: 53 }, HTMLElement: ElementMock,
    window: {}, getComputedStyle: () => ({ visibility: 'visible' }), NodeFilter: { SHOW_ELEMENT: 1 },
    document: { body: {}, activeElement: first, createTreeWalker: () => {
      const iterator = elements[Symbol.iterator]()
      return { nextNode: () => iterator.next().value }
    } },
  })
  const invoke = vm.runInContext('(' + pageOperation.toString() + ')', context)
  const snapshot = invoke({ action: 'snapshot', expected: { url }, snapshotId: 'first-snapshot' })
  const ref = { index: 0, identity: snapshot.elements[0].identity, snapshotId: 'first-snapshot' }
  const fileRef = { index: 2, identity: snapshot.elements[2].identity, snapshotId: 'first-snapshot' }
  elements = [second, first, fileEl]
  assert.equal(invoke({ action: 'click', expected: { url, documentId: 53 }, ref }).ok, true)
  assert.deepEqual(events, ['first'])
  assert.match(invoke({ action: 'click', expected: { url, documentId: 53 }, ref: fileRef }).error, /不支持点击文件上传控件/)
  assert.match(invoke({ action: 'type', expected: { url }, text: 'abc' }).error, /可编辑的输入框/)
  first.disabled = true
  assert.match(invoke({ action: 'click', expected: { url, documentId: 53 }, ref }).error, /已禁用/)
  first.disabled = false
  first.isConnected = false
  assert.equal(invoke({ action: 'click', expected: { url }, ref }).changed, true)
  invoke({ action: 'snapshot', expected: { url }, snapshotId: 'second-snapshot' })
  assert.equal(invoke({ action: 'click', expected: { url }, ref }).changed, true)
  assert.equal(invoke({ action: 'snapshot', expected: { url: 'https://wrong.example/' }, snapshotId: 'wrong' }).changed, true)
  assert.deepEqual(events, ['first'])
})

test('idle sessions without sidebar browser tabs do not hold long-poll connections', { timeout: 3000 }, async t => {
  const current = observable({ key: 'session-idle' })
  const statusStore = observable(new Map([['session-idle', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const calls = []
  let cleanup
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    fetch(_path, init) {
      const body = JSON.parse(init.body)
      calls.push(body.action)
      if (body.action === 'poll') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    },
  }
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent({ inject(_names, install) { install(scope) }, sidebarRight: {} }, () => ({ ok: true }))
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location })

  assert.deepEqual(calls, [], 'idle session with no sidebar browser tab must not poll')
  statusStore.set(new Map([['session-idle', { running: true }]]))
  assert.deepEqual(calls, ['poll'], 'running session connects immediately')
  statusStore.set(new Map([['session-idle', { running: false }]]))
  assert.deepEqual(calls, ['poll', 'release'], 'returning to idle releases the poll')

  const tab = new AbortController()
  bind('session-idle', { tabId: 'tab-1', signal: tab.signal }, { frame: {} })
  assert.deepEqual(calls, ['poll', 'release', 'poll'], 'opening a sidebar browser tab connects even when idle')
  tab.abort()
  assert.deepEqual(calls, ['poll', 'release', 'poll', 'release'], 'closing the sidebar browser tab releases when idle')
})
