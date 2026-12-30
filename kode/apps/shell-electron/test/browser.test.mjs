import { startBrowserFixture } from './browser-fixture.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm, { compileFunction } from 'node:vm'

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
  const loadedUrls = []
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
    close: () => {
      destroyed = true
      options.onClose?.(wc)
    },
    focus: () => { focusCount += 1 },
    get focusCount() { return focusCount },
    inputEvents,
    isolatedCalls,
    loadedUrls,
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
      loadedUrls.push(nextUrl)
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
        clearStorageData() {
          storageCleared.push(Date.now())
          if (options.onClearStorageData) return options.onClearStorageData(partition)
          return Promise.resolve()
        },
        clearCache() {
          cacheCleared.push(Date.now())
          if (options.onClearCache) return options.onClearCache(partition)
          return Promise.resolve()
        },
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
        onClose: options.onClose,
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
    startBrowserCdpProxy: options.startBrowserCdpProxy,
  }
  const compiled = compileFunction(
    `${body}\nreturn { SidebarBrowser, browserUrl, detectAuthUrlSignal, fixedPageOperation, fixedAuthProbe }`,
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
    http403FallbackMs: options.http403FallbackMs ?? 35,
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
    fixedPageOperation: compiled.fixedPageOperation,
    fixedAuthProbe: compiled.fixedAuthProbe,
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

test('smoke browser loads on a separate origin while DSH paths remain blocked', async t => {
  const fixture = await startBrowserFixture()
  t.after(fixture.close)
  const h = createHarness()
  for (const path of ['/browser', '/api/token']) {
    await assert.rejects(
      () => h.browser.command(h.owner, 'create', { id: 'blocked', url: h.owner.origin + path }),
      /FORBIDDEN_ORIGIN/,
    )
  }
  await h.browser.command(h.owner, 'create', { id: 'smoke', url: fixture.url })
  assert.match(await (await fetch(fixture.url)).text(), /id="smoke">\/browser</)
  assert.equal((await fetch(new URL('/api/token', fixture.url))).status, 404)
})

test('foreground create, navigate, will-navigate, will-redirect, and window.open all block DSH ownerOrigins', async () => {
  const h = createHarness()

  // 1. Foreground create rejects owner.origin and owner.url
  await assert.rejects(
    () => h.browser.command(h.owner, 'create', { id: 'fg-bad-1', url: 'http://127.0.0.1:43100/secret' }),
    /FORBIDDEN_ORIGIN.*不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'create', { id: 'fg-bad-2', url: 'http://127.0.0.1:43101/api/token' }),
    /FORBIDDEN_ORIGIN.*不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )

  // 2. Create valid foreground page, then verify navigate rejects ownerOrigins
  await h.browser.command(h.owner, 'create', { id: 'fg-1', url: 'https://example.com/' })
  const view = h.createdViews[0]
  const wc = view.webContents
  await assert.rejects(
    () => h.browser.command(h.owner, 'navigate', { id: 'fg-1', url: 'http://127.0.0.1:43100/settings' }),
    /FORBIDDEN_ORIGIN.*不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )

  // 3. Foreground will-navigate blocks ownerOrigins and records FORBIDDEN_ORIGIN error
  let navPrevented = false
  wc.emit('will-navigate', { isMainFrame: true, url: 'http://127.0.0.1:43100/admin', preventDefault() { navPrevented = true } }, 'http://127.0.0.1:43100/admin')
  assert.equal(navPrevented, true)
  assert.match(h.sentStates.at(-1).value.error, /FORBIDDEN_ORIGIN/)

  // 4. Foreground will-redirect blocks ownerOrigins
  let redirPrevented = false
  wc.emit('will-redirect', { isMainFrame: true, url: 'http://127.0.0.1:43101/internal', preventDefault() { redirPrevented = true } }, 'http://127.0.0.1:43101/internal')
  assert.equal(redirPrevented, true)
  assert.match(h.sentStates.at(-1).value.error, /FORBIDDEN_ORIGIN/)

  // 5. Foreground window.open (setWindowOpenHandler) blocks ownerOrigins and does NOT call loadURL
  const loadsBefore = wc.loadedUrls.length
  const openDecision = wc.getWindowOpenHandler()({ url: 'http://127.0.0.1:43100/popup' })
  assert.deepEqual(openDecision, { action: 'deny' })
  assert.equal(wc.loadedUrls.length, loadsBefore)
  assert.match(h.sentStates.at(-1).value.error, /FORBIDDEN_ORIGIN/)
})

