import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { compileFunction } from 'node:vm'

const source = await readFile(new URL('../browser.mjs', import.meta.url), 'utf8')
const viewsSource = await readFile(new URL('../views.mjs', import.meta.url), 'utf8')
const body = source
  .slice(source.indexOf('export function browserUrl('))
  .replace(/\bexport\s+(?=function|class|const)/g, '')
const viewBoundsSource = viewsSource.match(/export function viewBounds[\s\S]*?\n\}/)[0]
const viewBounds = compileFunction(`${viewBoundsSource.replace('export ', '')}\nreturn viewBounds`, [])()

function createMockWebContents(initialUrl = 'about:blank', options = {}) {
  const emitter = new EventEmitter()
  let url = initialUrl
  let title = options.title ?? 'Mock Page'
  let loading = false
  let destroyed = false
  let focusCount = 0
  const inputEvents = []
  const isolatedCalls = []
  let windowOpenHandler = null

  const wc = {
    id: options.id ?? Math.floor(Math.random() * 1_000_000) + 1,
    on: (name, fn) => emitter.on(name, fn),
    once: (name, fn) => emitter.once(name, fn),
    removeListener: (name, fn) => emitter.removeListener(name, fn),
    emit: (name, ...args) => emitter.emit(name, ...args),
    getURL: () => url,
    setURL: next => { url = next },
    getTitle: () => title,
    setTitle: next => { title = next },
    isLoading: () => loading,
    setLoading: next => { loading = next },
    isDestroyed: () => destroyed,
    close: () => { destroyed = true },
    focus: () => { focusCount += 1 },
    get focusCount() { return focusCount },
    inputEvents,
    isolatedCalls,
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack() {},
      goForward() {},
    },
    setWindowOpenHandler(fn) { windowOpenHandler = fn },
    getWindowOpenHandler: () => windowOpenHandler,
    async loadURL(nextUrl) {
      url = nextUrl
      loading = true
      if (options.onLoadURL) return options.onLoadURL(wc, nextUrl)
    },
    reload() {
      loading = true
    },
    async executeJavaScriptInIsolatedWorld(worldId, scripts, userGesture) {
      isolatedCalls.push({ worldId, scripts, userGesture })
      if (options.onIsolatedWorld) return options.onIsolatedWorld(wc, worldId, scripts, userGesture)
      const code = scripts?.[0]?.code ?? ''
      if (code.includes('fixedAuthProbe')) return { kind: null, title }
      return { ok: true }
    },
    async capturePage() {
      if (options.onCapturePage) return options.onCapturePage(wc)
      return {
        isEmpty: () => false,
        toPNG: () => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]),
      }
    },
    sendInputEvent(event) {
      inputEvents.push(event)
    },
  }
  return wc
}

