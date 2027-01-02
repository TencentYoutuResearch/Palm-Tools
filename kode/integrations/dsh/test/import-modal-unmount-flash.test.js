import test from 'node:test'
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'

const CHROME_PATH = resolveChrome()
const builtSource = await readAgentClientSource()

function extractTemplateLiteralAt(source, uniqueCssToken) {
  const tokenIdx = source.indexOf(uniqueCssToken)
  assert.ok(tokenIdx >= 0, `missing unique CSS token: ${uniqueCssToken}`)
  const open = source.lastIndexOf('`', tokenIdx)
  assert.ok(open >= 0, `missing opening backtick before: ${uniqueCssToken}`)
  let pos = open + 1
  while (pos < source.length) {
    if (source[pos] === '\\') { pos += 2; continue }
    if (source[pos] === '`') {
      return source
        .slice(open + 1, pos)
        .replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => (name.includes('Size') ? '16' : ''))
        .replace(/\\`/g, '`')
        .replace(/\\\$/g, '$')
        .replace(/\\\\/g, '\\')
    }
    pos += 1
  }
  throw new Error(`unterminated template literal for: ${uniqueCssToken}`)
}

function parseCssColor(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const srgb = /color\(srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)(?:\s*\/\s*([^\s)]+))?\)/.exec(s)
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] !== undefined ? Number(srgb[4]) : 1 }
  const m = /rgba?\(([^)]+)\)/.exec(s)
  if (!m) return { r: 0, g: 0, b: 0, a: 0 }
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
}

function decodePngScanlineVariance(buf, x0, x1, y) {
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  const ct = buf[25]
  const bpp = ct === 6 ? 4 : 3
  const chunks = []
  let off = 8
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') chunks.push(buf.subarray(off + 8, off + 8 + len))
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(chunks))
  const stride = w * bpp
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let row = 0; row <= Math.min(y, h - 1); row++) {
    const f = raw[row * (stride + 1)]
    const base = row * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[base + i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = x
      if (f === 1) v = (x + a) & 255
      else if (f === 2) v = (x + b) & 255
      else if (f === 3) v = (x + ((a + b) >> 1)) & 255
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      cur[i] = v
    }
    prev.set(cur)
  }
  const reds = []
  for (let px = Math.max(0, x0); px <= Math.min(w - 1, x1); px++) reds.push(cur[px * bpp])
  const mean = reds.reduce((s, v) => s + v, 0) / Math.max(1, reds.length)
  return reds.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, reds.length)
}

function createPluginHarness({ layout, drawerOpen = false } = {}) {
  let plugin
  const registry = []
  const disposers = []
  const dispatched = []
  const effects = []

  const react = {
    Fragment: Symbol.for('react.fragment'),
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect: fn => { effects.push(fn) },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn,
    useId: () => 'id-1',
    useSyncExternalStore: (subscribe, get) => {
      subscribe(() => {})
      return get()
    },
  }
  const primitives = new Proxy({}, { get: (_obj, key) => (key === 'useModalLayer' ? () => {} : key) })
  const doc = {
    documentElement: { hasAttribute: () => false, classList: { toggle() {}, remove() {} } },
    createElement: () => ({ remove() {}, setAttribute() {} }),
    head: { append() {} },
    body: { append() {} },
    querySelector: sel => (drawerOpen && sel.includes('data-shortcut-modal="sidebar"') ? { nodeType: 1 } : null),
    addEventListener() {},
    removeEventListener() {},
  }
  const win = {
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: event => dispatched.push(event),
    __ModuleLoader__: {
      load: def => {
        plugin = def.factory(name => (name === 'react' ? react : primitives))
      },
    },
  }
  const env = {
    setTimeout: (...args) => setTimeout(...args).unref(),
    clearTimeout,
    setInterval: () => 0,
    clearInterval() {},
    AbortController,
    AbortSignal,
    URLSearchParams,
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail } },
    window: win,
    document: doc,
    fetch: async () => ({ ok: true, json: async () => ({}) }),
  }
  const envKeys = Object.keys(env)
  new Function('globalThis', ...envKeys, builtSource)(env, ...envKeys.map(k => env[k]))

  const ctx = {
    provide(name, value) { this[name] = value },
    get(name) { return this[name] },
    sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
    remote: { $host: { isLoopback: true } },
    workspaces: {},
    layout,
    slots: {
      entries: name => registry.filter(row => row.options.name === name),
      subscribe: () => () => {},
      inject(_name, callback) {
        const res = callback()
        if (res?.next) for (const _ of res) {}
        if (typeof res === 'function') disposers.push(res)
      },
      register(options, component) {
        const record = { options, component }
        registry.push(record)
        return () => {
          const i = registry.indexOf(record)
          if (i >= 0) registry.splice(i, 1)
        }
      },
    },
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    inject(_deps, callback) {
      callback(this)
    },
  }

  plugin.apply(ctx)
  return {
    ctx,
    dispatched,
    disposers,
    renderComponent(fn) {
      const node = fn()
      if (node && typeof node.type === 'function') node.type(node.props)
      const queued = effects.splice(0)
      for (const effect of queued) effect()
    },
    dispose() {
      while (disposers.length) disposers.pop()()
    },
  }
}