test('restricted agent IPC runs fixed pageOperation in isolated world and blocks credentials, applicationOrigin, and file input at runtime', async () => {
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
    /INVALID_URL.*不含账号密码的 HTTP\(S\) 网址/,
  )
  await assert.rejects(
    () => h.browser.command(h.owner, 'agent', {
      id: 'p1',
      kind: 'page',
      input: { action: 'snapshot', expected: { url: 'http://127.0.0.1:43100/secret' }, snapshotId: snapId },
    }),
    /FORBIDDEN_ORIGIN.*不允许在侧栏浏览器中访问 DSH 应用自身地址/,
  )

  // 5. Runtime behavior check: fixedPageOperation actually rejects clicking input[type=file] without calling click()
  let fileClicked = false
  class MockEl {
    id = 'upload'
    isConnected = true
    localName = 'input'
    innerText = ''
    getAttribute(name) { return name === 'type' ? 'file' : null }
    getClientRects() { return [{}] }
    closest() { return null }
    matches(sel) { return sel === 'input[type=file]' || sel.startsWith('a[href]') }
    scrollIntoView() {}
    focus() {}
    click() { fileClicked = true }
  }
  const fileEl = new MockEl()
  const runtimeCtx = vm.createContext({
    location: { href: 'https://example.com/' },
    performance: { timeOrigin: 77 },
    HTMLElement: MockEl,
    window: {},
    getComputedStyle: () => ({ visibility: 'visible' }),
    NodeFilter: { SHOW_ELEMENT: 1 },
    document: {
      title: 'Upload',
      body: { innerText: 'Upload' },
      createTreeWalker: () => {
        let done = false
        return { nextNode: () => (done ? null : (done = true, fileEl)) }
      },
    },
  })
  const invokeOp = vm.runInContext(`(${h.fixedPageOperation.toString()})`, runtimeCtx)
  const snapRes = invokeOp({ action: 'snapshot', expected: { url: 'https://example.com/' }, snapshotId: snapId })
  const fileRef = { index: 0, identity: snapRes.elements[0].identity, snapshotId: snapId }
  const clickRes = invokeOp({ action: 'click', expected: { url: 'https://example.com/', documentId: 77 }, ref: fileRef })
  assert.match(clickRes.error, /不支持点击文件上传控件/)
  assert.equal(fileClicked, false)
})

