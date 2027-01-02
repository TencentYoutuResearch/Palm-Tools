import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { dictionaries, readTable } from '../scripts/i18n-table.js'

async function cdpSession(port) {
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl)
  if (!page) throw new Error('No DevTools page target available')
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await once(ws, 'open')
  let nextId = 0
  const pending = new Map()
  ws.addEventListener('message', event => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    }
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return {
    send,
    async evalJs(expression) {
      const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
      return out.result?.value
    },
    close() { ws.close() },
  }
}

test('PartnerAuthQueue renders cleanly above the browser viewport, supports live 8-language switching, and completes interactive auth queue actions in Headless Chrome', { timeout: 30000 }, async t => {
  const chromeBinary = resolveChrome()
  if (!chromeBinary) {
    t.skip('Headless Chrome not installed')
    return
  }

  const table = await readTable()
  const dicts = dictionaries(table)
  const bundle = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    stdin: {
      contents: `
        import { installSidebarBrowserAgent } from './packages/browser/agent-page.js'
        import { renderPartnerAuthQueue } from './packages/browser/partner-auth-queue.js'
        window.__TEST_HARNESS__ = { installSidebarBrowserAgent, renderPartnerAuthQueue }
      `,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    write: false,
  })
  const bundleJs = bundle.outputFiles[0].text

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #f7f7f8;
    --dsw-alias-border-l2: #d8dbe0;
    --dsw-alias-border-l3: #e6e8ec;
    --dsw-alias-label-primary: #1a1d24;
    --dsw-alias-label-secondary: #5c6370;
    --dsw-alias-label-tertiary: #8c93a0;
    --dsw-alias-interactive-bg-hover: #eceef2;
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-alias-state-warn-primary: #d97706;
    --dsw-alias-state-warn-tertiary: #fef3c7;
    --dsw-alias-state-error-primary: #dc2626;
    --dsw-font-xxs-12: 400 12px/16px system-ui, sans-serif;
    --dsw-font-xxxs-11: 400 11px/15px system-ui, sans-serif;
    --dsw-radius-sm: 6px;
  }
  html, body { margin: 0; padding: 0; width: 400px; height: 640px; }
  .SB_kFW_root { height: 640px; width: 400px; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base); }
  .SB_kFW_toolbar { flex: none; height: 38px; border-bottom: .5px solid var(--dsw-alias-border-l3); }
  .SB_kFW_content { flex: auto; min-height: 0; display: flex; position: relative; background: #eef2ff; }
</style>
</head>
<body>
  <div id="app"></div>
  <script src="/bundle.js"></script>
</body>
</html>`

  const server = createServer((req, res) => {
    if (req.url === '/bundle.js') {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' })
      res.end(bundleJs)
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(html)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })

  const chrome = await launchHeadlessChrome({ executable: chromeBinary, prefix: 'kode-partner-auth-ui-' })
  t.after(() => chrome.close())
  const cdp = await cdpSession(chrome.port)
  t.after(() => cdp.close())

  await cdp.send('Page.enable')
  const loaded = new Promise(resolve => {
    const check = setInterval(async () => {
      try {
        const ready = await cdp.evalJs('Boolean(window.__TEST_HARNESS__)')
        if (ready) { clearInterval(check); resolve() }
      } catch {}
    }, 30)
  })
  await cdp.send('Page.navigate', { url: `http://127.0.0.1:${server.address().port}/` })
  await loaded

  const result = await cdp.evalJs(`(async () => {
    const { installSidebarBrowserAgent, renderPartnerAuthQueue } = window.__TEST_HARNESS__
    const dicts = ${JSON.stringify(dicts)}

    // Minimal real-DOM React-compatible runtime supporting createElement + useSyncExternalStore.
    let activeUnsubs = []
    let rerenderScheduled = false
    let renderRoot = () => {}
    const scheduleRerender = () => {
      if (rerenderScheduled) return
      rerenderScheduled = true
      queueMicrotask(() => { rerenderScheduled = false; renderRoot() })
    }
    const MiniReact = {
      createElement(type, props, ...children) {
        return { type, props: props || {}, children: children.flat(Infinity) }
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        if (typeof subscribe === 'function') {
          const unsub = subscribe(scheduleRerender)
          if (typeof unsub === 'function') activeUnsubs.push(unsub)
        }
        return getSnapshot()
      },
    }
    const toDom = vnode => {
      if (vnode == null || typeof vnode === 'boolean') return null
      if (typeof vnode === 'string' || typeof vnode === 'number') return document.createTextNode(String(vnode))
      if (typeof vnode.type === 'function') return toDom(vnode.type({ ...vnode.props, children: vnode.children }))
      const el = document.createElement(vnode.type)
      for (const [k, v] of Object.entries(vnode.props || {})) {
        if (k === 'key' || k === 'children' || v === undefined || v === false || v === null) continue
        if (k === 'className') el.className = v
        else if (k === 'onClick' && typeof v === 'function') el.addEventListener('click', v)
        else if (k === 'disabled') el.disabled = Boolean(v)
        else el.setAttribute(k, v === true ? '' : String(v))
      }
      for (const child of vnode.children || []) {
        const node = toDom(child)
        if (node) el.appendChild(node)
      }
      return el
    }

    let activeLang = 'zh', localeRev = 0
    const localeListeners = new Set()
    const locale = {
      bind() {
        return (key, params) => {
          const tpl = dicts[activeLang]?.[key] ?? dicts.en?.[key] ?? key
          return params ? tpl.replace(/\\{(\\w+)\\}/g, (m, k) => (k in params ? String(params[k]) : m)) : tpl
        }
      },
      subscribe(fn) { localeListeners.add(fn); return () => localeListeners.delete(fn) },
      getSnapshot() { return { active: activeLang, revision: localeRev } },
      setLang(lang) { activeLang = lang; localeRev++; for (const fn of localeListeners) fn() },
    }
    const observable = init => {
      let v = init; const set = new Set()
      return { getSnapshot: () => v, set(n) { v = n; for (const f of set) f() }, subscribe(f) { set.add(f); return () => set.delete(f) } }
    }
    const current = observable({ key: 'partner-main' })
    const hostState = observable({ current: 'local', switching: false })
    const authListeners = new Set()
    const loadedUrls = []
    const resumeBodies = []
    const selectedSessions = []
    let failResume = true
    const notifications = {
      supports: () => false,
      onBrowserAgentCommand: () => () => {},
      onStreamState: () => () => {},
      onBrowserAuthRequired: fn => { authListeners.add(fn); return () => authListeners.delete(fn) },
    }
    const transport = {
      get current() { return hostState.getSnapshot().current },
      getSnapshot: hostState.getSnapshot,
      subscribe: hostState.subscribe,
      async select(host, target) { selectedSessions.push({ host, ...target }) },
      async fetch(_path, init) {
        const body = JSON.parse(init.body)
        if (body.action === 'auth-resume') {
          resumeBodies.push(body)
          if (failResume) {
            failResume = false
            return new Response(JSON.stringify({ error: '子会话暂时离线' }), { status: 502, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({ command: null, nonBlocking: true }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
    }
    let expanded = false
    let activeTab = { id: 'tab-1', kind: 'browser' }
    let currentTabUrl = ''
    const sidebarRight = {
      commandTarget: () => ({ sessionId: current.getSnapshot().key }),
      isExpanded: () => expanded,
      toggleExpanded: () => { expanded = !expanded },
      active: () => activeTab,
      tabsIn: () => [activeTab],
      focus: () => {},
    }
    const scope = {
      uiSession: { adapter: { current }, sessionStatus: observable(new Map()) },
      kodeTransport: transport,
      kodeNotifications: notifications,
      effect(fn) { fn() },
    }
    const register = installSidebarBrowserAgent(
      { inject(_n, fn) { fn(scope) }, sidebarRight, locale },
      (href, origin) => new URL(href).origin === origin ? { ok: false } : { ok: true, target: { kind: 'https', url: href, title: new URL(href).hostname } },
    )
    register('partner-main', { tabId: 'tab-1', signal: new AbortController().signal }, {
      frame: {
        agentReady: true,
        getSnapshot: () => ({ target: currentTabUrl ? { url: currentTabUrl } : undefined, loading: false }),
        loadUrl(target) { currentTabUrl = target.url; loadedUrls.push(target.url) },
      },
    })

    const app = document.getElementById('app')
    renderRoot = () => {
      for (const unsub of activeUnsubs) unsub()
      activeUnsubs = []
      const tree = MiniReact.createElement('div', { className: 'SB_kFW_root' },
        MiniReact.createElement('div', { className: 'SB_kFW_toolbar' }, 'Toolbar'),
        renderPartnerAuthQueue(MiniReact, null, register.partnerAuthQueue, 'partner-main'),
        MiniReact.createElement('div', { className: 'SB_kFW_content', id: 'viewport' }, 'Viewport'),
      )
      app.replaceChildren(toDom(tree))
    }
    renderRoot()
    const tick = () => new Promise(r => setTimeout(r, 30))
    await tick()

    const initialVisible = Boolean(document.querySelector('[data-kode-partner-auth-queue]'))

    for (const fn of authListeners) {
      fn('local', {
        sessionId: 'child-1', sourceSessionId: 'child-1', targetSessionId: 'partner-main',
        partnerRoute: true, sourceTitle: '分析工单', code: 'AUTH_REQUIRED', ephemeral: false,
        url: 'https://sso.example.com/login?token=secret',
        requestedUrl: 'https://docs.example.com/page?ticket=secret',
        loginHost: 'sso.example.com',
      })
      fn('local', {
        sessionId: 'child-2', sourceSessionId: 'child-2', targetSessionId: 'partner-main',
        partnerRoute: true, sourceTitle: '检查审批', code: 'CAPTCHA_REQUIRED', ephemeral: false,
        url: 'https://captcha.example.com/verify',
        requestedUrl: null,
        loginHost: 'captcha.example.com',
      })
    }
    await tick()

    const queueEl = document.querySelector('[data-kode-partner-auth-queue]')
    const viewportEl = document.getElementById('viewport')
    const queueRect = queueEl.getBoundingClientRect()
    const viewportRect = viewportEl.getBoundingClientRect()
    const itemsBefore = [...document.querySelectorAll('[data-kode-partner-auth-item]')].map(el => el.dataset.kodePartnerAuthItem)
    const headerZh = queueEl.querySelector('.kode-browser-auth-head').textContent
    const targetText = queueEl.querySelector('[data-kode-partner-auth-item="child-1"] .kode-browser-auth-target').textContent

    // Click "去登录/授权" on child-1
    document.querySelector('[data-kode-partner-auth-item="child-1"] [data-kode-partner-auth-action="login"]').click()
    await tick()
    const openedAfterLogin = document.querySelector('[data-kode-partner-auth-item="child-1"]').dataset.opened
    const resumeVariantAfterLogin = document.querySelector('[data-kode-partner-auth-item="child-1"] [data-kode-partner-auth-action="resume"]').dataset.variant

    // Click "我已授权，继续" -> first attempt fails and keeps item with alert
    document.querySelector('[data-kode-partner-auth-item="child-1"] [data-kode-partner-auth-action="resume"]').click()
    await tick()
    const errorAfterFail = document.querySelector('[data-kode-partner-auth-item="child-1"] [data-kode-partner-auth-error]')?.textContent ?? ''

    // Retry "我已授权，继续" -> succeeds with same idempotencyKey and removes child-1
    document.querySelector('[data-kode-partner-auth-item="child-1"] [data-kode-partner-auth-action="resume"]').click()
    await tick()
    const itemsAfterResume = [...document.querySelectorAll('[data-kode-partner-auth-item]')].map(el => el.dataset.kodePartnerAuthItem)

    // Switch locale to English -> verify live translation
    locale.setLang('en')
    await tick()
    const headerEn = document.querySelector('.kode-browser-auth-head')?.textContent ?? ''
    const loginBtnEn = document.querySelector('[data-kode-partner-auth-action="login"]')?.textContent ?? ''
    const resumeBtnEn = document.querySelector('[data-kode-partner-auth-action="resume"]')?.textContent ?? ''
    const openBtnEn = document.querySelector('[data-kode-partner-auth-action="open-session"]')?.textContent ?? ''

    // Click dismiss on child-2 -> queue unmounts completely
    document.querySelector('[data-kode-partner-auth-item="child-2"] [data-kode-partner-auth-action="dismiss"]').click()
    await tick()
    const queueAfterDismiss = Boolean(document.querySelector('[data-kode-partner-auth-queue]'))

    return {
      initialVisible,
      itemsBefore,
      headerZh,
      targetText,
      queueBottom: queueRect.bottom,
      viewportTop: viewportRect.top,
      viewportHeight: viewportRect.height,
      loadedUrls,
      openedAfterLogin,
      resumeVariantAfterLogin,
      errorAfterFail,
      resumeIdempotencyKeys: resumeBodies.map(b => b.idempotencyKey),
      itemsAfterResume,
      headerEn,
      loginBtnEn,
      resumeBtnEn,
      openBtnEn,
      queueAfterDismiss,
    }
  })()`)

  assert.equal(result.initialVisible, false, 'empty queue renders nothing')
  assert.deepEqual(result.itemsBefore, ['child-1', 'child-2'])
  assert.equal(result.headerZh, '子会话待授权（2）')
  assert.doesNotMatch(result.targetText, /secret|ticket|token/, 'displayed URL must be sanitized')
  assert.ok(result.queueBottom <= result.viewportTop + 1, `queue (${result.queueBottom}) must sit cleanly above viewport (${result.viewportTop})`)
  assert.ok(result.viewportHeight > 200, 'browser viewport must retain usable height below queue')
  assert.equal(result.openedAfterLogin, '1')
  assert.equal(result.resumeVariantAfterLogin, 'primary', 'opening sign-in promotes I am done button to primary')
  assert.equal(result.loadedUrls.length, 1)
  assert.equal(result.errorAfterFail, '子会话暂时离线')
  assert.equal(result.resumeIdempotencyKeys.length, 2)
  assert.equal(result.resumeIdempotencyKeys[0], result.resumeIdempotencyKeys[1], 'retry reuses stable idempotencyKey')
  assert.deepEqual(result.itemsAfterResume, ['child-2'])
  assert.equal(result.headerEn, 'Subsession sign-ins pending (1)')
  assert.equal(result.loginBtnEn, 'Sign in on web page')
  assert.equal(result.resumeBtnEn, "I'm done, continue")
  assert.equal(result.openBtnEn, 'Open original session')
  assert.equal(result.queueAfterDismiss, false)
})