function createHarness(options = {}) {
  const sessions = new Map()
  const headersListeners = new Map()
  const createdViews = []
  const addedChildViews = []
  const removedChildViews = []

  const getSession = partition => {
    let sess = sessions.get(partition)
    if (!sess) {
      const storageCleared = []
      const cacheCleared = []
      sess = {
        partition,
        permissionRequestHandler: null,
        permissionCheckHandler: null,
        storageCleared,
        cacheCleared,
        setPermissionRequestHandler(fn) { this.permissionRequestHandler = fn },
        setPermissionCheckHandler(fn) { this.permissionCheckHandler = fn },
        webRequest: {
          onHeadersReceived(fn) { headersListeners.set(partition, fn) },
        },
        clearStorageData() { storageCleared.push(Date.now()); return Promise.resolve() },
        clearCache() { cacheCleared.push(Date.now()); return Promise.resolve() },
      }
      sessions.set(partition, sess)
    }
    return sess
  }

  let nextWcId = 100
  class MockWebContentsView {
    constructor(config) {
      this.config = config
      this.visible = false
      this.bounds = null
      this.webContents = createMockWebContents('about:blank', {
        id: ++nextWcId,
        onLoadURL: options.onLoadURL,
        onIsolatedWorld: options.onIsolatedWorld,
        onCapturePage: options.onCapturePage,
      })
      createdViews.push(this)
    }
    setBounds(rect) { this.bounds = rect }
    setVisible(flag) { this.visible = flag }
  }

  const mocks = {
    requestMedia: async () => false,
    WebContentsView: MockWebContentsView,
    session: { fromPartition: getSession },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    viewBounds,
  }
  const compiled = compileFunction(
    `${body}\nreturn { SidebarBrowser, browserUrl, detectAuthUrlSignal }`,
    Object.keys(mocks),
  )(...Object.values(mocks))

  const window = {
    contentView: {
      addChildView(view) { addedChildViews.push(view) },
      removeChildView(view) { removedChildViews.push(view) },
    },
  }
  const browser = new compiled.SidebarBrowser(window, {
    navSettleMs: options.navSettleMs ?? 15,
    offscreenIdleMs: options.offscreenIdleMs ?? 120_000,
    maxOffscreenPages: options.maxOffscreenPages ?? 6,
  })

  let zoom = 1
  const sentStates = []
  const owner = {
    extension: 'kode.new-ui',
    name: 'dsh',
    origin: 'http://127.0.0.1:43100',
    url: 'http://127.0.0.1:43101',
    visible: true,
    blocked: false,
    view: {
      getBounds: () => ({ x: 100, y: 50, width: 1200, height: 800 }),
      webContents: {
        getZoomFactor: () => zoom,
        isDestroyed: () => false,
        focus() {},
        send(channel, value) { sentStates.push({ channel, value }) },
      },
    },
  }
  const pageView = {
    bounds: null,
    visible: false,
    webContents: createMockWebContents('https://example.com/', { id: 1, title: 'Example' }),
    setBounds(rect) { this.bounds = rect },
    setVisible(flag) { this.visible = flag },
  }
  const page = { id: 'page', owner, view: pageView, rect: null }
  browser.pages.set(page.id, page)

  return {
    browser,
    browserUrl: compiled.browserUrl,
    detectAuthUrlSignal: compiled.detectAuthUrlSignal,
    owner,
    page,
    sessions,
    headersListeners,
    createdViews,
    addedChildViews,
    removedChildViews,
    sentStates,
    emitHeaders(partition, details) {
      const fn = headersListeners.get(partition)
      if (!fn) throw new Error(`No headers listener for ${partition}`)
      fn(details, () => {})
    },
    setZoom: value => { zoom = value },
  }
}

test('sidebar browser converts CSS bounds to DIP using the owner zoom factor', async () => {
  const h = createHarness()

  h.setZoom(1.2)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 220, y: 146, width: 480, height: 704 })
  assert.equal(h.page.view.visible, true)

  h.setZoom(1)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 200, y: 130, width: 400, height: 600 })

  h.setZoom(0.8)
  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.deepEqual(h.page.view.bounds, { x: 180, y: 114, width: 320, height: 480 })
})

test('sidebar browser hides a page whose scaled bounds fall outside its owner', async () => {
  const h = createHarness()
  h.setZoom(1.2)

  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 100, y: 80, width: 400, height: 600 },
  })
  assert.equal(h.page.view.visible, true)

  await h.browser.command(h.owner, 'bounds', {
    id: h.page.id,
    rect: { x: 1200, y: 80, width: 400, height: 600 },
  })

  assert.equal(h.page.view.visible, false)
})