test('fixedAuthProbe runtime avoids false positives on hidden reCAPTCHA v3 / change-password settings and catches real gates', () => {
  const h = createHarness()
  const runProbe = ({ pathname = '/', hostname = 'app.example.com', title = 'App', bodyText = '', queryMap = {} }) => {
    const ctx = vm.createContext({
      location: { pathname, hostname },
      getComputedStyle: el => el._style ?? { display: 'block', visibility: 'visible', opacity: '1' },
      document: {
        title,
        body: { innerText: bodyText },
        querySelectorAll(selector) {
          for (const [key, list] of Object.entries(queryMap)) {
            if (selector.includes(key)) return list
          }
          return []
        },
      },
    })
    return vm.runInContext(`(${h.fixedAuthProbe.toString()})()`, ctx)
  }

  const makeEl = ({ visible = true, width = 100, height = 40, type = '', text = '', hidden = false, badge = false, container = null } = {}) => ({
    hidden,
    innerText: text,
    value: text,
    _style: visible ? { display: 'block', visibility: 'visible', opacity: '1' } : { display: 'none', visibility: 'hidden', opacity: '0' },
    getAttribute: name => (name === 'type' ? type : null),
    getClientRects: () => (visible && !hidden ? [{}] : []),
    getBoundingClientRect: () => ({ width: visible ? width : 0, height: visible ? height : 0 }),
    closest: sel => {
      if (sel.includes('.grecaptcha-badge') && badge) return {}
      if (container && sel.includes('.cf-turnstile')) return container
      return null
    },
  })

  // 1. Invisible reCAPTCHA v3 / hidden Turnstile token field does NOT trigger CAPTCHA_REQUIRED
  const hiddenToken = makeEl({ visible: false, type: 'hidden', container: makeEl({ visible: false, width: 0, height: 0 }) })
  const badgeToken = makeEl({ visible: true, width: 70, height: 60, badge: true })
  assert.equal(
    runProbe({
      title: 'Documentation',
      bodyText: 'Regular public page content',
      queryMap: { 'g-recaptcha-response': [hiddenToken, badgeToken] },
    }).kind,
    null,
  )

  // 2. Visible Turnstile container DOES trigger CAPTCHA_REQUIRED
  const visibleContainer = makeEl({ visible: true, width: 300, height: 65 })
  const activeToken = makeEl({ visible: false, type: 'hidden', container: visibleContainer })
  assert.equal(
    runProbe({
      title: 'Verify',
      queryMap: { 'cf-turnstile-response': [activeToken] },
    }).kind,
    'captcha',
  )

  // 3. Account settings / change-password page (including accounts.* host with single password input) does NOT trigger AUTH_REQUIRED
  assert.equal(
    runProbe({
      pathname: '/account/settings',
      title: '账号设置 - 修改密码',
      queryMap: { 'input[type="password"]': [makeEl(), makeEl()] },
    }).kind,
    null,
  )
  assert.equal(
    runProbe({
      hostname: 'accounts.example.com',
      pathname: '/account/settings',
      title: '账号安全设置',
      queryMap: { 'input[type="password"]': [makeEl()], 'button': [makeEl({ text: '确认保存' })] },
    }).kind,
    null,
  )
  assert.equal(
    runProbe({
      pathname: '/settings/security',
      title: '修改密码',
      queryMap: { 'input[type="password"]': [makeEl()], 'button': [makeEl({ text: '保存' })] },
    }).kind,
    null,
  )

  // 4. Real login page (including /account/login under accounts.*) DOES trigger login-form
  assert.equal(
    runProbe({
      pathname: '/signin',
      title: '企业登录',
      queryMap: { 'input[type="password"]': [makeEl()], 'button': [makeEl({ text: '立即登录' })] },
    }).kind,
    'login-form',
  )
  assert.equal(
    runProbe({
      hostname: 'accounts.example.com',
      pathname: '/account/login',
      title: '账号登录',
      queryMap: { 'input[type="password"]': [makeEl()], 'button': [makeEl({ text: '登录' })] },
    }).kind,
    'login-form',
  )
})

