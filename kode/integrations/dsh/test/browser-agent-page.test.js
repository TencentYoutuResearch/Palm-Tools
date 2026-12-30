import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { installSidebarBrowserAgent } from '../packages/browser/agent-page.js'
import { pageOperation } from '../packages/browser/agent-page-dom.js'
import { installSessionNotifications } from '../packages/transport/notifications.js'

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
  const calls = [], seenAgent = [], cdp = []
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
      if (body.action === 'browser-use') return Response.json({ handled: false })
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
    async startAgentCdp(sessionId) {
      cdp.push(['start', sessionId])
      return { wsUrl: 'ws://127.0.0.1:9876/one-shot', targetId: 'target' }
    },
    async stopAgentCdp(sessionId) { cdp.push(['stop', sessionId]) },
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
  const send = async (request, expiresAt = Date.now() + 5000, metadata = {}) => {
    while (!pendingPoll) await new Promise(resolve => setImmediate(resolve))
    const delivered = new Promise(resolve => { resolveResult = resolve })
    const poll = pendingPoll
    pendingPoll = undefined
    poll({ id: 'command-1', request, expiresAt, ...metadata })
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
  assert.match((await send({ action: 'screenshot' }, undefined, { browserUse: true, ephemeral: false })).error, /页面已发生变化/)
  assert.deepEqual(cdp, [['start', 'session-a'], ['stop', 'session-a']])
  assert.deepEqual(calls.find(call => call.action === 'browser-use').endpoint,
    { wsUrl: 'ws://127.0.0.1:9876/one-shot', targetId: 'target' })
  assert.match((await send({ action: 'screenshot' }, undefined, { browserUse: true, ephemeral: true })).error, /页面已发生变化/)
  assert.equal(cdp.length, 2)
  assert.equal(calls.filter(call => call.action === 'browser-use').length, 1)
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

test('collapsed sidebar idle foreground session registers bySession lease with SSE wake channel or desktop browser and auto-expands on navigate', { timeout: 5000 }, async t => {
  const current = observable({ key: 'session-collapsed' })
  const statusStore = observable(new Map([['session-collapsed', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const calls = []
  let queuedCommand = null
  let resolveResult
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init, host) {
      const body = JSON.parse(init.body)
      calls.push({ host, ...body })
      if (body.action === 'poll') {
        if (body.nonBlocking) {
          const command = queuedCommand
          queuedCommand = null
          return Response.json({ command, nonBlocking: true })
        }
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      if (body.action === 'result') resolveResult?.(body)
      return new Response(null, { status: 204 })
    },
  }
  const commandListeners = new Set(), stateListeners = new Set()
  let sseReady = false
  const notifications = {
    supports: (host, feature) => sseReady && host === 'local' && feature === 'browser_agent_command',
    onBrowserAgentCommand: fn => { commandListeners.add(fn); return () => commandListeners.delete(fn) },
    onStreamState: fn => { stateListeners.add(fn); return () => stateListeners.delete(fn) },
  }
  let expanded = false
  let active = { id: 'tab-guide', kind: 'guide' }
  const tabs = [active]
  const events = []
  let boundRef
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    active: () => active,
    tabsIn: () => tabs,
    isExpanded: () => expanded,
    toggleExpanded() { expanded = !expanded; events.push(`toggleExpanded:${expanded}`) },
    openTab(kind, opts) {
      events.push(`openTab:${kind}:${opts.params.url}`)
      const next = { id: 'tab-browser-collapsed', kind }
      tabs.push(next)
      active = next
      const url = opts.params.url
      boundRef('session-collapsed', { tabId: next.id, signal: new AbortController().signal }, {
        frame: {
          agentReady: true,
          getSnapshot: () => ({
            address: 'observed',
            target: { url, title: 'SSO Portal' },
            loading: false,
            navState: { statusCode: 200, initialUrl: url, finalUrl: url, redirectChain: [], domReady: true, settled: true, authSignal: null },
          }),
          loadUrl() {},
          agent: () => ({ ok: true }),
        },
      })
    },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  boundRef = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    href => ({ ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } }),
  )
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location; delete globalThis.kodeDesktop })

  // Before SSE wake channel announces capability, idle session does not park a blocking long-poll
  assert.equal(calls.length, 0)

  // Once SSE announces browser_agent_command, idle collapsed session immediately registers non-blocking foreground lease
  sseReady = true
  for (const fn of stateListeners) fn('local', 'connected')
  for (let i = 0; i < 20 && !calls.some(c => c.action === 'poll' && c.nonBlocking); i++) {
    await new Promise(resolve => setImmediate(resolve))
  }
  const fgPoll = calls.find(c => c.action === 'poll' && c.sessionId === 'session-collapsed' && !c.scope)
  assert.ok(fgPoll, 'foreground lease must register for idle collapsed session once wake channel is ready')
  assert.equal(fgPoll.nonBlocking, true)

  // Deliver navigate via wake event; sidebar auto-expands and opens target URL
  const delivered = new Promise(resolve => { resolveResult = resolve })
  queuedCommand = {
    id: 'cmd-collapsed-nav',
    request: { action: 'navigate', url: 'https://portal.example.com/dashboard' },
    expiresAt: Date.now() + 8000,
  }
  for (const fn of commandListeners) fn('local', { sessionId: 'session-collapsed', clientId: fgPoll.clientId })
  const res = await delivered
  assert.deepEqual(res.result, { url: 'https://portal.example.com/dashboard', title: 'SSO Portal' })
  assert.equal(expanded, true)
  assert.equal(events[0], 'toggleExpanded:true')
  assert.equal(events[1], 'openTab:browser:https://portal.example.com/dashboard')
  cleanup()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(stateListeners.size, 0)
  assert.equal(commandListeners.size, 0)

  // Desktop Electron mode: even without SSE ready, visible idle collapsed session registers foreground lease immediately
  const desktopCalls = []
  Object.defineProperty(globalThis, 'kodeDesktop', {
    value: { browser: { request: async () => ({ ok: true }), onState: () => () => {} } },
    configurable: true,
  })
  let desktopCleanup
  const desktopTransport = {
    get current() { return 'local' },
    getSnapshot: () => ({ current: 'local', switching: false }),
    subscribe: () => () => {},
    fetch(_path, init) {
      desktopCalls.push(JSON.parse(init.body))
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
      })
    },
  }
  const desktopScope = {
    uiSession: { adapter: { current: observable({ key: 'session-desktop-idle' }) }, sessionStatus: observable(new Map([['session-desktop-idle', { running: false }]])) },
    kodeTransport: desktopTransport,
    effect(install) { desktopCleanup = install() },
  }
  installSidebarBrowserAgent({ inject(_names, install) { install(desktopScope) }, sidebarRight: {} }, () => ({ ok: true }))
  assert.ok(
    desktopCalls.some(c => c.action === 'poll' && c.sessionId === 'session-desktop-idle' && !c.scope),
    'desktop mode must keep foreground bySession lease active for idle collapsed sessions',
  )
  desktopCleanup()
})