test('restricted agent IPC runs fixed pageOperation in isolated world and blocks credentials, applicationOrigin, and file input', async () => {
  const h = createHarness({
    onIsolatedWorld: (wc, worldId, scripts) => {
      assert.equal(worldId, 1001)
      const code = scripts[0].code
      assert.ok(code.includes('function fixedPageOperation('))
      if (code.includes('"action":"snapshot"')) {
        return { title: 'Example', text: 'Hello', url: wc.getURL(), documentId: 99, elements: [{ role: 'button', label: 'Go', identity: 'btn-1' }] }
      }
      return { ok: true }
    },
  })

  // Create a real page through command() so webPreferences and listeners are attached
  await h.browser.command(h.owner, 'create', { id: 'p1', url: 'https://example.com/' })
  const view = h.createdViews[0]
  assert.deepEqual(view.config.webPreferences, {
    partition: 'persist:kode-sidebar-browser',
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
  })
  view.webContents.setURL('https://example.com/')

  // 1. Whitelisted snapshot executes in isolated world
  const snapId = '11111111-1111-4111-8111-111111111111'
  const snap = await h.browser.command(h.owner, 'agent', {
    id: 'p1',
    kind: 'page',
    input: { action: 'snapshot', expected: { url: 'https://example.com/' }, snapshotId: snapId },
  })
  assert.equal(snap.title, 'Example')
  assert.equal(view.webContents.isolatedCalls.at(-1).worldId, 1001)
  assert.equal(view.webContents.isolatedCalls.at(-1).userGesture, false)

  // 2. Screenshot and key events use capturePage / sendInputEvent
  const shot = await h.browser.command(h.owner, 'agent', {
    id: 'p1',
    kind: 'screenshot',
    expected: { url: 'https://example.com/' },
  })
  assert.equal(shot.mimeType, 'image/png')
  assert.ok(shot.data.length > 0)

  await h.browser.command(h.owner, 'agent', {
    id: 'p1',
    kind: 'key',
    keyCode: 'Enter',
    phase: 'keyDown',
    expected: { url: 'https://example.com/' },
  })
  assert.deepEqual(view.webContents.inputEvents, [{ type: 'keyDown', keyCode: 'Enter' }])

  // 3. Rejects arbitrary scripts/selectors/unknown actions with Chinese errors
  await assert.rejects(
    () => h.browser.command(h.owner, 'agent', { id: 'p1', kind: 'eval', code: 'alert(1)' }),
    /无效的侧栏浏览器受限操作/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'agent', {
      id: 'p1',
      kind: 'page',
      input: { action: 'snapshot', expected: { url: 'https://example.com/' }, snapshotId: snapId, selector: 'body' },
    }),
    /无效的侧栏浏览器操作/,
  )

  // 4. Rejects credentials URL and DSH applicationOrigin
  await assert.rejects(
    () => h.browser.command(h.owner, 'create', { id: 'p2', url: 'https://user:pass@example.com/' }),
    /不含账号密码的 HTTP\(S\) 网址/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'agent', {
      id: 'p1',
      kind: 'page',
      input: { action: 'snapshot', expected: { url: 'http://127.0.0.1:43100/secret' }, snapshotId: snapId },
    }),
    /不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )

  // 5. Also rejects if page itself navigated to applicationOrigin
  view.webContents.setURL('http://127.0.0.1:43101/api')
  await assert.rejects(
    () => h.browser.command(h.owner, 'agent', {
      id: 'p1',
      kind: 'page',
      input: { action: 'snapshot', expected: { url: 'https://example.com/' }, snapshotId: snapId },
    }),
    /不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )

  // 6. Verify fixedPageOperation rejects input[type=file] click
  const opSource = source.match(/function fixedPageOperation\([\s\S]*?\n\}/)[0]
  assert.ok(opSource.includes("element.matches('input[type=file]')"))
  assert.ok(opSource.includes('不支持点击文件上传控件'))
})