test('offscreen pool enforces 1:1 session isolation, ephemeral cleanup before close (no unhandledRejection), serial mutex, pool limit 6, and idle TTL', async () => {
  const order = []
  const lifecycleEvents = []
  let activeOps = 0
  let maxConcurrentForSameSession = 0
  let failStorageOnce = true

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
        await new Promise(resolve => setTimeout(resolve, 20))
        order.push(`end:${code.includes('"up"') ? 'up' : 'down'}`)
        activeOps -= 1
        return { ok: true }
      }
      if (code.includes('"action":"snapshot"')) {
        return { title: wc.getTitle(), text: 'Body', url: wc.getURL(), documentId: 77, elements: [] }
      }
      return { ok: true }
    },
    onClearStorageData: async partition => {
      await new Promise(resolve => setTimeout(resolve, 5))
      lifecycleEvents.push(`clearStorage:${partition}`)
      if (failStorageOnce) {
        failStorageOnce = false
        throw new Error('simulated storage clear rejection')
      }
    },
    onClearCache: async partition => {
      await new Promise(resolve => setTimeout(resolve, 5))
      lifecycleEvents.push(`clearCache:${partition}`)
    },
    onClose: wc => {
      lifecycleEvents.push(`closeWc:${wc.id}`)
    },
  })

  // 1. Calling snapshot before navigate fails with Chinese NO_TAB
  await assert.rejects(
    () => h.browser.command(h.owner, 'background', { sessionId: 'sess-empty', op: 'snapshot' }),
    /NO_TAB：当前会话尚未打开浏览器页面，请先调用 navigate 访问目标网址/,
  )

  // 2. Same-owner local session uses persist:kode-sidebar-browser, hidden, 1280x800, not mounted
  const navLocal = await h.browser.command(h.owner, 'background', {
    sessionId: 'sess-local',
    ephemeral: false,
    op: 'navigate',
    url: 'https://docs.example.com/',
  })
  assert.equal(navLocal.url, 'https://docs.example.com/')
  assert.equal(h.addedChildViews.length, 0)
  const localEntry = h.browser.offscreen.get('sess-local')
  assert.equal(localEntry.partition, 'persist:kode-sidebar-browser')
  assert.equal(localEntry.view.visible, false)
  assert.deepEqual(localEntry.view.bounds, { x: 0, y: 0, width: 1280, height: 800 })
  assert.equal(localEntry.view.webContents.focusCount, 0)

  // 3. External WeCom group session uses non-persist ephemeral partition; closing awaits storage/cache clear BEFORE wc.close()
  await h.browser.command(h.owner, 'background', {
    sessionId: 'wecom-ext-close-test',
    ephemeral: true,
    op: 'navigate',
    url: 'https://public.example.com/',
  })
  const ephemeralEntry = h.browser.offscreen.get('wecom-ext-close-test')
  assert.ok(!ephemeralEntry.partition.startsWith('persist:'))
  const epWcId = ephemeralEntry.view.webContents.id
  await h.browser.command(h.owner, 'background', { sessionId: 'wecom-ext-close-test', op: 'close' })
  assert.equal(ephemeralEntry.view.webContents.isDestroyed(), true)
  const epSession = h.sessions.get(ephemeralEntry.partition)
  assert.equal(epSession.permissionRequestHandler, null, 'ephemeral permissionRequestHandler must be detached on close')
  assert.equal(epSession.permissionCheckHandler, null, 'ephemeral permissionCheckHandler must be detached on close')
  assert.equal(h.headersListeners.get(ephemeralEntry.partition), null, 'ephemeral onHeadersReceived must be detached on close')
  const closeIdx = lifecycleEvents.indexOf(`closeWc:${epWcId}`)
  const storageIdx = lifecycleEvents.indexOf(`clearStorage:${ephemeralEntry.partition}`)
  const cacheIdx = lifecycleEvents.indexOf(`clearCache:${ephemeralEntry.partition}`)
  assert.ok(storageIdx >= 0 && cacheIdx >= 0 && closeIdx > storageIdx && closeIdx > cacheIdx, 'ephemeral storage/cache clear must settle before closing webContents')

  // 4. Serial mutex for same sessionId
  await Promise.all([
    h.browser.command(h.owner, 'background', { sessionId: 'sess-local', ephemeral: false, op: 'scroll', direction: 'down' }),
    h.browser.command(h.owner, 'background', { sessionId: 'sess-local', ephemeral: false, op: 'scroll', direction: 'up' }),
  ])
  assert.equal(maxConcurrentForSameSession, 1)
  assert.deepEqual(order, ['start:down', 'end:down', 'start:up', 'end:up'])

  // 5. Pool limit 6: adding 6 more sessions evicts oldest idle session so pool stays <= 6
  await h.browser.command(h.owner, 'background', { sessionId: 'wecom-ext-group-1', ephemeral: true, op: 'navigate', url: 'https://public-1.example.com/' })
  const wecomEntry = h.browser.offscreen.get('wecom-ext-group-1')
  for (let i = 1; i <= 5; i++) {
    await h.browser.command(h.owner, 'background', {
      sessionId: `sess-extra-${i}`,
      ephemeral: true,
      op: 'navigate',
      url: `https://site-${i}.example.com/`,
    })
  }
  assert.equal(h.browser.offscreen.size, 6)
  assert.equal(h.browser.offscreen.has('sess-local'), false, 'oldest idle session should be evicted')
  assert.equal(localEntry.view.webContents.isDestroyed(), true)
  assert.equal(wecomEntry.closed, false)

  // 6. Idle TTL destroys all idle offscreen pages automatically
  await new Promise(resolve => setTimeout(resolve, 340))
  assert.equal(h.browser.offscreen.size, 0)
})