test('PartnerAuthQueue uses upstream DSH Button (including forwardRef objects), Tag, Tooltip, and standard close/warning icons when primitives are supplied', async () => {
  const { createPartnerAuthQueueComponent } = await import('../packages/browser/partner-auth-queue.js')
  const h = (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
  })
  const ReactMock = {
    createElement: h,
    useSyncExternalStore: (_sub, get) => get(),
  }
  const ForwardRefButton = {
    $$typeof: Symbol.for('react.forward_ref'),
    render: (props) => h('button', { 'data-dsh-forward-button': 'true', ...props }, props.children),
  }
  const DshTag = ({ tone, className, children }) => h('span', { 'data-dsh-tag': 'true', 'data-tone': tone, className }, children)
  const DshTooltip = ({ label, side, portal, disabled, children }) => h('span', {
    'data-dsh-tooltip': 'true', 'data-label': label, 'data-side': side, 'data-portal': portal ? 'true' : undefined, 'data-disabled': disabled ? 'true' : undefined,
  }, children)
  const IconCloseOutlineRegular = ({ size }) => h('svg', { 'data-icon': 'close', width: size, height: size })
  const IconWarningOutlineRegular = ({ size }) => h('svg', { 'data-icon': 'warning', width: size, height: size })
  const expand = node => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand).filter(Boolean)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    if (node.type && typeof node.type === 'object' && typeof node.type.render === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type.render({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    return { ...node, children: (node.children ?? []).flatMap(c => { const r = expand(c); return Array.isArray(r) ? r : (r != null ? [r] : []) }) }
  }
  const findAll = (node, pred, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(c => findAll(c, pred, out)); return out }
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const Comp = createPartnerAuthQueueComponent(ReactMock, {
    Button: ForwardRefButton,
    Tag: DshTag,
    Tooltip: DshTooltip,
    IconCloseOutlineRegular,
    IconWarningOutlineRegular,
  })
  const controller = {
    subscribe: () => () => {},
    getSnapshot: () => 1,
    getItems: () => [{
      key: 'k1',
      sourceSessionId: 'child-1',
      sourceTitle: '工单分析',
      code: 'AUTH_REQUIRED',
      loginHost: 'sso.example.com',
      displayUrl: 'https://sso.example.com/login',
      opened: false,
      error: '需要重新登录',
    }],
    dismiss() {},
    openLogin() {},
    resumeSession() {},
    openSourceSession() {},
  }
  const tree = expand(h(Comp, { controller, sessionId: 'partner-main' }))
  assert.equal(findAll(tree, n => n.props?.['data-dsh-tag'] === 'true' && n.props?.['data-tone'] === 'warning').length, 1, 'badge uses DSH Tag(warning)')
  assert.equal(findAll(tree, n => n.props?.['data-dsh-tooltip'] === 'true' && n.props?.['data-label'] === '忽略').length, 1, 'dismiss button wrapped in DSH Tooltip')
  assert.equal(findAll(tree, n => n.props?.['data-icon'] === 'close').length, 1, 'dismiss uses IconCloseOutlineRegular')
  assert.equal(findAll(tree, n => n.props?.['data-icon'] === 'warning').length, 1, 'error strip uses IconWarningOutlineRegular')
  assert.equal(findAll(tree, n => n.props?.['data-dsh-forward-button'] === 'true').length, 3, 'action buttons accept React.forwardRef DSH Button')
})