test('offscreen pool enforces 1:1 session isolation, ephemeral non-persist partitions, serial execution, zero focus, pool limit 6, and idle TTL', async () => {
  const order = []
  let activeOps = 0
  let maxConcurrentForSameSession = 0
  const h = createHarness({
    navSettleMs: 10,
    offscreenIdleMs: 260,
    maxOffscreenPages: 6,
    onLoadURL: (wc, nextUrl) => {
      wc.setURL(nextUrl)
      wc.setTitle(`Title: ${nextUrl}`)
      wc.setLoading(false)
      setTimeout(() => wc.emit('dom-ready'), 5)
    },
    onIsolatedWorld: async (wc, _worldId, scripts) => {
      const code = scripts[0].code
      if (code.includes('fixedAuthProbe')) return { kind: null, title: wc.getTitle() }
      if (code.includes('"action":"scroll"')) {
        activeOps += 1
        maxConcurrentForSameSession = Math.max(maxConcurrentForSameSession, activeOps)
        order.push(`start:${code.includes('"up"') ? 'up' : 'down'}`)
        await new Promise(resolve => setTimeout(resolve, 25))
        order.push(`end:${code.includes('"up"') ? 'up' : 'down'}`)
        activeOps -= 1
        return { ok: true }
      }
      if (code.includes('"action":"snapshot"')) {
        return { title: wc.getTitle(), text: 'Body', url: wc.getURL(), documentId: 77, elements: [] }
      }
      return { ok: true }
    },
  })

  // 1. Calling snapshot before navigate fails with Chinese NO_TAB
  await assert.rejects(
    () => h.browser.command(h.owner, 'background', { sessionId: 'sess-empty', op: 'snapshot' }),
    /NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址/,
  )

  // 2. Same-owner local session uses persist:kode-sidebar-browser, hidden, 1280x800, not added to window.contentView
  const navLocal = await h.browser.command(h.owner, 'background', {
    sessionId: 'sess-local',
    ephemeral: false,
    op: 'navigate',
    url: 'https://docs.example.com/',
  })
  assert.equal(navLocal.url, 'https://docs.example.com/')
  assert.equal(h.addedChildViews.length, 0, 'offscreen view must never be mounted to visible contentView')
  const localEntry = h.browser.offscreen.get('sess-local')
  assert.equal(localEntry.partition, 'persist:kode-sidebar-browser')
  assert.equal(localEntry.view.visible, false)
  assert.deepEqual(localEntry.view.bounds, { x: 0, y: 0, width: 1280, height: 800 })
  assert.equal(localEntry.view.webContents.focusCount, 0)

  // 3. External WeCom group session with ephemeral: true uses non-persist partition (zero shared cookies)
  const navWecom = await h.browser.command(h.owner, 'background', {
    sessionId: 'wecom-ext-group-1',
    ephemeral: true,
    op: 'navigate',
    url: 'https://public.example.com/',
  })
  assert.equal(navWecom.url, 'https://public.example.com/')
  const wecomEntry = h.browser.offscreen.get('wecom-ext-group-1')
  assert.ok(!wecomEntry.partition.startsWith('persist:'), `ephemeral partition must not start with persist:, got ${wecomEntry.partition}`)
  assert.equal(wecomEntry.view.config.webPreferences.sandbox, true)
  assert.equal(wecomEntry.view.config.webPreferences.contextIsolation, true)
  assert.equal(wecomEntry.view.config.webPreferences.nodeIntegration, false)

  // 4. Serial mutex for same sessionId
  await Promise.all([
    h.browser.command(h.owner, 'background', { sessionId: 'sess-local', ephemeral: false, op: 'scroll', direction: 'down' }),
    h.browser.command(h.owner, 'background', { sessionId: 'sess-local', ephemeral: false, op: 'scroll', direction: 'up' }),
  ])
  assert.equal(maxConcurrentForSameSession, 1)
  assert.deepEqual(order, ['start:down', 'end:down', 'start:up', 'end:up'])

  // 5. Pool limit 6: adding 5 more sessions (total 7) evicts oldest idle session so pool stays <= 6
  for (let i = 1; i <= 5; i++) {
    await h.browser.command(h.owner, 'background', {
      sessionId: `sess-extra-${i}`,
      ephemeral: true,
      op: 'navigate',
      url: `https://site-${i}.example.com/`,
    })
  }
  assert.equal(h.browser.offscreen.size, 6)
  assert.equal(h.browser.offscreen.has('wecom-ext-group-1'), false, 'oldest idle session should be evicted')
  assert.equal(wecomEntry.view.webContents.isDestroyed(), true)
  assert.equal(h.sessions.get(wecomEntry.partition).storageCleared.length, 1)

  // 6. Idle TTL destroys all idle offscreen pages automatically
  await new Promise(resolve => setTimeout(resolve, 330))
  assert.equal(h.browser.offscreen.size, 0)
})