test('immediate fast-fail on 401/407 header, cross-host SSO redirect, FORBIDDEN_ORIGIN redirect, login/cert/scheme, and plain 403 vs 403+CAPTCHA', async () => {
  // Case A: Cross-subdomain 302 redirect to bcp.passport.woa.com fast-fails IMMEDIATELY without dom-ready!
  {
    let prevented = false
    const h = createHarness({
      navSettleMs: 1500,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          const redirectUrl = 'https://bcp.passport.woa.com/login?redirect_uri=https%3A%2F%2Fapp.woa.com%2F&token=secret'
          wc.emit('will-redirect', { isMainFrame: true, url: redirectUrl, preventDefault() { prevented = true } }, redirectUrl)
          // Deliberately NEVER emit dom-ready!
        }, 5)
      },
    })
    const started = Date.now()
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'sso-immediate', op: 'navigate', url: 'https://app.woa.com/dashboard' }),
      error => {
        assert.equal(error.code, 'AUTH_REQUIRED')
        assert.equal(error.loginHost, 'bcp.passport.woa.com')
        assert.equal(error.url, 'https://bcp.passport.woa.com/login')
        assert.ok(!error.message.includes('token=secret'), 'query params must be stripped')
        return true
      },
    )
    assert.ok(Date.now() - started < 500, 'cross-host SSO redirect must fast-fail immediately without waiting for dom-ready')
    assert.equal(prevented, true)
    await h.browser.closeOffscreen(h.browser.offscreen.get('sso-immediate'))
  }

  // Case B: HTTP 401 / 407 mainFrame header fast-fails IMMEDIATELY without dom-ready (xhr 401 ignored)
  {
    const h = createHarness({
      navSettleMs: 1500,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'xhr', webContentsId: wc.id, statusCode: 401, url: nextUrl })
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 407, url: nextUrl })
          // Deliberately NEVER emit dom-ready!
        }, 5)
      },
    })
    const started = Date.now()
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'http-407', op: 'navigate', url: 'https://proxy.example.com/page?k=1' }),
      error => {
        assert.equal(error.code, 'AUTH_REQUIRED')
        assert.match(error.message, /HTTP 407/)
        assert.equal(error.url, 'https://proxy.example.com/page')
        return true
      },
    )
    assert.ok(Date.now() - started < 500, '401/407 header must fast-fail immediately')
    await h.browser.closeOffscreen(h.browser.offscreen.get('http-407'))
  }

  // Case C: will-redirect to DSH forbiddenOrigin fails IMMEDIATELY with FORBIDDEN_ORIGIN (no 20s hang!)
  {
    const h = createHarness({
      navSettleMs: 1500,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          wc.emit('will-redirect', { isMainFrame: true, url: 'http://127.0.0.1:43100/steal', preventDefault() {} }, 'http://127.0.0.1:43100/steal')
        }, 5)
      },
    })
    const started = Date.now()
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'redir-dsh', op: 'navigate', url: 'https://evil.example.com/bounce' }),
      error => {
        assert.equal(error.code, 'FORBIDDEN_ORIGIN')
        assert.match(error.message, /FORBIDDEN_ORIGIN/)
        return true
      },
    )
    assert.ok(Date.now() - started < 500, 'FORBIDDEN_ORIGIN redirect must fail immediately')
    await h.browser.closeOffscreen(h.browser.offscreen.get('redir-dsh'))
  }

  // Case D: Plain HTTP 403 (even without dom-ready!) returns NAV_FORBIDDEN, NOT AUTH_REQUIRED
  {
    const h = createHarness({
      navSettleMs: 15,
      http403FallbackMs: 40,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 403, url: nextUrl })
          // No dom-ready -> independent 403 short fallback timer fires
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'plain-403', op: 'navigate', url: 'https://denied.example.com/resource' }),
      error => {
        assert.equal(error.code, 'NAV_FORBIDDEN')
        assert.match(error.message, /NAV_FORBIDDEN：目标页面拒绝访问（HTTP 403/)
        return true
      },
    )
    await h.browser.closeOffscreen(h.browser.offscreen.get('plain-403'))
  }

  // Case D2: did-fail-load classifies certificate / timeout / network errors into NAV_CERTIFICATE / NAV_TIMEOUT / NAV_NETWORK
  {
    const h = createHarness({
      navSettleMs: 15,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          if (nextUrl.includes('cert')) wc.emit('did-fail-load', {}, -202, 'ERR_CERT_AUTHORITY_INVALID', nextUrl, true)
          else if (nextUrl.includes('timeout')) wc.emit('did-fail-load', {}, -118, 'ERR_CONNECTION_TIMED_OUT', nextUrl, true)
          else wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', nextUrl, true)
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'fail-cert', op: 'navigate', url: 'https://cert.example.com/' }),
      error => error.code === 'NAV_CERTIFICATE' && /^NAV_CERTIFICATE：/.test(error.message),
    )
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'fail-timeout', op: 'navigate', url: 'https://timeout.example.com/' }),
      error => error.code === 'NAV_TIMEOUT' && /^NAV_TIMEOUT：/.test(error.message),
    )
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'fail-net', op: 'navigate', url: 'https://nx.example.com/' }),
      error => error.code === 'NAV_NETWORK' && /^NAV_NETWORK：/.test(error.message),
    )
    for (const id of ['fail-cert', 'fail-timeout', 'fail-net']) {
      await h.browser.closeOffscreen(h.browser.offscreen.get(id))
    }
  }

  // Case D3: New main-frame did-start-navigation clears stale 403 timer and resets statusCode
  {
    const h = createHarness({
      navSettleMs: 20,
      http403FallbackMs: 30,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 403, url: nextUrl })
          setTimeout(() => {
            const recoveredUrl = 'https://recovered.example.com/ok'
            wc.emit('did-start-navigation', {}, recoveredUrl, false, true)
            wc.setURL(recoveredUrl)
            h.emitHeaders('persist:kode-sidebar-browser', { resourceType: 'mainFrame', webContentsId: wc.id, statusCode: 200, url: recoveredUrl })
            wc.emit('dom-ready')
          }, 10)
        }, 5)
      },
    })
    const ok = await h.browser.command(h.owner, 'background', { sessionId: 'stale-403', op: 'navigate', url: 'https://initial.example.com/start' })
    assert.equal(ok.url, 'https://recovered.example.com/ok')
    assert.equal(ok.navState.statusCode, 200)
    await h.browser.closeOffscreen(h.browser.offscreen.get('stale-403'))
  }

  // Case E: HTTP 403 + visible Cloudflare Turnstile fast-fails as CAPTCHA_REQUIRED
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
      () => h.browser.command(h.owner, 'background', { sessionId: 'captcha-403', op: 'navigate', url: 'https://protected.example.com/' }),
      error => {
        assert.equal(error.code, 'CAPTCHA_REQUIRED')
        assert.match(error.message, /CAPTCHA_REQUIRED.*人机验证\/验证码/)
        return true
      },
    )
    await h.browser.closeOffscreen(h.browser.offscreen.get('captcha-403'))
  }

  // Case F: login / select-client-certificate / wxwork:// immediate fast-fail
  {
    const h = createHarness({
      navSettleMs: 1500,
      onLoadURL: (wc, nextUrl) => {
        wc.setURL(nextUrl)
        setTimeout(() => {
          if (nextUrl.includes('basic')) wc.emit('login', { preventDefault() {} }, { url: nextUrl }, { scheme: 'basic' }, () => {})
          else if (nextUrl.includes('mtls')) wc.emit('select-client-certificate', { preventDefault() {} }, nextUrl, [], () => {})
          else wc.emit('will-navigate', { isMainFrame: true, url: 'wxwork://sso/login', preventDefault() {} }, 'wxwork://sso/login')
        }, 5)
      },
    })
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'login-ev', op: 'navigate', url: 'https://basic.example.com/' }),
      /AUTH_REQUIRED.*HTTP Basic\/NTLM/,
    )
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'cert-ev', op: 'navigate', url: 'https://mtls.example.com/' }),
      /AUTH_REQUIRED.*客户端证书/,
    )
    await assert.rejects(
      () => h.browser.command(h.owner, 'background', { sessionId: 'scheme-ev', op: 'navigate', url: 'https://work.example.com/' }),
      /AUTH_REQUIRED.*wxwork:/,
    )
    for (const id of ['login-ev', 'cert-ev', 'scheme-ev']) {
      await h.browser.closeOffscreen(h.browser.offscreen.get(id))
    }
  }
})