test('browser_auth_required opens login tab for matching session, deduplicates repeats, queues other sessions until switch, and ignores ephemeral or forbidden URLs', { timeout: 5000 }, async t => {
  const streams = []
  class FakeEventSource {
    constructor(path) { this.path = path; this.listeners = new Map(); this.readyState = 1; streams.push(this) }
    addEventListener(name, fn) { this.listeners.set(name, [...this.listeners.get(name) ?? [], fn]) }
    close() { this.readyState = 2 }
    emit(name, data) { for (const fn of this.listeners.get(name) ?? []) fn({ data: JSON.stringify(data) }) }
  }
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    path: (path, host) => `${host}${path}`,
    fetch(_path, init) {
      const body = JSON.parse(init.body)
      if (body.action === 'poll' && body.nonBlocking) return Promise.resolve(Response.json({ command: null, nonBlocking: true }))
      if (body.action === 'poll') {
        return new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      return Promise.resolve(new Response(null, { status: 204 }))
    },
  }
  const notifEffects = []
  const notifications = installSessionNotifications(
    { provide() {}, effect: fn => notifEffects.push(fn()) },
    transport,
    {
      EventSource: FakeEventSource,
      Notification: { permission: 'denied' },
      window: { addEventListener() {}, removeEventListener() {}, focus() {} },
      localStorage: { getItem: () => null, setItem() {} },
      setTimeout,
      clearTimeout,
    },
  )
  const localStream = streams.find(s => s.path === 'local/api/kode/notifications')
  assert.ok(localStream, 'notification stream must open for local host')
  localStream.onopen?.()
  localStream.emit('kode_capabilities', { features: ['browser_agent_command', 'browser_auth_required'] })
  assert.equal(notifications.supports('local', 'browser_auth_required'), true)

  const current = observable({ key: 'session-cur' })
  const statusStore = observable(new Map([['session-cur', { running: false }], ['session-other', { running: false }]]))
  const bySession = new Map([
    ['session-cur', { expanded: false, active: { id: 'files-1', kind: 'files' }, tabs: [{ id: 'files-1', kind: 'files' }] }],
    ['session-other', { expanded: false, active: { id: 'files-2', kind: 'files' }, tabs: [{ id: 'files-2', kind: 'files' }] }],
  ])
  const opened = []
  const loaded = []
  let boundRef
  const stateOf = () => bySession.get(current.getSnapshot().key)
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    active: () => stateOf()?.active,
    tabsIn: sessionId => bySession.get(sessionId)?.tabs ?? [],
    isExpanded: () => Boolean(stateOf()?.expanded),
    toggleExpanded() { const s = stateOf(); if (s) s.expanded = !s.expanded },
    focus(tabId) {
      const s = stateOf()
      const found = s?.tabs.find(tab => tab.id === tabId)
      if (found) s.active = found
    },
    openTab(kind, opts) {
      const sessionId = current.getSnapshot().key
      const s = stateOf()
      const next = { id: `browser-${opened.length + 1}`, kind }
      s.tabs.push(next)
      s.active = next
      opened.push({ sessionId, kind, url: opts.params.url })
      let currentUrl = opts.params.url
      boundRef(sessionId, { tabId: next.id, signal: new AbortController().signal }, {
        frame: {
          agentReady: true,
          getSnapshot: () => ({ target: { url: currentUrl }, loading: false }),
          loadUrl(target) { currentUrl = target.url; loaded.push({ sessionId, tabId: next.id, url: target.url }) },
        },
      })
    },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  boundRef = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    (href, origin) => new URL(href).origin === origin ? { ok: false } : { ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } },
  )
  t.after(() => {
    cleanup?.()
    notifEffects.forEach(fn => fn())
    delete globalThis.document
    delete globalThis.location
  })
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

  // 1. Ephemeral or non-boolean-false (fail-closed) auth events must NEVER open shared sidebar
  for (const invalidEvent of [
    { ephemeral: true },
    {},
    { ephemeral: null },
    { ephemeral: 'false' },
  ]) {
    localStream.emit('browser_auth_required', {
      sessionId: 'session-cur',
      code: 'AUTH_REQUIRED',
      url: 'https://sso.example.com/login',
      requestedUrl: 'https://internal.example.com/secret',
      loginHost: 'sso.example.com',
      ...invalidEvent,
    })
  }
  await flush()
  assert.equal(opened.length, 0)
  assert.equal(bySession.get('session-cur').expanded, false)

  // 2. Forbidden origin (DSH own origin) must NEVER open
  localStream.emit('browser_auth_required', {
    sessionId: 'session-cur',
    code: 'AUTH_REQUIRED',
    url: 'https://dsh.example/private',
    requestedUrl: 'https://dsh.example/private',
    loginHost: 'dsh.example',
    ephemeral: false,
  })
  await flush()
  assert.equal(opened.length, 0)

  // 3. Matching visible session opens & expands right sidebar to requestedUrl
  localStream.emit('browser_auth_required', {
    sessionId: 'session-cur',
    code: 'AUTH_REQUIRED',
    url: 'https://sso.example.com/login',
    requestedUrl: 'https://wiki.example.com/doc',
    loginHost: 'sso.example.com',
    ephemeral: false,
  })
  await flush()
  assert.deepEqual(opened, [{ sessionId: 'session-cur', kind: 'browser', url: 'https://wiki.example.com/doc' }])
  assert.equal(bySession.get('session-cur').expanded, true)
  assert.equal(loaded.length, 0)

  // 4. Repeated identical event within cooldown must NOT open a duplicate tab or reload
  localStream.emit('browser_auth_required', {
    sessionId: 'session-cur',
    code: 'AUTH_REQUIRED',
    url: 'https://sso.example.com/login',
    requestedUrl: 'https://wiki.example.com/doc',
    loginHost: 'sso.example.com',
    ephemeral: false,
  })
  await flush()
  assert.equal(opened.length, 1)
  assert.equal(loaded.length, 0)

  // 5. Existing browser tab already on loginHost does NOT reload and wipe user input
  boundRef('session-cur', { tabId: 'browser-1', signal: new AbortController().signal }, {
    frame: {
      agentReady: true,
      getSnapshot: () => ({ target: { url: 'https://sso.example.com/oauth/authorize' }, loading: false }),
      loadUrl(target) { loaded.push({ sessionId: 'session-cur', tabId: 'browser-1', url: target.url }) },
    },
  })
  bySession.get('session-cur').expanded = false
  localStream.emit('browser_auth_required', {
    sessionId: 'session-cur',
    code: 'AUTH_REQUIRED',
    url: 'https://sso.example.com/login',
    requestedUrl: 'https://wiki.example.com/other-doc',
    loginHost: 'sso.example.com',
    ephemeral: false,
  })
  await flush()
  assert.equal(bySession.get('session-cur').expanded, true, 'should re-expand sidebar to show login tab')
  assert.equal(loaded.length, 0, 'must not reload page already on loginHost')

  // 6. Non-current session event does NOT steal focus; switching into that session reveals it once
  localStream.emit('browser_auth_required', {
    sessionId: 'session-other',
    code: 'CAPTCHA_REQUIRED',
    url: 'https://verify.example.com/captcha',
    requestedUrl: null,
    loginHost: 'verify.example.com',
    ephemeral: false,
  })
  await flush()
  assert.equal(opened.length, 1, 'background session must not open tab in current session')
  assert.equal(bySession.get('session-other').expanded, false)

  current.set({ key: 'session-other' })
  await flush()
  assert.deepEqual(opened.at(-1), { sessionId: 'session-other', kind: 'browser', url: 'https://verify.example.com/captcha' })
  assert.equal(bySession.get('session-other').expanded, true)

  // Switching away and back must NOT re-trigger
  current.set({ key: 'session-cur' })
  await flush()
  current.set({ key: 'session-other' })
  await flush()
  assert.equal(opened.length, 2)
  assert.equal(loaded.length, 0)
})