test('SSO / HTTP 401 / login / client-cert / external-auth-scheme / CAPTCHA fast-fail with AUTH_REQUIRED or CAPTCHA_REQUIRED', async () => {
  // Case A: Cross-subdomain 302 redirect to bcp.passport.woa.com
  {
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          const redirectUrl = 'https://bcp.passport.woa.com/login?redirect_uri=https%3A%2F%2Fapp.woa.com%2F'
          wc.emit('will-redirect', { isMainFrame: true, url: redirectUrl, preventDefault() {} }, redirectUrl)
          wc.setURL(redirectUrl)
          wc.emit('dom-ready')
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'sso-1', op: 'navigate', url: 'https://app.woa.com/dashboard' }),
      /AUTH_REQUIRED.*SSO 登录页/,
    )
    const entry = h.browser.offscreen.get('sso-1')
    assert.equal(entry.navState.authSignal.code, 'AUTH_REQUIRED')
    assert.equal(entry.navState.authSignal.reason, 'sso-redirect')
    assert.equal(entry.navState.redirectChain.length, 1)
    h.browser.closeOffscreen(entry)
  }

  // Case B: HTTP 401 mainFrame status via webRequest.onHeadersReceived (and subFrame 401 ignored)
  {
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'xhr', webContentsId: wc.id, statusCode: 401, url: nextUrl })
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 401, url: nextUrl })
          wc.emit('dom-ready')
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'http-401', op: 'navigate', url: 'https://internal.example.com/' }),
      /AUTH_REQUIRED.*HTTP 401/,
    )
    const entry = h.browser.offscreen.get('http-401')
    assert.equal(entry.navState.statusCode, 401)
    assert.equal(entry.navState.authSignal.reason, 'http-status')
    h.browser.closeOffscreen(entry)
  }

  // Case C: HTTP Basic/NTLM login event cancelled immediately without dialog
  {
    let prevented = false
    let callbackArgs = null
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          wc.emit('login', { preventDefault() { prevented = true } }, { url: nextUrl }, { scheme: 'basic' }, (...args) => { callbackArgs = args })
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'basic-auth', op: 'navigate', url: 'https://basic.example.com/' }),
      /AUTH_REQUIRED.*HTTP Basic\/NTLM/,
    )
    assert.equal(prevented, true)
    assert.deepEqual(callbackArgs, [])
    assert.equal(h.browser.offscreen.get('basic-auth').navState.authSignal.reason, 'http-auth')
    h.browser.closeOffscreen(h.browser.offscreen.get('basic-auth'))
  }

  // Case D: select-client-certificate cancelled immediately
  {
    let prevented = false
    let called = false
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          wc.emit('select-client-certificate', { preventDefault() { prevented = true } }, nextUrl, [], () => { called = true })
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'client-cert', op: 'navigate', url: 'https://mtls.example.com/' }),
      /AUTH_REQUIRED.*客户端证书/,
    )
    assert.equal(prevented, true)
    assert.equal(called, true)
    assert.equal(h.browser.offscreen.get('client-cert').navState.authSignal.reason, 'client-cert')
    h.browser.closeOffscreen(h.browser.offscreen.get('client-cert'))
  }

  // Case E: will-navigate intercepts wxwork:// external auth scheme
  {
    let prevented = false
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          wc.emit('will-navigate', { isMainFrame: true, url: 'wxwork://sso/login?token=abc', preventDefault() { prevented = true } }, 'wxwork://sso/login?token=abc')
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'ext-scheme', op: 'navigate', url: 'https://work.example.com/' }),
      /AUTH_REQUIRED.*wxwork:/,
    )
    assert.equal(prevented, true)
    assert.equal(h.browser.offscreen.get('ext-scheme').navState.authSignal.reason, 'external-auth-scheme')
    h.browser.closeOffscreen(h.browser.offscreen.get('ext-scheme'))
  }

  // Case F: HTTP 403 + Cloudflare Turnstile / CAPTCHA fast-fails as CAPTCHA_REQUIRED
  {
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 403, url: nextUrl })
          wc.emit('dom-ready')
        }, 5)
      },
      onIsolatedWorld: (_wc, _worldId, scripts) => {
        if (scripts[0].code.includes('fixedAuthProbe')) return { kind: 'captcha', title: 'Just a moment...' }
        return { ok: true }
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'captcha-1', op: 'navigate', url: 'https://protected.example.com/' }),
      /CAPTCHA_REQUIRED.*人机验证\/验证码/,
    )
    h.browser.closeOffscreen(h.browser.offscreen.get('captcha-1'))
  }

  // Case G: Visible password box fast-fails as AUTH_REQUIRED
  {
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => wc.emit('dom-ready'), 5)
      },
      onIsolatedWorld: (_wc, _worldId, scripts) => {
        if (scripts[0].code.includes('fixedAuthProbe')) return { kind: 'login-form', title: 'Sign In' }
        return { ok: true }
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'pw-1', op: 'navigate', url: 'https://portal.example.com/' }),
      /AUTH_REQUIRED.*账号密码登录表单/,
    )
    h.browser.closeOffscreen(h.browser.offscreen.get('pw-1'))
  }
})

test('browser.mjs returns unified Simplified Chinese errors for invalid owner, page, and actions', async () => {
  const h = createHarness()
  await assert.rejects(
    () => h.browser.command({ extension: 'other', name: 'x' }, 'create', { id: 'a', url: 'https://example.com/' }),
    /侧栏浏览器仅限 DSH 主视图使用/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'navigate', { id: 'missing', url: 'https://example.com/' }),
    /浏览器页面已关闭/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'unknown-op', { id: h.page.id }),
    /不支持的侧栏浏览器操作/,
  )
})