test('offscreen pool enforces atomic maxOffscreenPages=1 limit across concurrent ephemeral creates', async () => {
  let maxObservedSize = 0
  const h = createHarness({
    maxOffscreenPages: 1,
    navSettleMs: 25,
    onLoadURL: (wc, nextUrl) => {
      wc.setURL(nextUrl)
      maxObservedSize = Math.max(maxObservedSize, h.browser.offscreen.size)
      setTimeout(() => wc.emit('dom-ready'), 15)
    },
  })

  const results = await Promise.allSettled([
    h.browser.command(h.owner, 'background', { sessionId: 'conc-1', ephemeral: true, op: 'navigate', url: 'https://one.example.com/' }),
    h.browser.command(h.owner, 'background', { sessionId: 'conc-2', ephemeral: true, op: 'navigate', url: 'https://two.example.com/' }),
  ])
  const fulfilled = results.filter(item => item.status === 'fulfilled')
  const rejected = results.filter(item => item.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.equal(rejected[0].reason.code, 'OFFSCREEN_POOL_FULL')
  assert.equal(maxObservedSize, 1)
  assert.equal(h.browser.offscreen.size, 1)
  for (const entry of [...h.browser.offscreen.values()]) await h.browser.closeOffscreen(entry)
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

test('CDP actions share startup and isolate the binding by view and session', async () => {
  let starts = 0
  let stops = 0
  const { browser, owner, page } = createHarness({
    async startBrowserCdpProxy(contents, { onStop, validateUrl }) {
      starts++
      assert.equal(contents, page.view.webContents)
      assert.throws(() => validateUrl(owner.origin), /FORBIDDEN_ORIGIN/)
      return {
        endpoint: { wsUrl: 'ws://127.0.0.1:123/token', targetId: 'target' },
        stop() { stops++; onStop() },
      }
    },
  })
  const data = { id: page.id, sessionId: 'owner-session' }
  assert.equal(await browser.command(owner, 'cdp-get', data), null)
  await assert.rejects(browser.command(owner, 'cdp-start', { id: page.id }), { code: 'INVALID_REQUEST' })
  const [first, second] = await Promise.all([
    browser.command(owner, 'cdp-start', data),
    browser.command(owner, 'cdp-start', data),
  ])
  assert.equal(starts, 1)
  assert.equal(first, second)
  assert.equal(await browser.command(owner, 'cdp-get', data), first)
  await assert.rejects(browser.command({ ...owner }, 'cdp-get', data), { code: 'FORBIDDEN_OWNER' })
  await assert.rejects(browser.command(owner, 'cdp-stop', { ...data, sessionId: 'other' }), { code: 'FORBIDDEN_OWNER' })
  await browser.command(owner, 'cdp-stop', data)
  assert.equal(stops, 1)
  assert.equal(await browser.command(owner, 'cdp-get', data), null)
  await browser.command(owner, 'cdp-start', data)
  await browser.command(owner, 'close', { id: page.id })
  assert.equal(stops, 2)
})

test('created tabs retain their Owner session for CDP start and lookup', async () => {
  const { browser, owner } = createHarness()
  await browser.command(owner, 'create', { id: 'bound', sessionId: 'owner-session', url: 'https://example.com/' })
  for (const action of ['cdp-start', 'cdp-get']) {
    await assert.rejects(browser.command(owner, action, {
      id: 'bound', sessionId: 'other-session',
    }), { code: 'FORBIDDEN_OWNER' })
  }
  assert.equal(await browser.command(owner, 'cdp-get', { id: 'bound', sessionId: 'owner-session' }), null)
  await browser.command(owner, 'close', { id: 'bound' })
})

test('blocks forbidden DSH loopback aliases on the same port', () => {
  const { browserUrl } = createHarness()
  const hosts = ['127.0.0.1', 'localhost', 'localhost.', 'localhost%2e', '[::1]', '[::ffff:127.0.0.1]']
  for (const forbidden of hosts) {
    for (const host of hosts) {
      assert.throws(() => browserUrl('http://' + host + ':43100/path', ['http://' + forbidden + ':43100']), {
        code: 'FORBIDDEN_ORIGIN',
      })
    }
  }
  assert.equal(browserUrl('http://localhost:43101/', ['http://127.0.0.1:43100']), 'http://localhost:43101/')
  assert.throws(() => browserUrl('http://localhost/', ['http://[::1]:80']), { code: 'FORBIDDEN_ORIGIN' })
})


test('idempotent create requires the existing tab session to match', async () => {
  const { browser, owner, createdViews } = createHarness()
  const url = 'https://example.com/'
  for (const sessionId of [undefined, 'owner-session']) {
    const id = sessionId ?? 'legacy'
    const data = { id, url, sessionId }
    const first = await browser.command(owner, 'create', data)
    assert.equal((await browser.command(owner, 'create', data)).id, first.id)
    await assert.rejects(browser.command(owner, 'create', {
      ...data, sessionId: 'other-session',
    }), { code: 'FORBIDDEN_OWNER' })
    if (sessionId) {
      await assert.rejects(browser.command(owner, 'create', { id, url }), { code: 'FORBIDDEN_OWNER' })
    }
    await browser.command(owner, 'close', { id })
  }
  assert.equal(createdViews.length, 2)
})