test('unfocused window does not claim collapsed foreground lease and yields on 409 without short-loop contention until focus or tab mount', { timeout: 5000 }, async t => {
  const current = observable({ key: 'session-shared' })
  const statusStore = observable(new Map([['session-shared', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  let focused = false
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.hasFocus = () => focused
  const win = new EventTarget()
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    window: { value: win, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  let conflict = true
  const calls = []
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init) {
      const body = JSON.parse(init.body)
      calls.push(body)
      if (body.action === 'poll' && conflict) {
        return new Response(JSON.stringify({ error: '另一个窗口正在操作此会话的侧栏浏览器。' }), { status: 409 })
      }
      if (body.action === 'poll' && body.nonBlocking) {
        return Response.json({ command: null, nonBlocking: true })
      }
      return new Response(null, { status: 204 })
    },
  }
  const stateListeners = new Set()
  const notifications = {
    supports: (host, feature) => host === 'local' && feature === 'browser_agent_command',
    onBrowserAgentCommand: () => () => {},
    onStreamState: fn => { stateListeners.add(fn); return () => stateListeners.delete(fn) },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight: { tabsIn: () => [{ id: 'b1', kind: 'browser' }] } },
    () => ({ ok: true }),
  )
  t.after(() => {
    cleanup?.()
    delete globalThis.document
    delete globalThis.window
    delete globalThis.location
  })
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

  // 1. Unfocused window with collapsed/unmounted browser tab does NOT proactively claim foreground lease
  await flush()
  assert.equal(calls.length, 0, 'unfocused window must not start collapsed foreground poll')

  // 2. Focusing this window tries once; broker 409 immediately parks/yields without retrying
  focused = true
  win.dispatchEvent(new Event('focus'))
  await flush()
  assert.equal(calls.filter(c => c.action === 'poll').length, 1)
  assert.equal(calls.filter(c => c.action === 'release').length, 0, 'rejected 409 lease must not send release')

  // Status updates or SSE state notifications must NOT restart a 409 loop
  statusStore.set(new Map([['session-shared', { running: true }]]))
  for (const fn of stateListeners) fn('local', 'connected')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(calls.filter(c => c.action === 'poll').length, 1, 'foreground 409 must stay parked instead of looping')

  // 3. Once the other window leaves and user re-focuses this window, it cleanly takes over
  conflict = false
  win.dispatchEvent(new Event('focus'))
  await flush()
  assert.equal(calls.filter(c => c.action === 'poll').length, 2)

  // 4. Mounting a browser tab in this window also clears a 409 yield and re-attempts takeover
  conflict = true
  current.set({ key: 'session-shared-2' })
  await flush()
  assert.equal(calls.filter(c => c.action === 'poll' && c.sessionId === 'session-shared-2').length, 1)
  conflict = false
  const tab = new AbortController()
  bind('session-shared-2', { tabId: 'tab-mounted', signal: tab.signal }, { frame: {} })
  await flush()
  assert.equal(calls.filter(c => c.action === 'poll' && c.sessionId === 'session-shared-2').length, 2)
  tab.abort()
})

test('legacy web host without SSE wake channel or desktop browser does not start blocking poll for collapsed tabsIn/openTabs', { timeout: 3000 }, async t => {
  const current = observable({ key: 'session-legacy' })
  const statusStore = observable(new Map([['session-legacy', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.hasFocus = () => true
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
  const sidebarRight = {
    tabsIn: () => [{ id: 'collapsed-tab', kind: 'browser' }],
    openTabs: { getSnapshot: () => [{ sessionId: 'session-legacy', tabId: 'collapsed-tab', kind: 'browser' }] },
  }
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    effect(install) { cleanup = install() },
  }
  const bind = installSidebarBrowserAgent({ inject(_names, install) { install(scope) }, sidebarRight }, () => ({ ok: true }))
  t.after(() => { cleanup?.(); delete globalThis.document; delete globalThis.location })

  assert.deepEqual(calls, [], 'legacy host must not park a blocking poll for unmounted collapsed tabs')
  const tab = new AbortController()
  bind('session-legacy', { tabId: 'collapsed-tab', signal: tab.signal }, { frame: {} })
  assert.deepEqual(calls, ['poll'], 'mounted browser page on legacy host still polls')
  tab.abort()
  assert.deepEqual(calls, ['poll', 'release'])
})

test('partner main session queues multiple child auth requests in FIFO order, validates URLs, resumes idempotently, supports fallback open-session, and preserves 409 yield', { timeout: 5000 }, async t => {
  const current = observable({ key: 'partner-main' })
  const statusStore = observable(new Map([['partner-main', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  let focused = true
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.hasFocus = () => focused
  const win = new EventTarget()
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    window: { value: win, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const authListeners = new Set()
  const notifications = {
    supports: () => false,
    onBrowserAgentCommand: () => () => {},
    onStreamState: () => () => {},
    onBrowserAuthRequired: fn => { authListeners.add(fn); return () => authListeners.delete(fn) },
  }
  const emitAuth = (host, event) => { for (const fn of authListeners) fn(host, event) }

  let failResumeOnce = true
  let deferResume = null
  let failSelectOnce = false
  let pollConflict = false
  const resumeCalls = []
  const pollCalls = []
  const selectedSessions = []
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async select(host, target) {
      if (failSelectOnce) {
        failSelectOnce = false
        throw new Error('目标会话暂不可用')
      }
      selectedSessions.push({ host, ...target })
      current.set({ key: target.sessionId })
    },
    async fetch(_path, init, host) {
      const body = JSON.parse(init.body)
      if (body.action === 'poll') {
        pollCalls.push(body)
        if (pollConflict) return new Response(JSON.stringify({ error: 'conflict' }), { status: 409 })
        return Response.json({ command: null, nonBlocking: true })
      }
      if (body.action === 'auth-resume') {
        resumeCalls.push({ host, ...body })
        if (deferResume) await deferResume.promise
        if (failResumeOnce) {
          failResumeOnce = false
          return Response.json({ error: '原任务会话暂时不可达' }, { status: 502 })
        }
        return Response.json({ ok: true, deduplicated: false })
      }
      return new Response(null, { status: 204 })
    },
  }
  const openedTabs = []
  const loadedUrls = []
  const bySession = new Map()
  const sessionState = sid => {
    let s = bySession.get(sid)
    if (!s) bySession.set(sid, s = { expanded: false, tabs: [], active: null })
    return s
  }
  let boundRef
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    isExpanded: () => sessionState(current.getSnapshot().key).expanded,
    toggleExpanded: () => { const s = sessionState(current.getSnapshot().key); s.expanded = !s.expanded },
    active: () => sessionState(current.getSnapshot().key).active,
    tabsIn: sid => sessionState(sid).tabs,
    focus: id => {
      const s = sessionState(current.getSnapshot().key)
      s.active = s.tabs.find(tab => tab.id === id) ?? s.active
    },
    openTab(kind, opts = {}) {
      const sid = current.getSnapshot().key
      const s = sessionState(sid)
      const next = { id: `browser-${s.tabs.length + 1}`, kind }
      s.tabs.push(next)
      s.active = next
      let currentUrl = opts?.params?.url
      openedTabs.push({ sessionId: sid, kind, url: currentUrl })
      boundRef(sid, { tabId: next.id, signal: new AbortController().signal }, {
        frame: {
          agentReady: true,
          getSnapshot: () => ({ target: currentUrl ? { url: currentUrl } : undefined, loading: false }),
          loadUrl(target) {
            currentUrl = target.url
            loadedUrls.push({ sessionId: sid, tabId: next.id, url: target.url })
          },
        },
      })
    },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  let blockHost = ''
  const parseAddress = (href, origin) => {
    const parsed = new URL(href)
    if (parsed.origin === origin || (blockHost && parsed.hostname === blockHost)) return { ok: false, reason: 'application-origin' }
    return { ok: true, target: { kind: parsed.protocol === 'https:' ? 'https' : 'http', url: parsed.href, title: parsed.hostname } }
  }
  boundRef = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    parseAddress,
  )
  const queue = boundRef.partnerAuthQueue
  t.after(() => {
    cleanup?.()
    delete globalThis.document
    delete globalThis.window
    delete globalThis.location
  })
  const flush = async () => { for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve)) }

  // 1. Ephemeral or forbidden-origin partner events are ignored fail-closed
  emitAuth('local', {
    sessionId: 'child-ephemeral', sourceSessionId: 'child-ephemeral', targetSessionId: 'partner-main',
    partnerRoute: true, code: 'AUTH_REQUIRED', ephemeral: true,
    url: 'https://sso.example.com/login', loginHost: 'sso.example.com',
  })
  emitAuth('local', {
    sessionId: 'child-dsh', sourceSessionId: 'child-dsh', targetSessionId: 'partner-main',
    partnerRoute: true, code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://dsh.example/secret', loginHost: 'dsh.example',
  })
  await flush()
  assert.equal(queue.getItems('partner-main').length, 0)

  // 2. Two child sessions queue in FIFO order without overwriting; repeat for child-1 dedupes in place
  emitAuth('local', {
    sessionId: 'child-1', sourceSessionId: 'child-1', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '拉取需求单', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso-a.example.com/login?ticket=secret',
    requestedUrl: 'https://wiki.example.com/doc?token=secret',
    loginHost: 'sso-a.example.com',
  })
  emitAuth('local', {
    sessionId: 'child-2', sourceSessionId: 'child-2', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '核对审批流', code: 'CAPTCHA_REQUIRED', ephemeral: false,
    url: 'https://verify-b.example.com/captcha',
    requestedUrl: null,
    loginHost: 'verify-b.example.com',
  })
  emitAuth('local', {
    sessionId: 'child-1', sourceSessionId: 'child-1', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '拉取需求单', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso-a.example.com/login?ticket=secret2',
    requestedUrl: 'https://wiki.example.com/doc?token=secret2',
    loginHost: 'sso-a.example.com',
  })
  await flush()
  const items = queue.getItems('partner-main')
  assert.deepEqual(items.map(i => i.sourceSessionId), ['child-1', 'child-2'])
  assert.equal(items[0].displayUrl, 'https://wiki.example.com/doc')
  assert.equal(items[0].loginHost, 'sso-a.example.com')
  assert.equal(sessionState('partner-main').expanded, true)
  // Auto-revealing the queue pane opens an idle browser tab without navigating away prematurely
  assert.equal(openedTabs.length, 1)
  assert.equal(openedTabs[0].url, undefined)
  assert.equal(loadedUrls.length, 0)

  // 3. "去登录/授权" re-validates URL safety, then loads login URL in partner main shared browser & marks opened
  blockHost = 'wiki.example.com'
  const blockedRes = await queue.openLogin('local:child-1')
  assert.equal(blockedRes.ok, false)
  assert.match(queue.getItems('partner-main')[0].error, /不安全|不支持/)
  assert.equal(loadedUrls.length, 0)

  blockHost = ''
  const openRes = await queue.openLogin('local:child-1')
  assert.equal(openRes.ok, true)
  assert.equal(loadedUrls.at(-1).sessionId, 'partner-main')
  assert.equal(loadedUrls.at(-1).url, 'https://wiki.example.com/doc?token=secret2')
  assert.equal(queue.getItems('partner-main')[0].opened, true)

  // 4. "我已授权，继续" fails -> retains item with error; retry uses SAME idempotencyKey and concurrent clicks dedupe
  const firstKey = queue.getItems('partner-main')[0].idempotencyKey
  const failedResume = await queue.resumeSession('local:child-1')
  assert.equal(failedResume.ok, false)
  assert.match(queue.getItems('partner-main')[0].error, /不可达/)
  assert.equal(queue.getItems('partner-main').length, 2)

  let releaseDefer
  deferResume = { promise: new Promise(resolve => { releaseDefer = resolve }) }
  const firstAttempt = queue.resumeSession('local:child-1')
  const secondClick = await queue.resumeSession('local:child-1')
  assert.deepEqual(secondClick, { ok: true, deduplicated: true })
  releaseDefer()
  deferResume = null
  const succeeded = await firstAttempt
  assert.equal(succeeded.ok, true)
  assert.equal(resumeCalls.length, 2)
  assert.equal(resumeCalls[0].idempotencyKey, firstKey)
  assert.equal(resumeCalls[1].idempotencyKey, firstKey)
  assert.deepEqual(queue.getItems('partner-main').map(i => i.sourceSessionId), ['child-2'])

  // 5. "打开原任务会话" fallback: error keeps item, success calls transport.select and clears queue
  failSelectOnce = true
  const failedOpen = await queue.openSourceSession('local:child-2')
  assert.equal(failedOpen.ok, false)
  assert.match(queue.getItems('partner-main')[0].error, /暂不可用/)
  assert.equal(queue.getItems('partner-main').length, 1)

  const openedOrig = await queue.openSourceSession('local:child-2')
  assert.equal(openedOrig.ok, true)
  assert.deepEqual(selectedSessions, [{ host: 'local', sessionId: 'child-2', resume: true }])
  assert.equal(queue.getItems('partner-main').length, 0)

  // 6. Direct switch to sourceSessionId & manual dismiss both clear partner main queue
  current.set({ key: 'partner-main' })
  await flush()
  emitAuth('local', {
    sessionId: 'child-3', sourceSessionId: 'child-3', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '直接切入测试', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso-c.example.com/login', loginHost: 'sso-c.example.com',
  })
  emitAuth('local', {
    sessionId: 'child-4', sourceSessionId: 'child-4', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '手动忽略测试', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso-d.example.com/login', loginHost: 'sso-d.example.com',
  })
  await flush()
  assert.deepEqual(queue.getItems('partner-main').map(i => i.sourceSessionId), ['child-3', 'child-4'])
  queue.dismiss('local:child-4')
  assert.deepEqual(queue.getItems('partner-main').map(i => i.sourceSessionId), ['child-3'])

  current.set({ key: 'child-3' })
  await flush()
  assert.equal(queue.getItems('partner-main').length, 0, 'switching directly into child-3 clears it from partner main queue')

  // 7. Partner auth event on unfocused/409-yielded window does NOT break 409 yield
  pollConflict = true
  current.set({ key: 'partner-main-conflict' })
  await flush()
  const pollsBefore = pollCalls.filter(c => c.sessionId === 'partner-main-conflict').length
  focused = false
  emitAuth('local', {
    sessionId: 'child-5', sourceSessionId: 'child-5', targetSessionId: 'partner-main-conflict',
    partnerRoute: true, sourceTitle: '失焦冲突窗口', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso-e.example.com/login', loginHost: 'sso-e.example.com',
  })
  await flush()
  assert.equal(queue.getItems('partner-main-conflict').length, 1, 'still enqueues for when user views window')
  assert.equal(openedTabs.some(tab => tab.sessionId === 'partner-main-conflict'), false, 'unfocused/409 window does not auto-open browser tab')
  assert.equal(pollCalls.filter(c => c.sessionId === 'partner-main-conflict').length, pollsBefore, '409 yield semantics remain intact')
})

test('partner auth queue expires items after TTL with no new events and openLogin only sets opened after reveal succeeds', { timeout: 5000 }, async t => {
  const current = observable({ key: 'partner-main' })
  const statusStore = observable(new Map([['partner-main', { running: false }]]))
  const hostState = observable({ current: 'local', switching: false })
  const doc = new EventTarget()
  doc.visibilityState = 'visible'
  doc.hasFocus = () => true
  const win = new EventTarget()
  Object.defineProperties(globalThis, {
    document: { value: doc, configurable: true },
    window: { value: win, configurable: true },
    location: { value: new URL('https://dsh.example/'), configurable: true },
  })
  const authListeners = new Set()
  const notifications = {
    supports: () => false,
    onBrowserAgentCommand: () => () => {},
    onStreamState: () => () => {},
    onBrowserAuthRequired: fn => { authListeners.add(fn); return () => authListeners.delete(fn) },
  }
  const emitAuth = (host, event) => { for (const fn of authListeners) fn(host, event) }
  const resumeCalls = []
  const transport = {
    get current() { return hostState.getSnapshot().current },
    getSnapshot: hostState.getSnapshot,
    subscribe: hostState.subscribe,
    async fetch(_path, init) {
      const body = JSON.parse(init.body)
      if (body.action === 'auth-resume') {
        resumeCalls.push(body)
        return Response.json({ ok: true })
      }
      return Response.json({ command: null, nonBlocking: true })
    },
  }
  let allowOpenTab = false
  const sidebarRight = {
    commandTarget: () => ({ sessionId: current.getSnapshot().key }),
    isExpanded: () => true,
    toggleExpanded: () => {},
    active: () => null,
    tabsIn: () => [],
    get openTab() {
      return allowOpenTab ? () => {} : undefined
    },
  }
  let cleanup
  const scope = {
    uiSession: { adapter: { current }, sessionStatus: statusStore },
    kodeTransport: transport,
    kodeNotifications: notifications,
    effect(install) { cleanup = install() },
  }
  const bound = installSidebarBrowserAgent(
    { inject(_names, install) { install(scope) }, sidebarRight },
    href => ({ ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } }),
    { authQueueTtlMs: 50 },
  )
  const queue = bound.partnerAuthQueue
  t.after(() => {
    cleanup?.()
    delete globalThis.document
    delete globalThis.window
    delete globalThis.location
  })

  let notificationsCount = 0
  const unsub = queue.subscribe(() => { notificationsCount += 1 })
  t.after(unsub)

  emitAuth('local', {
    sessionId: 'child-ttl', sourceSessionId: 'child-ttl', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '过期测试', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso.example.com/login', loginHost: 'sso.example.com',
  })
  // Warm the host:sessionId cache via getItems
  const initialItems = queue.getItems('partner-main')
  assert.equal(initialItems.length, 1)
  assert.equal(initialItems[0].opened, false)

  // P3: openLogin fails when revealAuthInSidebar cannot open tab -> opened stays false and returns { ok: false }
  const failedOpen = await queue.openLogin('local:child-ttl')
  assert.deepEqual(failedOpen, { ok: false })
  assert.equal(queue.getItems('partner-main')[0].opened, false)

  // When reveal succeeds, opened becomes true
  allowOpenTab = true
  const okOpen = await queue.openLogin('local:child-ttl')
  assert.deepEqual(okOpen, { ok: true })
  assert.equal(queue.getItems('partner-main')[0].opened, true)

  // P2: with NO new events, the one-shot expiry timer removes the expired item and notifies subscribers
  const revBeforeExpiry = queue.getSnapshot().revision
  const countBeforeExpiry = notificationsCount
  await new Promise(resolve => setTimeout(resolve, 90))
  assert.ok(queue.getSnapshot().revision > revBeforeExpiry, 'expiry timer must publish queue update')
  assert.ok(notificationsCount > countBeforeExpiry, 'expiry timer must notify subscribers')
  assert.equal(queue.getItems('partner-main').length, 0, 'cached getItems must reflect expired removal')
  assert.deepEqual(await queue.resumeSession('local:child-ttl'), { ok: false })
  assert.equal(resumeCalls.length, 0, 'expired item cannot be resumed')

  // P2: getItems also synchronously invalidates cache & drops expired entries when clock advances before timer fires
  let fakeNow = Date.now()
  t.mock.method(Date, 'now', () => fakeNow)
  emitAuth('local', {
    sessionId: 'child-clock', sourceSessionId: 'child-clock', targetSessionId: 'partner-main',
    partnerRoute: true, sourceTitle: '缓存过期测试', code: 'AUTH_REQUIRED', ephemeral: false,
    url: 'https://sso2.example.com/login', loginHost: 'sso2.example.com',
  })
  assert.equal(queue.getItems('partner-main').length, 1)
  fakeNow += 60
  assert.equal(queue.getItems('partner-main').length, 0, 'getItems must bypass stale cache once TTL elapsed')
})
