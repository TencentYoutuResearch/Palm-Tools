/**
 * Regression suite for Notch / Token Island Scheme 2 Unified Poster Glass
 * (static pre-blurred poster slice + stepped tint + 2% noise + 1px inner specular highlight,
 * 0 live GPU blur, 100% static/dynamic parity, 0% underlying text bleed)
 * + PR #473 Cobalt Brand Blue + Neutral Cool Slate de-green palette.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { nativeIslandStyle, renderUsageIsland, usageView } from '../packages/chat/usage-island.js'

const [css, js, builtClient] = await Promise.all([
  readFile(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/usage-island.js', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8'),
])

function decodePngRgba(buffer) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  assert.ok(buffer.subarray(0, 8).equals(sig), 'valid PNG signature')
  let width = 0, height = 0, bitDepth = 0, colorType = 0
  const idats = []
  let offset = 8
  while (offset + 8 <= buffer.length) {
    const len = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + len)
    offset += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idats.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  assert.equal(bitDepth, 8, 'expected 8-bit PNG')
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  assert.ok(bpp === 3 || bpp === 4, `expected RGB/RGBA PNG, got colorType=${colorType}`)
  const raw = inflateSync(Buffer.concat(idats))
  const stride = width * bpp
  const out = Buffer.alloc(width * height * 4)
  const prev = Buffer.alloc(stride)
  const curr = Buffer.alloc(stride)
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
  }
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1)
    const filter = raw[rowStart]
    for (let i = 0; i < stride; i++) {
      const x = raw[rowStart + 1 + i]
      const a = i >= bpp ? curr[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      curr[i] = (
        filter === 0 ? x
          : filter === 1 ? x + a
            : filter === 2 ? x + b
              : filter === 3 ? x + ((a + b) >> 1)
                : x + paeth(a, b, c)
      ) & 0xff
    }
    curr.copy(prev)
    for (let x = 0; x < width; x++) {
      const src = x * bpp, dst = (y * width + x) * 4
      out[dst] = curr[src]
      out[dst + 1] = curr[src + 1]
      out[dst + 2] = curr[src + 2]
      out[dst + 3] = bpp === 4 ? curr[src + 3] : 255
    }
  }
  return { width, height, data: out }
}

const LEGACY_MINT_PATTERNS = [
  ['--island-green token', /--island-green\b/],
  ['legacy dark mint #88e5b2', /#88e5b2\b/i],
  ['legacy mint ring/meter #5fe3b1', /#5fe3b1(?:[0-9a-f]{2})?\b/i],
  ['legacy mint accent #7ce4ab', /#7ce4ab\b/i],
  ['legacy light mint #149658', /#149658\b/i],
  ['legacy light accent #11824d', /#11824d\b/i],
  ['legacy solid green button #255940 / #15804d / #ecfdf5 / #285248', /#(?:255940|15804d|ecfdf5|285248)\b/i],
  ['legacy heatmap green scale #1b5a42..#62b885', /#(?:1b5a42|288760|46bc86|254a3b|3e7c5c|62b885)\b/i],
  ['legacy mint rgba(124,228,171 / rgba(20,150,88', /rgba\(\s*(?:124,\s*228,\s*171|20,\s*150,\s*88)\b/i],
]

test('all 7 legacy mint-green palette sources are eliminated from usage-island.{css,js} and rebuilt packages/chat/client.js', () => {
  for (const [label, source] of [
    ['usage-island.css', css],
    ['usage-island.js', js],
    ['packages/chat/client.js', builtClient],
  ]) {
    for (const [name, pattern] of LEGACY_MINT_PATTERNS) {
      assert.doesNotMatch(source, pattern, `${label} must not contain ${name}`)
    }
  }

  // Green is strictly scoped to --nb-ok (semantic healthy dot) and [data-state=done] aura.
  assert.match(css, /--nb-ok:#4ed17e;/)
  assert.match(css, /--nb-ok:#16a34a;/)
  assert.match(css, /\.kode-cli-dot\{[^}]*background:var\(--nb-ok\)/)

  // Chart series palette starts with Cobalt Blue -> Iris Violet -> Sky Blue (no mint green).
  const sampleView = usageView(
    {
      rows: [
        { backend: 'claude', total_tokens: 500 },
        { backend: 'codex', total_tokens: 300 },
        { backend: 'antigravity', total_tokens: 100 },
      ],
      timeline: [],
    },
    'today',
    'backend',
    null,
  )
  assert.deepEqual(
    sampleView.groups.map(group => group.color),
    ['#60a5fa', '#a78bfa', '#38bdf8'],
    'usagePalette uses Cobalt/Iris/Sky series ordering',
  )

  // nativeIslandStyle supports both dark and light themes without hardcoding #000 on non-camera pills.
  assert.match(nativeIslandStyle, /html\[data-theme=light\],html\[data-theme=light\] body\{color-scheme:light;color:#0f172a\}/)
  assert.doesNotMatch(nativeIslandStyle, /background:#000\b/, 'nativeIslandStyle delegates notch fill to --nb-surface-notch')
  assert.match(js, /syncNativeTheme/, 'native popup observes and syncs host theme and motion attributes')
  // Scheme 2 poster offset sync never attaches scroll or video frame listeners.
  assert.match(js, /--kode-notch-gp-x/, 'usage-island.js syncs viewport-aligned poster offset vars')
  assert.doesNotMatch(js, /addEventListener\?\.\(['"]scroll['"]|requestVideoFrameCallback/, 'poster offset sync never binds scroll or video frames')
})

test('usage-island poster offset sync computes exact --kode-notch-gp-x/y on mount and window.resize with zero scroll listeners', () => {
  const state = []
  let idx = 0
  const effects = []
  const cleanups = []
  const winListeners = new Map()
  const observed = []
  let roCb = null
  let sceneLeft = 240
  let railLeft = 400
  const makeNode = (cls, getRect) => {
    const props = new Map()
    return {
      classList: { contains: c => cls.includes(c) },
      get offsetWidth() { return getRect().width },
      get offsetTop() { return getRect().top },
      get offsetLeft() { return getRect().left - railLeft },
      getBoundingClientRect: getRect,
      style: {
        setProperty: (k, v) => props.set(k, v),
        getPropertyValue: k => props.get(k) ?? '',
      },
      _props: props,
    }
  }
  const notchEl = makeNode('kode-token-notch', () => ({ left: railLeft + 220, top: 4, width: 200, height: 30 }))
  const stripEl = makeNode('kode-n1-top-strip', () => ({ left: railLeft, top: 0, width: 640, height: 34 }))
  const panelEl = makeNode('kode-token-panel', () => ({ left: railLeft, top: 0, width: 640, height: 500 }))
  const sceneEl = { getBoundingClientRect: () => ({ left: sceneLeft, top: 0, width: 1040, height: 800 }) }
  const fakeWin = {
    ResizeObserver: class {
      constructor(cb) { roCb = cb }
      observe(node) { observed.push(node) }
      disconnect() {}
    },
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener: (type, fn) => winListeners.get(type)?.delete(fn),
  }
  const fakeDoc = {
    hidden: false,
    defaultView: fakeWin,
    documentElement: { dataset: { kodeMenuCamera: 'false' }, getAttribute: () => 'false' },
    addEventListener() {},
    removeEventListener() {},
    querySelector: sel => (sel.includes('data-kode-scene') ? sceneEl : null),
  }
  const railEl = {
    ownerDocument: fakeDoc,
    getBoundingClientRect: () => ({ left: railLeft, top: 0, width: 640, height: 0 }),
    querySelector: sel => (sel === '.kode-n1-top-strip' ? stripEl : sel === '.kode-token-panel' ? panelEl : null),
    querySelectorAll: () => [],
  }
  const origDoc = globalThis.document
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origFetch = globalThis.fetch
  const origRaf = globalThis.requestAnimationFrame
  globalThis.document = fakeDoc
  globalThis.setInterval = () => 1
  globalThis.clearInterval = () => {}
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) })
  globalThis.requestAnimationFrame = undefined
  try {
    const react = {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
      useId: () => 'gp-sync-test',
      useRef: initial => {
        const slot = idx++
        if (slot >= state.length) state.push({ current: initial })
        return state[slot]
      },
      useState: initial => {
        const slot = idx++
        if (slot >= state.length) state.push(typeof initial === 'function' ? initial() : initial)
        return [state[slot], next => { state[slot] = typeof next === 'function' ? next(state[slot]) : next }]
      },
      useEffect: fn => effects.push(fn),
      useLayoutEffect: fn => effects.push(fn),
      useSyncExternalStore: (_sub, snap) => snap(),
    }
    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return undefined
      if (pred(node)) return node
      for (const ch of node.children ?? []) {
        const hit = find(ch, pred)
        if (hit) return hit
      }
      return undefined
    }
    const tree = renderUsageIsland(react, {}, {}, {
      appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }) },
      desktop: { open: true, present: true, setOpen() {}, panelRef() {}, onPanelAnimationEnd() {} },
    })
    find(tree, n => n.props?.className === 'kode-token-rail').props.ref.current = railEl
    find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = notchEl
    while (effects.length) {
      const cleanup = effects.shift()?.()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
    }

    assert.equal(notchEl._props.get('--kode-notch-gp-x'), '-380px', 'notch x = sceneLeft(240) - notchLeft(620)')
    assert.equal(notchEl._props.get('--kode-notch-gp-y'), '-4px', 'notch y = sceneTop(0) - notchTop(4)')
    assert.equal(panelEl._props.get('--kode-notch-gp-x'), '-160px', 'panel x = sceneLeft(240) - panelLeft(400)')
    assert.equal(panelEl._props.get('--kode-notch-gp-y'), '0px', 'panel y = 0px')
    assert.equal(stripEl._props.get('--kode-notch-gp-x'), '-160px', 'strip x = sceneLeft(240) - stripLeft(400)')
    assert.equal(winListeners.has('scroll'), false, 'never registers a scroll listener')
    assert.equal(winListeners.get('resize')?.size, 1, 'registers passive resize listener')
    assert.ok(observed.includes(sceneEl) && observed.includes(panelEl), 'ResizeObserver watches scene and panel')

    // Simulate sidebar collapse + resize
    sceneLeft = 64
    railLeft = 320
    roCb?.()
    assert.equal(panelEl._props.get('--kode-notch-gp-x'), '-256px', 'ResizeObserver updates panel offset after sidebar shift')
    assert.equal(notchEl._props.get('--kode-notch-gp-x'), '-476px', 'ResizeObserver updates notch offset after sidebar shift')

    for (const c of cleanups) c()
    assert.equal(winListeners.get('resize')?.size ?? 0, 0, 'unmount removes resize listener')
  } finally {
    globalThis.document = origDoc
    globalThis.setInterval = origSetInterval
    globalThis.clearInterval = origClearInterval
    globalThis.fetch = origFetch
    globalThis.requestAnimationFrame = origRaf
  }
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: Scheme 2 unified poster glass, 0 live blur, 100% static/dynamic parity, 0% text bleed (maxAdjGrad===0), Cobalt de-green palette, dark/light WCAG AA >= 4.5:1, and a11y solid fallbacks', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-notch-degreen-' })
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
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJson = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'Runtime.evaluate exception')
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 800, height: 900, deviceScaleFactor: 2, mobile: false })

    // Solid opaque low-frequency test posters (dark & light) as data URLs so poster slice rendering is deterministic.
    const posterDarkUrl = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#17233b"/><stop offset="50%" stop-color="#22355c"/><stop offset="100%" stop-color="#141e33"/></linearGradient></defs><rect width="800" height="900" fill="url(#g)"/></svg>')}`
    const posterLightUrl = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="900"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#dce8f8"/><stop offset="50%" stop-color="#e8eef8"/><stop offset="100%" stop-color="#d4e2f4"/></linearGradient></defs><rect width="800" height="900" fill="url(#g)"/></svg>')}`

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
body { margin: 0; padding: 16px; background: #101624; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
#bg-prose { position: fixed; inset: 0; padding: 20px; z-index: 1; font: 700 22px/1.35 monospace; letter-spacing: 1px; pointer-events: none; overflow: hidden; }
${css}
.kode-token-panel, .kode-n1-ring-popover { animation: none !important; }
</style>
</head>
<body>
  <div id="bg-prose" style="display:none"></div>
  <div id="rail" class="kode-token-rail" data-dsh="true" style="position:relative;left:0;transform:none;height:auto;pointer-events:auto;z-index:220">
    <button id="notch" type="button" class="kode-token-notch" data-state="running" aria-expanded="false">
      <span class="kode-notch-aura-wash" aria-hidden="true"></span>
      <span class="kode-notch-aura-rim" aria-hidden="true"></span>
      <span class="kode-token-notch-grid">
        <span class="kode-island-host">
          <span class="kode-c2-halo" data-backend="claude" data-selected="true">
            <span class="kode-cli-avatar"><span class="kode-cli-avatar-art"></span><i id="ok-dot" class="kode-cli-dot" data-level="normal"></i></span>
          </span>
        </span>
        <span id="cam-gap" class="kode-island-camera-gap" aria-hidden="true"></span>
        <span class="kode-island-usage">
          <span class="kode-island-token-stack"><strong id="capsule-num">1.4M</strong><span id="capsule-period" class="kode-island-period-label">今日</span></span>
        </span>
      </span>
    </button>

    <div id="top-strip" class="kode-n1-top-strip" data-open="true" data-state="running" style="position:relative;margin-top:8px">
      <span class="kode-notch-aura-wash" aria-hidden="true"></span>
      <span class="kode-notch-aura-rim" aria-hidden="true"></span>
      <span class="kode-n1-top-left">
        <div class="kode-n1-tabs">
          <button id="active-tab" type="button" class="kode-n1-tab" aria-selected="true"><span class="kode-n1-tab-label">Claude</span></button>
          <button id="all-tab" type="button" class="kode-n1-tab kode-n1-tab-all" aria-selected="false">全部并排</button>
        </div>
      </span>
    </div>

    <section id="panel" class="kode-token-panel" data-open="true" data-hoisted="true" style="position:relative;left:0;translate:none;margin-top:8px">
      <section id="quota-card" class="kode-quota kode-quota-n1">
        <div class="kode-n1-detail-bar">
          <span id="account-meta" class="kode-n1-account-meta">Claude Max · 2 分钟前同步</span>
          <span class="kode-n1-detail-actions">
            <button id="filter-active" type="button" class="kode-n1-filter-btn" aria-pressed="true">已筛 Claude</button>
          </span>
        </div>
        <div class="kode-n1-meters">
          <div id="meter-primary" class="kode-pace-meter" data-level="normal">
            <div class="kode-pace-head"><span class="kode-pace-label">5 小时配额</span><span class="kode-pace-meta"><strong id="meter-primary-val" class="kode-pace-value">剩 78%</strong><span class="kode-pace-reset">2h14m</span></span></div>
            <span class="kode-pace-track"><i id="meter-primary-fill" class="kode-pace-fill" style="width:78%"></i></span>
          </div>
          <div id="meter-secondary" class="kode-pace-meter" data-level="normal">
            <div class="kode-pace-head"><span class="kode-pace-label">7 天配额</span><span class="kode-pace-meta"><strong id="meter-secondary-val" class="kode-pace-value">剩 64%</strong><span class="kode-pace-reset">周日</span></span></div>
            <span class="kode-pace-track"><i id="meter-secondary-fill" class="kode-pace-fill" style="width:64%"></i></span>
          </div>
          <div id="meter-warn" class="kode-pace-meter" data-level="warning">
            <div class="kode-pace-head"><span class="kode-pace-label">警告窗口</span><span class="kode-pace-meta"><strong id="meter-warn-val" class="kode-pace-value">剩 28%</strong></span></div>
            <span class="kode-pace-track"><i class="kode-pace-fill" style="width:28%"></i></span>
          </div>
          <div id="meter-crit" class="kode-pace-meter" data-level="critical">
            <div class="kode-pace-head"><span class="kode-pace-label">临界窗口</span><span class="kode-pace-meta"><strong id="meter-crit-val" class="kode-pace-value">剩 8%</strong></span></div>
            <span class="kode-pace-track"><i class="kode-pace-fill" style="width:8%"></i></span>
          </div>
        </div>
        <div id="cli-popover" class="kode-n1-cli-popover" style="margin-top:8px">
          <div class="kode-n1-cli-radio" aria-checked="true"><span class="kode-n1-cli-radio-dot"></span><span><strong id="pop-title">自动显示全部就绪 CLI</strong><small id="pop-sub">随本机安装与登录状态自动增减</small></span></div>
        </div>
      </section>

      <dl id="totals-card" class="kode-token-totals">
        <div><dt>总计 · 128 次请求</dt><dd id="hero-total">1.42M<span id="cost-pill" class="kode-token-cost-pill">$4.82</span></dd></div>
        <div><dt>输入</dt><dd>982K</dd></div>
        <div><dt>输出</dt><dd>214K</dd></div>
        <div><dt>缓存</dt><dd>224K</dd></div>
      </dl>

      <section id="visuals-card" class="kode-token-visuals">
        <div class="kode-heatmap-legend">
          <i id="hm-1" data-level="1"></i>
          <i id="hm-2" data-level="2"></i>
          <i id="hm-3" data-level="3"></i>
          <i id="hm-4" data-level="4"></i>
        </div>
      </section>

      <div class="kode-token-table-scroll">
        <table><tbody><tr><th scope="row">Claude</th><td>982K</td><td id="table-last-td">1.42M</td></tr></tbody></table>
      </div>
    </section>

    <div id="hud" class="kode-island-hud" style="position:relative;margin-top:8px">
      <div id="hud-title" class="kode-island-hud-title">全局：2 个会话运行中</div>
      <div id="hud-line" class="kode-island-hud-line">今日 Token：1.42M</div>
    </div>
  </div>
</body>
</html>`
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const setMode = (theme, { camera = false, motion = false, poster = false } = {}) => evalJson(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      if (${camera}) document.documentElement.setAttribute('data-kode-menu-camera', 'true');
      else document.documentElement.removeAttribute('data-kode-menu-camera');
      if (${motion}) document.documentElement.setAttribute('data-kode-scene-motion', '');
      else document.documentElement.removeAttribute('data-kode-scene-motion');
      if (${poster}) {
        const url = ${JSON.stringify(theme)} === 'light' ? ${JSON.stringify(posterLightUrl)} : ${JSON.stringify(posterDarkUrl)};
        document.body.style.setProperty('--kode-glass-blurred-poster', 'url(' + JSON.stringify(url) + ')');
        document.body.style.setProperty('--kode-gp-vw', '800px');
        document.body.style.setProperty('--kode-gp-vh', '900px');
        for (const id of ['notch', 'top-strip', 'panel', 'hud']) {
          const el = document.getElementById(id);
          const r = el.getBoundingClientRect();
          el.style.setProperty('--kode-notch-gp-x', (-r.left).toFixed(1) + 'px');
          el.style.setProperty('--kode-notch-gp-y', (-r.top).toFixed(1) + 'px');
        }
      } else {
        document.body.style.removeProperty('--kode-glass-blurred-poster');
        document.body.style.removeProperty('--kode-gp-vw');
        document.body.style.removeProperty('--kode-gp-vh');
      }
      return true;
    })()`)

    const inspect = () => evalJson(`(() => {
      document.body.offsetHeight;
      for (const anim of document.getAnimations()) {
        if ('transitionProperty' in anim) anim.finish();
      }
      function parseRgba(str) {
        const srgb = /color\\(srgb\\s+([^\\s/)]+)\\s+([^\\s/)]+)\\s+([^\\s/)]+)(?:\\s*\\/\\s*([^\\s)]+))?\\)/.exec(str || '');
        if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] !== undefined ? Number(srgb[4]) : 1 };
        const m = /rgba?\\(([^)]+)\\)/.exec(str || '');
        if (!m) return { r: 0, g: 0, b: 0, a: 0 };
        const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
        return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 };
      }
      function blend(fg, bg) {
        const a = fg.a;
        return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
      }
      function chan(c) { const s = c / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); }
      function lum(rgb) { return 0.2126 * chan(rgb.r) + 0.7152 * chan(rgb.g) + 0.0722 * chan(rgb.b); }
      function cr(fg, bg) { const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg)); return (l1 + 0.05) / (l2 + 0.05); }
      function parseTintFromBgImage(bgImage) {
        const m = /linear-gradient\\((rgba?\\([^)]+\\))/.exec(bgImage || '');
        return m ? parseRgba(m[1]) : null;
      }
      function compositeSurface(el, backdrop) {
        const chain = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
          const cs = getComputedStyle(cur);
          const posterTint = cs.backgroundImage && cs.backgroundImage !== 'none' ? parseTintFromBgImage(cs.backgroundImage) : null;
          if (posterTint) {
            chain.unshift(posterTint);
          } else {
            const bg = parseRgba(cs.backgroundColor);
            if (bg.a > 0) chain.unshift(bg);
          }
          cur = cur.parentElement;
        }
        let acc = backdrop;
        for (const layer of chain) acc = blend(layer, acc);
        return acc;
      }
      function read(id, backdrop) {
        const el = document.getElementById(id);
        const cs = getComputedStyle(el);
        const bg = parseRgba(cs.backgroundColor);
        const fg = parseRgba(cs.color);
        const effBg = compositeSurface(el, backdrop);
        const topB = parseFloat(cs.borderTopWidth) || 0;
        const botB = parseFloat(cs.borderBottomWidth) || 0;
        const bCol = parseRgba(botB > 0 ? cs.borderBottomColor : cs.borderTopColor);
        const tint = parseTintFromBgImage(cs.backgroundImage);
        return {
          bg: cs.backgroundColor,
          bgAlpha: bg.a,
          bgImage: cs.backgroundImage,
          bgPos: cs.backgroundPosition,
          bgSize: cs.backgroundSize,
          posterTintAlpha: tint ? tint.a : null,
          color: cs.color,
          radius: cs.borderRadius,
          backdropFilter: cs.backdropFilter,
          webkitBackdropFilter: cs.webkitBackdropFilter || 'none',
          borderWidth: Math.max(topB, botB),
          borderStyle: botB > 0 ? cs.borderBottomStyle : cs.borderTopStyle,
          borderAlpha: bCol.a,
          contrast: cr(fg, effBg),
          width: el.getBoundingClientRect().width,
          height: el.getBoundingClientRect().height,
        };
      }
      const theme = document.documentElement.getAttribute('data-theme');
      const backdrop = theme === 'light' ? { r: 224, g: 234, b: 248, a: 1 } : { r: 24, g: 34, b: 56, a: 1 };
      return {
        notch: read('notch', backdrop),
        camGap: read('cam-gap', backdrop),
        topStrip: read('top-strip', backdrop),
        panel: read('panel', backdrop),
        hud: read('hud', backdrop),
        hudTitle: read('hud-title', backdrop),
        hudLine: read('hud-line', backdrop),
        quotaCard: read('quota-card', backdrop),
        totalsCard: read('totals-card', backdrop),
        visualsCard: read('visuals-card', backdrop),
        popTitle: read('pop-title', backdrop),
        popSub: read('pop-sub', backdrop),
        capsuleNum: read('capsule-num', backdrop),
        capsulePeriod: read('capsule-period', backdrop),
        heroTotal: read('hero-total', backdrop),
        costPill: read('cost-pill', backdrop),
        activeTab: read('active-tab', backdrop),
        accountMeta: read('account-meta', backdrop),
        filterActive: read('filter-active', backdrop),
        meterPrimaryVal: read('meter-primary-val', backdrop),
        meterSecondaryVal: read('meter-secondary-val', backdrop),
        meterWarnVal: read('meter-warn-val', backdrop),
        meterCritVal: read('meter-crit-val', backdrop),
        tableLastTd: read('table-last-td', backdrop),
        okDot: read('ok-dot', backdrop),
        hm1: read('hm-1', backdrop),
        hm4: read('hm-4', backdrop),
      };
    })()`)

    // 1. Standard & Motion modes (Dark & Light) × With Poster & Without Poster:
    //    Scheme 2 unified poster slice, 0 live GPU blur, 100% static/dynamic parity, safe no-poster fallback, WCAG AA >= 4.5:1
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    const wcagKeys = [
      'capsuleNum', 'capsulePeriod', 'hudTitle', 'hudLine', 'heroTotal', 'costPill',
      'activeTab', 'accountMeta', 'filterActive', 'meterPrimaryVal', 'meterSecondaryVal',
      'meterWarnVal', 'meterCritVal', 'tableLastTd', 'popTitle', 'popSub',
    ]
    for (const theme of ['dark', 'light']) {
      const expectedInk = theme === 'dark' ? 'rgb(243, 246, 252)' : 'rgb(15, 23, 42)'
      const expectedAccent = theme === 'dark' ? 'rgb(165, 204, 255)' : 'rgb(29, 78, 216)'
      const expectedOk = theme === 'dark' ? 'rgb(78, 209, 126)' : 'rgb(22, 163, 74)'

      // 1a. WITH poster (static vs motion must be 100% identical!)
      await setMode(theme, { camera: false, motion: false, poster: true })
      const withPosterStatic = await inspect()
      await setMode(theme, { camera: false, motion: true, poster: true })
      const withPosterMotion = await inspect()

      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(withPosterStatic[key].backdropFilter, 'none', `${theme} poster static ${key}: 0 live GPU blur`)
        assert.equal(withPosterMotion[key].backdropFilter, 'none', `${theme} poster motion ${key}: 0 live GPU blur`)
        assert.equal(withPosterStatic[key].bgImage, withPosterMotion[key].bgImage, `${theme} ${key}: static and motion poster slices are 100% identical`)
        assert.equal(withPosterStatic[key].bg, withPosterMotion[key].bg, `${theme} ${key}: static and motion base tint are 100% identical`)
        assert.match(withPosterStatic[key].bgImage, /linear-gradient\(/, `${theme} ${key}: overlays stepped tint gradient`)
        assert.match(withPosterStatic[key].bgImage, /data:image\/svg\+xml/, `${theme} ${key}: includes static poster slice`)
      }
      const expNotchTint = theme === 'dark' ? 0.56 : 0.62
      const expPanelTint = theme === 'dark' ? 0.86 : 0.88
      const expHudTint = theme === 'dark' ? 0.78 : 0.82
      assert.ok(Math.abs(withPosterStatic.notch.posterTintAlpha - expNotchTint) <= 0.01, `${theme}: notch poster tint is ${expNotchTint} (got ${withPosterStatic.notch.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.topStrip.posterTintAlpha - expNotchTint) <= 0.01, `${theme}: topStrip poster tint is ${expNotchTint} (got ${withPosterStatic.topStrip.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.panel.posterTintAlpha - expPanelTint) <= 0.01, `${theme}: panel poster tint is ${expPanelTint} (got ${withPosterStatic.panel.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.hud.posterTintAlpha - expHudTint) <= 0.01, `${theme}: HUD poster tint is ${expHudTint} (got ${withPosterStatic.hud.posterTintAlpha})`)
      assert.match(withPosterStatic.panel.bgImage, /feTurbulence/, `${theme}: expanded panel includes 2% noise layer`)
      assert.match(withPosterStatic.panel.bgSize, /160px 160px, 100% 100%, 800px 900px/, `${theme}: panel background-size aligns noise, tint, and poster viewport`)

      // Geometry + L2 zero blur + Cobalt de-green palette
      assert.equal(withPosterStatic.notch.radius, '999px', `${theme}: non-camera notch uses 999px floating pill`)
      assert.equal(withPosterStatic.panel.radius, '16px', `${theme}: expanded panel uses 16px card radius`)
      assert.equal(withPosterStatic.hud.radius, '14px', `${theme}: Hover HUD uses 14px radius`)
      for (const l2Key of ['quotaCard', 'totalsCard', 'visualsCard']) {
        assert.equal(withPosterStatic[l2Key].backdropFilter, 'none', `${theme} ${l2Key}: L2 nested card has 0 own backdrop-filter`)
        assert.equal(withPosterStatic[l2Key].radius, '12px', `${theme} ${l2Key}: L2 nested card uses 12px radius`)
      }
      assert.equal(withPosterStatic.capsuleNum.color, expectedInk, `${theme}: capsule number uses neutral primary ink`)
      assert.equal(withPosterStatic.heroTotal.color, expectedInk, `${theme}: 22px hero total uses neutral primary ink`)
      assert.equal(withPosterStatic.tableLastTd.color, expectedInk, `${theme}: table total column uses neutral primary ink`)
      assert.equal(withPosterStatic.activeTab.color, expectedAccent, `${theme}: active tab uses Cobalt accent`)
      assert.equal(withPosterStatic.filterActive.color, expectedAccent, `${theme}: active filter button uses Cobalt accent`)
      assert.equal(withPosterStatic.okDot.bg, expectedOk, `${theme}: ok semantic dot retains healthy green`)
      assert.equal(Math.round(withPosterStatic.okDot.width), 6, `${theme}: ok dot remains compact 6px`)
      assert.equal(withPosterStatic.hm1.bg, theme === 'dark' ? 'rgb(26, 45, 77)' : 'rgb(219, 234, 254)', `${theme}: heatmap level 1 uses Cobalt scale`)
      assert.equal(withPosterStatic.hm4.bg, theme === 'dark' ? 'rgb(122, 182, 255)' : 'rgb(29, 78, 216)', `${theme}: heatmap level 4 uses Cobalt scale`)
      assert.equal(withPosterStatic.meterPrimaryVal.color, theme === 'dark' ? 'rgb(91, 155, 255)' : 'rgb(37, 99, 235)', `${theme}: primary 5h meter uses Cobalt`)
      assert.equal(withPosterStatic.meterSecondaryVal.color, theme === 'dark' ? 'rgb(167, 139, 250)' : 'rgb(109, 77, 230)', `${theme}: secondary 7d meter uses Iris`)

      // 1b. WITHOUT poster (safe near-solid fallback: panel/HUD .96, never old .62 or .76; static === motion)
      await setMode(theme, { camera: false, motion: false, poster: false })
      const noPosterStatic = await inspect()
      await setMode(theme, { camera: false, motion: true, poster: false })
      const noPosterMotion = await inspect()
      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(noPosterStatic[key].backdropFilter, 'none', `${theme} no-poster ${key}: 0 live blur`)
        assert.equal(noPosterStatic[key].bgImage, 'none', `${theme} no-poster ${key}: IACVT cleanly disables poster+noise layers`)
        assert.equal(noPosterStatic[key].bg, noPosterMotion[key].bg, `${theme} no-poster ${key}: static and motion identical`)
      }
      assert.ok(Math.abs(noPosterStatic.panel.bgAlpha - 0.96) <= 0.01, `${theme}: no-poster panel falls back to 0.96 near-solid (got ${noPosterStatic.panel.bgAlpha})`)
      assert.ok(Math.abs(noPosterStatic.hud.bgAlpha - 0.96) <= 0.01, `${theme}: no-poster HUD falls back to 0.96 near-solid (got ${noPosterStatic.hud.bgAlpha})`)
      assert.ok(noPosterStatic.notch.bgAlpha >= 0.87 && noPosterStatic.notch.bgAlpha <= 0.92, `${theme}: no-poster notch stays clean high-clarity fill (${noPosterStatic.notch.bgAlpha})`)

      // WCAG AA >= 4.5:1 across all text tokens in BOTH with-poster and without-poster states
      for (const [modeLabel, snap] of [['poster', withPosterStatic], ['no-poster', noPosterStatic]]) {
        for (const key of wcagKeys) {
          assert.ok(
            snap[key].contrast >= 4.5,
            `${theme} ${modeLabel} ${key}: WCAG AA contrast must be >= 4.5:1, got ${snap[key].contrast.toFixed(2)}:1 (fg=${snap[key].color})`,
          )
        }
      }

      // Physical camera mode keeps obsidian #050608 camera bridge + 0 0 15px 15px split-wing radius
      await setMode(theme, { camera: true, motion: false, poster: true })
      const cam = await inspect()
      assert.equal(cam.notch.radius, '0px 0px 15px 15px', `${theme} camera: split-wing notch uses 0 0 15px 15px radius`)
      assert.equal(cam.camGap.bg, 'rgb(5, 6, 8)', `${theme} camera: center bridge stays obsidian #050608`)
      assert.equal(cam.notch.backdropFilter, 'none', `${theme} camera: 0 live GPU blur`)

      // Real compositor pixel bleed-through check (maxAdjGrad === 0):
      // Toggle dense high-contrast prose underneath the expanded panel and prove 0 pixel difference inside panel interior.
      await setMode(theme, { camera: false, motion: false, poster: true })
      const panelRect = await evalJson(`(async () => {
        const bg = document.getElementById('bg-prose');
        bg.style.display = 'none';
        bg.style.color = ${JSON.stringify(theme)} === 'dark' ? '#ffffff' : '#000000';
        bg.textContent = Array.from({ length: 40 }, (_, i) => 'HIGH CONTRAST CONVERSATION LINE ' + i + ' █████████ 0123456789 ABCDEF').join(' ');
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const r = document.getElementById('panel').getBoundingClientRect();
        // Inset by 18px so all sampled pixels lie strictly inside the 16px border-radius interior.
        return { x: Math.round(r.left) + 18, y: Math.round(r.top) + 18, width: Math.round(r.width) - 36, height: Math.round(r.height) - 36 };
      })()`)
      const shotWithoutText = await cdp('Page.captureScreenshot', { format: 'png', clip: { ...panelRect, scale: 1 } })
      await evalJson(`(async () => {
        document.getElementById('bg-prose').style.display = 'block';
        document.body.offsetHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return true;
      })()`)
      const shotWithText = await cdp('Page.captureScreenshot', { format: 'png', clip: { ...panelRect, scale: 1 } })
      await evalJson(`(() => { document.getElementById('bg-prose').style.display = 'none'; return true; })()`)
      const imgA = decodePngRgba(Buffer.from(shotWithoutText.data, 'base64'))
      const imgB = decodePngRgba(Buffer.from(shotWithText.data, 'base64'))
      assert.equal(imgA.width, imgB.width)
      assert.equal(imgA.height, imgB.height)
      let maxDiff = 0
      let maxAdjGrad = 0
      const diffMap = new Uint8Array(imgA.width * imgA.height)
      for (let i = 0, p = 0; i < imgA.data.length; i += 4, p++) {
        const d = Math.max(
          Math.abs(imgA.data[i] - imgB.data[i]),
          Math.abs(imgA.data[i + 1] - imgB.data[i + 1]),
          Math.abs(imgA.data[i + 2] - imgB.data[i + 2]),
        )
        diffMap[p] = d
        if (d > maxDiff) maxDiff = d
      }
      for (let y = 0; y < imgA.height; y++) {
        for (let x = 1; x < imgA.width; x++) {
          const g = Math.abs(diffMap[y * imgA.width + x] - diffMap[y * imgA.width + x - 1])
          if (g > maxAdjGrad) maxAdjGrad = g
        }
      }
      assert.equal(maxDiff, 0, `${theme}: 0% underlying text bleed inside expanded panel (maxDiff=${maxDiff})`)
      assert.equal(maxAdjGrad, 0, `${theme}: underlying high-contrast text edge penetration maxAdjGrad === 0 (got ${maxAdjGrad})`)
    }

    // 2. prefers-reduced-transparency: reduce -> solid opaque surfaces + zero blur + poster/noise OFF (Dark & Light)
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'reduce' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    for (const theme of ['dark', 'light']) {
      await setMode(theme, { camera: false, motion: false, poster: true })
      const s = await inspect()
      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(s[key].backdropFilter, 'none', `${theme} reduced-transparency ${key}: blur disabled`)
        assert.equal(s[key].bgImage, 'none', `${theme} reduced-transparency ${key}: poster slice & noise disabled`)
        assert.equal(s[key].bgAlpha, 1, `${theme} reduced-transparency ${key}: solid opaque background (got ${s[key].bg})`)
      }
      for (const key of ['quotaCard', 'totalsCard', 'visualsCard']) {
        assert.equal(s[key].bgAlpha, 1, `${theme} reduced-transparency ${key}: solid opaque L2 card`)
      }
    }

    // 3. prefers-contrast: more -> solid opaque + poster/noise OFF + crisp 1px borders + >= 4.5:1 WCAG AA contrast (Dark & Light)
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'more' },
      ],
    })
    for (const theme of ['dark', 'light']) {
      await setMode(theme, { camera: false, motion: false, poster: true })
      const s = await inspect()
      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(s[key].bgImage, 'none', `${theme} high-contrast ${key}: poster slice & noise disabled`)
      }
      for (const key of ['notch', 'topStrip', 'panel', 'hud', 'quotaCard', 'totalsCard', 'visualsCard']) {
        assert.equal(s[key].backdropFilter, 'none', `${theme} high-contrast ${key}: blur disabled`)
        assert.equal(s[key].bgAlpha, 1, `${theme} high-contrast ${key}: solid opaque surface`)
        assert.equal(s[key].borderWidth, 1, `${theme} high-contrast ${key}: crisp 1px border`)
        assert.equal(s[key].borderStyle, 'solid', `${theme} high-contrast ${key}: solid border style`)
        assert.ok(s[key].borderAlpha >= 0.45, `${theme} high-contrast ${key}: high-contrast border alpha (${s[key].borderAlpha})`)
      }
      for (const key of ['capsuleNum', 'capsulePeriod', 'hudTitle', 'hudLine', 'heroTotal', 'accountMeta', 'tableLastTd']) {
        assert.ok(s[key].contrast >= 4.5, `${theme} high-contrast ${key}: contrast >= 4.5:1 (got ${s[key].contrast.toFixed(2)}:1)`)
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: nativeIslandStyle + html[data-kode-menu-camera=true] enforces backdrop-filter:none across motion, reduced-transparency, high-contrast, and combined states', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-notch-native-cam-' })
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
    ws.addEventListener('message', event => {
      const msg = JSON.parse(String(event.data))
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJson = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'Runtime.evaluate exception')
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 240, deviceScaleFactor: 2, mobile: false })

    const html = `<!doctype html>
<html data-kode-menu-camera="true">
<head>
<meta charset="utf-8" />
<style>${css}\n${nativeIslandStyle}</style>
</head>
<body>
  <div id="rail" class="kode-token-rail" data-dsh="true">
    <button id="notch" type="button" class="kode-token-notch" data-state="running" aria-expanded="false">
      <span class="kode-notch-aura-wash" aria-hidden="true"></span>
      <span class="kode-notch-aura-rim" aria-hidden="true"></span>
      <span class="kode-token-notch-grid">
        <span class="kode-island-host"><span class="kode-c2-halo" data-backend="claude"></span></span>
        <span id="cam-gap" class="kode-island-camera-gap" aria-hidden="true"></span>
        <span class="kode-island-usage"><span class="kode-island-token-stack"><strong>1.4M</strong><span class="kode-island-period-label">今日</span></span></span>
      </span>
    </button>
  </div>
</body>
</html>`
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const probe = async (theme, { camera, motion }) => evalJson(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      if (${camera}) document.documentElement.setAttribute('data-kode-menu-camera', 'true');
      else document.documentElement.removeAttribute('data-kode-menu-camera');
      if (${motion}) document.documentElement.setAttribute('data-kode-scene-motion', '');
      else document.documentElement.removeAttribute('data-kode-scene-motion');
      document.body.style.setProperty('--kode-glass-blurred-poster', 'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 width=%278%27 height=%278%27%3E%3Crect width=%278%27 height=%278%27 fill=%27%23223355%27/%3E%3C/svg%3E")');
      document.body.offsetHeight;
      for (const anim of document.getAnimations()) {
        if ('transitionProperty' in anim) anim.finish();
      }
      const notch = document.getElementById('notch');
      const gap = document.getElementById('cam-gap');
      const cs = getComputedStyle(notch);
      const parseAlpha = str => {
        const m = /rgba?\\(([^)]+)\\)/.exec(str || '');
        if (!m) return 0;
        const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
        return p.length >= 4 ? p[3] : 1;
      };
      return {
        backdropFilter: cs.backdropFilter,
        webkitBackdropFilter: cs.webkitBackdropFilter || 'none',
        bg: cs.backgroundColor,
        bgImage: cs.backgroundImage,
        bgAlpha: parseAlpha(cs.backgroundColor),
        gapBg: getComputedStyle(gap).backgroundColor,
      };
    })()`)

    const matrix = [
      { name: 'standard', reduced: 'no-preference', contrast: 'no-preference', motion: false, expectSolid: false },
      { name: 'motion', reduced: 'no-preference', contrast: 'no-preference', motion: true, expectSolid: false },
      { name: 'reduced-transparency', reduced: 'reduce', contrast: 'no-preference', motion: false, expectSolid: true },
      { name: 'high-contrast', reduced: 'no-preference', contrast: 'more', motion: false, expectSolid: true },
      { name: 'motion+reduced-transparency', reduced: 'reduce', contrast: 'no-preference', motion: true, expectSolid: true },
      { name: 'motion+high-contrast', reduced: 'no-preference', contrast: 'more', motion: true, expectSolid: true },
    ]

    for (const row of matrix) {
      await cdp('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-reduced-transparency', value: row.reduced },
          { name: 'prefers-contrast', value: row.contrast },
        ],
      })
      for (const theme of ['dark', 'light']) {
        for (const camera of [true, false]) {
          const s = await probe(theme, { camera, motion: row.motion })
          const tag = `nativeIslandStyle camera=${camera} ${theme} ${row.name}`
          assert.equal(s.backdropFilter, 'none', `${tag}: backdropFilter must be none across all 24 matrix states (got ${s.backdropFilter})`)
          assert.equal(s.webkitBackdropFilter, 'none', `${tag}: webkitBackdropFilter must be none across all 24 matrix states (got ${s.webkitBackdropFilter})`)
          const expectAlpha = row.expectSolid ? 1 : (theme === 'dark' ? 0.88 : 0.90)
          assert.ok(
            Math.abs(s.bgAlpha - expectAlpha) <= 0.01,
            `${tag}: expected alpha ${expectAlpha}, got ${s.bgAlpha} (${s.bg})`,
          )
          if (row.expectSolid) {
            assert.equal(s.bgImage, 'none', `${tag}: solid a11y mode disables poster slice & noise`)
          }
          if (camera) {
            assert.equal(s.gapBg, 'rgb(5, 6, 8)', `${tag}: physical camera center gap stays obsidian #050608`)
          }
        }
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