test('layout.selectPanel("kode-resume") intercepts without switching main panel, preserves legacy route, and restores cleanly on dispose', () => {
  // 1. Prototype-based LayoutController (exact match with upstream DSH LayoutController)
  class FakeLayoutController {
    constructor() {
      this.activePanelId = null
      this.calls = []
      this.toggles = 0
      this.navigation = new AbortController()
    }
    selectPanel(panelId) {
      this.navigation.abort()
      this.calls.push(panelId)
      this.activePanelId = panelId
    }
    beginNavigation() {
      this.navigation.abort()
      this.navigation = new AbortController()
      return this.navigation.signal
    }
    toggleSidebar() {
      this.toggles += 1
    }
  }

  const controller = new FakeLayoutController()
  const h = createPluginHarness({ layout: controller })

  // Pending async navigation (e.g. openWorkspaceSession / restoreSelection) must be aborted
  let pendingAbortCount = 0
  const pendingSignal = controller.beginNavigation()
  pendingSignal.addEventListener('abort', () => { pendingAbortCount += 1 })
  assert.equal(pendingSignal.aborted, false)

  // Sidebar click triggers layout.selectPanel('kode-resume')
  controller.selectPanel('kode-resume')
  assert.equal(pendingSignal.aborted, true, 'kode-resume intercept must abort pending navigation signal')
  assert.equal(pendingAbortCount, 1, 'pending navigation abort listener fires once')
  assert.deepEqual(controller.calls, [], 'underlying LayoutController.selectPanel must NOT be called for kode-resume')
  assert.equal(controller.activePanelId, null, 'activePanelId stays null so conversation never unmounts')
  assert.equal(h.dispatched.length, 1)
  assert.equal(h.dispatched[0].type, 'kode-resume-session')
  assert.deepEqual(h.dispatched[0].detail, { global: true, hostId: 'local' })

  // Next navigation after intercept starts with a fresh non-aborted signal
  const nextSignal = controller.beginNavigation()
  assert.equal(nextSignal.aborted, false)

  // Other panels continue to work normally
  controller.selectPanel('kode-memory')
  assert.deepEqual(controller.calls, ['kode-memory'])
  assert.equal(controller.activePanelId, 'kode-memory')

  // Clicking import while on another panel dispatches event without churning activePanelId
  controller.selectPanel('kode-resume')
  assert.deepEqual(controller.calls, ['kode-memory'])
  assert.equal(controller.activePanelId, 'kode-memory')
  assert.equal(h.dispatched.length, 2)

  // Returning to conversation still works
  controller.selectPanel(null)
  assert.deepEqual(controller.calls, ['kode-memory', null])
  assert.equal(controller.activePanelId, null)

  // Legacy main slot route (KodeResumePage) remains compatible
  const mainResume = h.ctx.slots.entries('main').find(e => e.options.key === 'kode-resume')
  assert.ok(mainResume, 'legacy main slot kode-resume remains registered')
  h.renderComponent(() => mainResume.component())
  assert.equal(h.dispatched.length, 3)
  assert.equal(h.dispatched[2].type, 'kode-resume-session')
  assert.deepEqual(controller.calls, ['kode-memory', null, null])

  // Dispose restores original prototype method cleanly
  h.dispose()
  assert.equal(Object.hasOwn(controller, 'selectPanel'), false, 'dispose removes instance shadow property')
  assert.equal(controller.selectPanel, FakeLayoutController.prototype.selectPanel)
  controller.selectPanel('kode-resume')
  assert.deepEqual(controller.calls, ['kode-memory', null, null, 'kode-resume'])

  // 2. Narrow drawer mode closes the drawer via toggleSidebar without switching main panel
  const drawerController = new FakeLayoutController()
  const hDrawer = createPluginHarness({ layout: drawerController, drawerOpen: true })
  drawerController.selectPanel('kode-resume')
  assert.deepEqual(drawerController.calls, [], 'narrow drawer import click must not switch main panel')
  assert.equal(drawerController.toggles, 1, 'narrow drawer closes cleanly via toggleSidebar')
  assert.equal(hDrawer.dispatched.length, 1)
  hDrawer.dispose()

  // 3. Plain-object layout (as in unit tests) restores original own property descriptor on dispose
  const plainCalls = []
  const origFn = id => plainCalls.push(id)
  const plainLayout = { selectPanel: origFn }
  const hPlain = createPluginHarness({ layout: plainLayout })
  plainLayout.selectPanel('kode-resume')
  assert.deepEqual(plainCalls, [])
  assert.equal(hPlain.dispatched.length, 1)
  hPlain.dispose()
  assert.equal(plainLayout.selectPanel, origFn)
})

test('Headless Chrome: clicking sidebar "导入会话" keeps body[data-kode-scene-glass="snapshot"], never revokes --kode-glass-blurred-poster, and never flashes sidebar/composer to bare 0.48-0.62 translucency', { skip: !CHROME_PATH }, async () => {
  const css = [
    extractTemplateLiteralAt(builtSource, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(builtSource, '.kode-bot-settings-topbar{'),
  ].join('\n')

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,820'],
    prefix: 'kode-import-unmount-flash-',
  })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', e => {
      const m = JSON.parse(String(e.data))
      if (!m.id || !pending.has(m.id)) return
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const ev = async expression => {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) {
        throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || JSON.stringify(r.exceptionDetails))
      }
      return r.result.value
    }
    const shotBuf = async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos" data-platform="darwin"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1280px; height: 820px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-layer-2: rgb(250, 252, 255);
        --dsw-alias-bg-module-platform: rgb(236, 239, 244);
        --dsw-specific-sidebar-fill: rgb(243, 244, 246);
        --dsw-specific-input-major: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
        --dsw-alias-border-l1: rgba(15, 23, 42, .12);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-alias-border-l3: rgba(15, 23, 42, .14);
        --dsw-radius-lg: 12px;
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(20, 22, 28);
        --dsw-alias-bg-layer-1: rgb(32, 36, 46);
        --dsw-alias-bg-layer-2: rgb(22, 26, 36);
        --dsw-alias-bg-module-platform: rgb(36, 40, 51);
        --dsw-specific-sidebar-fill: rgb(24, 26, 34);
        --dsw-specific-input-major: rgb(32, 36, 46);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-label-secondary: rgb(163, 169, 181);
        --dsw-alias-border-l1: rgba(255, 255, 255, .14);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-alias-border-l3: rgba(255, 255, 255, .18);
      }
      [data-slot="root"] { position: relative; width: 1280px; height: 820px; }
      .AppFrame_frame { position: relative; width: 1280px; height: 820px; display: grid; grid-template-columns: 280px 1fr; }
      .AppFrame_sidebarCol { position: relative; }
      .AppFrame_centerCol { position: relative; width: 100%; height: 100%; }
      .AppFrame_mainPanel { position: relative; width: 100%; height: 100%; }
      [data-conversation-content] { position: relative; width: 100%; height: 100%; }
      [data-composer-seat] { position: absolute; left: 320px; bottom: 28px; width: 620px; }
      [data-composer-card] { position: relative; width: 620px; height: 96px; border-radius: 16px; padding: 12px; }
      .Sidebar_root { display: flex; flex-direction: column; gap: 8px; padding: 16px; }
      .Sidebar_panelRow { width: 100%; height: 34px; text-align: left; border: 0; border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
      #import-modal-portal { display: none; position: fixed; inset: 0; z-index: 200; pointer-events: none; }
      #import-modal-portal.is-open { display: block; }
      .kode-import-dialog.kode-import-dialog { position: fixed; top: 140px; left: 420px; width: 520px; height: 300px; border-radius: 16px; padding: 16px; }
      ${css}
    </style></head><body>
      <div data-slot="root">
        <div class="AppFrame_frame" style="grid-template-columns: 280px 1fr 0px;">
          <div id="sidebar-col" class="AppFrame_sidebarCol">
            <div data-slot="sidebar">
              <div class="Sidebar_root">
                <nav aria-label="Panels">
                  <button id="sidebar-import-btn" type="button" class="Sidebar_panelRow" aria-label="导入会话">导入会话</button>
                  <button id="more-import-btn" type="button" class="Sidebar_panelRow" aria-label="更多-导入会话">更多-导入会话</button>
                </nav>
              </div>
            </div>
          </div>
          <div class="AppFrame_centerCol">
            <div id="main-panel" class="AppFrame_mainPanel"></div>
          </div>
        </div>
      </div>
      <div id="import-modal-portal" role="presentation">
        <div id="import-dialog" role="dialog" class="kode-import-dialog">导入会话</div>
      </div>
    </body></html>`

    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 80))

    // Evaluate the real built @kode/dsh client plugin + real createGlassBackdrop + real AppFrame/SidebarRoot panel switch behavior
    await cdp('Runtime.evaluate', {
      expression: `(() => {
        const createGlassBackdrop = ${createGlassBackdrop.toString()};

        // High-contrast 6px vertical stripe wallpaper canvas -> data URL so snapshot blur vs bare 0.48-0.62 translucency is unmistakable
        const wall = document.createElement('canvas');
        wall.width = 1280;
        wall.height = 820;
        const wctx = wall.getContext('2d');
        for (let x = 0; x < 1280; x += 12) {
          wctx.fillStyle = '#ff0066';
          wctx.fillRect(x, 0, 6, 820);
          wctx.fillStyle = '#00ffff';
          wctx.fillRect(x + 6, 0, 6, 820);
        }
        const wallpaperDataUrl = wall.toDataURL('image/png');

        // Build [data-conversation-content][data-kode-scene] subtree (identical to AppFrame 'conversation' slot)
        const mainPanel = document.getElementById('main-panel');
        function makeConversationNode() {
          const conv = document.createElement('div');
          conv.id = 'conv';
          conv.setAttribute('data-conversation-content', '');
          conv.setAttribute('data-content-phase', 'hero');
          conv.setAttribute('data-kode-scene', '');
          conv.style.setProperty('--kode-scene-image', 'url("' + wallpaperDataUrl + '")');
          conv.innerHTML = '<div data-composer-seat=""><div id="composer-card" data-composer-card="">Composer</div></div>';
          return conv;
        }
        mainPanel.appendChild(makeConversationNode());

        // Spy on URL.revokeObjectURL to catch any poster revocation
        window.__revokedUrls = [];
        const origRevoke = URL.revokeObjectURL.bind(URL);
        URL.revokeObjectURL = url => {
          window.__revokedUrls.push(String(url));
          return origRevoke(url);
        };

        // Track every body[data-kode-scene-glass] and --kode-glass-blurred-poster state transition
        window.__glassTimeline = [];
        const bodyObs = new MutationObserver(() => {
          const glass = document.body.getAttribute('data-kode-scene-glass');
          const poster = document.body.style.getPropertyValue('--kode-glass-blurred-poster').trim();
          const sb = getComputedStyle(document.getElementById('sidebar-col'), '::before');
          window.__glassTimeline.push({
            glass,
            poster,
            sidebarImg: sb.backgroundImage,
            sidebarBg: sb.backgroundColor,
          });
        });
        bodyObs.observe(document.body, { attributes: true, attributeFilter: ['data-kode-scene-glass', 'style'] });

        // Real glass-backdrop static scene watcher (same path as production static/still wallpapers)
        const gb = createGlassBackdrop({ autoWatchStaticScene: false });
        window.__watcher = gb.installStaticSceneWatcher({ doc: document, win: window });

        // Real LayoutController + AppFrame MainPanel mount/unmount reactor (mirrors AppFrame.tsx:59-63)
        window.__unmountCount = 0;
        window.__resumeEvents = [];
        window.addEventListener('kode-resume-session', e => {
          window.__resumeEvents.push(e.detail);
          document.getElementById('import-modal-portal').classList.add('is-open');
        });

        let plugin;
        const registry = [];
        const pendingEffects = [];
        const react = {
          Fragment: Symbol.for('react.fragment'),
          createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
          useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
          useEffect: fn => { pendingEffects.push(fn); },
          useRef: value => ({ current: value }),
          useMemo: fn => fn(),
          useCallback: fn => fn,
          useId: () => 'id-1',
          useSyncExternalStore: (sub, get) => { sub(() => {}); return get(); },
        };
        const primitives = new Proxy({}, { get: (_o, k) => (k === 'useModalLayer' ? () => {} : k) });
        window.__ModuleLoader__ = {
          load: def => { plugin = def.factory(name => (name === 'react' ? react : primitives)); },
        };

        class BrowserLayoutController {
          constructor() {
            this.activePanelId = null;
            this.underlyingCalls = [];
            this.navigation = new AbortController();
          }
          beginNavigation() {
            this.navigation.abort();
            this.navigation = new AbortController();
            return this.navigation.signal;
          }
          selectPanel(panelId) {
            this.navigation.abort();
            this.underlyingCalls.push(panelId);
            const prev = this.activePanelId;
            this.activePanelId = panelId;
            if (prev === panelId) return;
            if (panelId === null) {
              mainPanel.innerHTML = '';
              mainPanel.appendChild(makeConversationNode());
            } else {
              if (mainPanel.querySelector('[data-conversation-content]')) {
                window.__unmountCount += 1;
              }
              mainPanel.innerHTML = '';
              // Emulate KodeResumePage mounting and resetting selectPanel(null) in useEffect
              if (panelId === 'kode-resume') {
                const mainEntry = registry.find(r => r.options.name === 'main' && r.options.key === 'kode-resume');
                if (mainEntry) {
                  const node = mainEntry.component();
                  if (node && typeof node.type === 'function') node.type(node.props);
                  Promise.resolve().then(() => {
                    const queued = pendingEffects.splice(0);
                    for (const fn of queued) fn();
                  });
                }
              }
            }
          }
          toggleSidebar() {}
        }

        const layout = new BrowserLayoutController();
        window.__rawSelectPanel = BrowserLayoutController.prototype.selectPanel.bind(layout);
        window.__layout = layout;
        window.__applyPlugin = () => {
          const ctx = {
            provide(name, value) { this[name] = value; },
            get(name) { return this[name]; },
            sessions: { list: { subscribe: () => () => {}, getSnapshot: () => ({ byId: {} }) } },
            remote: { $host: { isLoopback: true } },
            workspaces: {},
            layout: window.__layout,
            slots: {
              entries: name => registry.filter(row => row.options.name === name),
              subscribe: () => () => {},
              inject(_name, cb) {
                const res = cb();
                if (res?.next) for (const _ of res) {}
              },
              register(options, component) {
                const rec = { options, component };
                registry.push(rec);
                return () => {};
              },
            },
            effect(cb) { cb(); },
            inject(_deps, cb) { cb(this); },
          };
          plugin.apply(ctx);
          // Wire SidebarRoot.tsx:83 & PanelMoreMenu (both call ctx.layout.selectPanel('kode-resume'))
          document.getElementById('sidebar-import-btn').addEventListener('click', () => {
            ctx.layout.selectPanel('kode-resume');
          });
          document.getElementById('more-import-btn').addEventListener('click', () => {
            ctx.layout.selectPanel('kode-resume');
          });
        };
      })()`,
      awaitPromise: true,
    })

    // Load the real built agent-client.js source inside Chrome and apply the plugin
    await ev(builtSource + '\n;window.__applyPlugin(); true')

    // Wait for static scene watcher to complete pre-blurred snapshot capture
    await ev(`new Promise((resolve, reject) => {
      const start = Date.now();
      const poll = () => {
        if (document.body.getAttribute('data-kode-scene-glass') === 'snapshot'
          && document.body.style.getPropertyValue('--kode-glass-blurred-poster').includes('blob:')) {
          requestAnimationFrame(() => requestAnimationFrame(resolve));
          return;
        }
        if (Date.now() - start > 5000) return reject(new Error('timed out waiting for glass snapshot'));
        setTimeout(poll, 20);
      };
      poll();
    })`)

    for (const theme of ['light', 'dark']) {
      await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.getElementById('import-modal-portal').classList.remove('is-open');
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        window.__glassTimeline.length = 0;
        window.__revokedUrls.length = 0;
        window.__unmountCount = 0;
        window.__resumeEvents.length = 0;
      })()`)
      await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')

      const before = await ev(`(() => {
        const sb = getComputedStyle(document.getElementById('sidebar-col'), '::before');
        const cp = getComputedStyle(document.getElementById('composer-card'), '::before');
        return {
          glass: document.body.getAttribute('data-kode-scene-glass'),
          poster: document.body.style.getPropertyValue('--kode-glass-blurred-poster').trim(),
          sidebarImg: sb.backgroundImage,
          sidebarBg: sb.backgroundColor,
          composerImg: cp.backgroundImage,
          composerBg: cp.backgroundColor,
        };
      })()`)

      assert.equal(before.glass, 'snapshot', `${theme}: pre-click body[data-kode-scene-glass] is snapshot`)
      assert.match(before.poster, /url\(["']?blob:/, `${theme}: pre-click --kode-glass-blurred-poster has blob URL`)
      assert.match(before.sidebarImg, /blob:/, `${theme}: pre-click left sidebar ::before renders blob poster`)
      assert.match(before.composerImg, /blob:/, `${theme}: pre-click bottom composer ::before renders blob poster`)

      const beforePng = await shotBuf()
      const beforeSidebarVar = decodePngScanlineVariance(beforePng, 20, 210, 420)
      const beforeComposerVar = decodePngScanlineVariance(beforePng, 360, 880, 740)

      // 1. Click pinned sidebar "导入会话" button while a pending navigation signal is in flight
      await ev(`(() => {
        window.__pendingNavSignal = window.__layout.beginNavigation();
        document.getElementById('sidebar-import-btn').click();
      })()`)
      await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))')

      const afterPinned = await ev(`(() => {
        const sb = getComputedStyle(document.getElementById('sidebar-col'), '::before');
        const cp = getComputedStyle(document.getElementById('composer-card'), '::before');
        return {
          glass: document.body.getAttribute('data-kode-scene-glass'),
          poster: document.body.style.getPropertyValue('--kode-glass-blurred-poster').trim(),
          sidebarImg: sb.backgroundImage,
          sidebarBg: sb.backgroundColor,
          composerImg: cp.backgroundImage,
          composerBg: cp.backgroundColor,
          modalOpen: document.getElementById('import-modal-portal').classList.contains('is-open'),
          pendingNavAborted: Boolean(window.__pendingNavSignal?.aborted),
          unmountCount: window.__unmountCount,
          revokedUrls: [...window.__revokedUrls],
          glassTimeline: [...window.__glassTimeline],
          resumeEvents: [...window.__resumeEvents],
          underlyingCalls: [...window.__layout.underlyingCalls],
        };
      })()`)

      assert.equal(afterPinned.modalOpen, true, `${theme}: ImportSessionModal opened on sidebar click`)
      assert.equal(afterPinned.pendingNavAborted, true, `${theme}: pending navigation signal aborted on sidebar import click`)
      assert.equal(afterPinned.resumeEvents.length, 1, `${theme}: kode-resume-session dispatched once`)
      assert.deepEqual(afterPinned.resumeEvents[0], { global: true, hostId: 'local' })
      assert.equal(afterPinned.unmountCount, 0, `${theme}: conversation subtree NEVER unmounted`)
      assert.deepEqual(afterPinned.underlyingCalls, [], `${theme}: underlying selectPanel NEVER called`)
      assert.equal(afterPinned.glass, 'snapshot', `${theme}: body[data-kode-scene-glass] stayed snapshot`)
      assert.equal(afterPinned.poster, before.poster, `${theme}: --kode-glass-blurred-poster stayed identical (never cleared or re-captured)`)
      assert.deepEqual(afterPinned.revokedUrls, [], `${theme}: active poster blob URL was NEVER revoked`)
      assert.ok(
        afterPinned.glassTimeline.every(entry => entry.glass === 'snapshot' && entry.poster === before.poster),
        `${theme}: glass state never transiently dipped out of snapshot (timeline=${JSON.stringify(afterPinned.glassTimeline)})`,
      )
      assert.match(afterPinned.sidebarImg, /blob:/, `${theme}: left sidebar ::before continuously retains blob poster`)
      assert.match(afterPinned.composerImg, /blob:/, `${theme}: bottom composer ::before continuously retains blob poster`)

      // Real pixel check: sidebar & bottom composer did NOT flash to unblurred 0.48-0.62 bare translucency over 6px stripes
      const afterPng = await shotBuf()
      const afterSidebarVar = decodePngScanlineVariance(afterPng, 20, 210, 420)
      const afterComposerVar = decodePngScanlineVariance(afterPng, 360, 880, 740)
      assert.ok(
        Math.abs(afterSidebarVar - beforeSidebarVar) < 5 && afterSidebarVar < 25,
        `${theme}: left sidebar pixels stay frosted with zero flash to raw stripes (before=${beforeSidebarVar}, after=${afterSidebarVar})`,
      )
      assert.ok(
        Math.abs(afterComposerVar - beforeComposerVar) < 5 && afterComposerVar < 25,
        `${theme}: bottom composer pixels stay frosted with zero flash to raw stripes (before=${beforeComposerVar}, after=${afterComposerVar})`,
      )

      // 2. Also verify unpinned "More" menu click path
      await ev(`(() => {
        document.getElementById('import-modal-portal').classList.remove('is-open');
        document.getElementById('more-import-btn').click();
      })()`)
      await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 40))))')
      const afterMore = await ev(`({
        glass: document.body.getAttribute('data-kode-scene-glass'),
        poster: document.body.style.getPropertyValue('--kode-glass-blurred-poster').trim(),
        unmountCount: window.__unmountCount,
        revokedUrls: [...window.__revokedUrls],
        resumeEvents: window.__resumeEvents.length,
        modalOpen: document.getElementById('import-modal-portal').classList.contains('is-open'),
      })`)
      assert.equal(afterMore.modalOpen, true, `${theme}: More-menu import click opens modal`)
      assert.equal(afterMore.resumeEvents, 2, `${theme}: More-menu import click dispatches kode-resume-session`)
      assert.equal(afterMore.unmountCount, 0, `${theme}: More-menu import click never unmounts conversation`)
      assert.equal(afterMore.glass, 'snapshot', `${theme}: More-menu import click preserves snapshot`)
      assert.equal(afterMore.poster, before.poster, `${theme}: More-menu import click preserves poster URL`)
      assert.deepEqual(afterMore.revokedUrls, [], `${theme}: More-menu import click never revokes poster URL`)
    }

    // Control check: prove the test harness catches the old unintercepted selectPanel('kode-resume') unmount flash!
    const control = await ev(`(async () => {
      window.__revokedUrls.length = 0;
      window.__glassTimeline.length = 0;
      window.__unmountCount = 0;
      window.__rawSelectPanel('kode-resume');
      await new Promise(r => setTimeout(r, 30));
      const flashEntry = window.__glassTimeline.find(e => e.glass !== 'snapshot' || !e.poster);
      return {
        unmountCount: window.__unmountCount,
        revokedCount: window.__revokedUrls.length,
        flashEntry: flashEntry ?? null,
      };
    })()`)
    assert.equal(control.unmountCount, 1, 'control: raw unintercepted selectPanel unmounts conversation')
    assert.ok(control.revokedCount >= 1, 'control: raw unintercepted selectPanel revokes poster blob URL')
    assert.ok(control.flashEntry, 'control: raw unintercepted selectPanel drops body[data-kode-scene-glass] out of snapshot')
    assert.equal(control.flashEntry.sidebarImg, 'none', 'control: unintercepted unmount flash strips blob poster from sidebar')
    const rawAlpha = parseCssColor(control.flashEntry.sidebarBg).a
    assert.ok(rawAlpha >= 0.45 && rawAlpha <= 0.65, `control: unintercepted flash falls back to 0.48-0.62 bare translucency (got ${control.flashEntry.sidebarBg})`)
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
