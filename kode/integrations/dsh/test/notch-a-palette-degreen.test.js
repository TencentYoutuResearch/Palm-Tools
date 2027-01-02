/**
 * Regression suite for Notch / Token Island Scheme 2 Option B Airy Glass Ladder
 * (static pre-blurred poster slice + lightweight stepped tint consuming Track 1
 * --kode-glass-boost-{top,card} + 0.018 soft-light noise on expanded panel only +
 * 1px inner specular highlight, 0 live GPU blur, 100% static/dynamic parity,
 * 0% underlying text bleed) + PR #473 Cobalt Brand Blue + Neutral Cool Slate de-green palette.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { nativeIslandStyle, renderUsageIsland, usageView } from '../packages/chat/usage-island.js'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'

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

  // Option B lightweight stepped tint + Track 1 adaptive --kode-glass-boost-* consumption + noise slimming.
  for (const [label, source] of [['usage-island.css', css], ['packages/chat/client.js', builtClient]]) {
    assert.match(source, /--nb-poster-notch:rgba\(14,18,28,calc\(\.56 \+ var\(--kode-glass-boost-top,0\)\)\)/, `${label}: dark notch base tint 0.56 + boost-top`)
    assert.match(source, /--nb-poster-notch:rgba\(255,255,255,calc\(\.58 \+ var\(--kode-glass-boost-top,0\)\)\)/, `${label}: light notch base tint 0.58 + boost-top`)
    assert.match(source, /--nb-poster-strip:rgba\(14,18,28,calc\(\.62 \+ var\(--kode-glass-boost-top,0\)\)\)/, `${label}: dark top-strip base tint 0.62 + boost-top`)
    assert.match(source, /--nb-poster-strip:rgba\(255,255,255,calc\(\.64 \+ var\(--kode-glass-boost-top,0\)\)\)/, `${label}: light top-strip base tint 0.64 + boost-top`)
    assert.match(source, /--nb-poster-hud:rgba\(14,18,30,calc\(\.78 \+ var\(--kode-glass-boost-card,0\)\)\)/, `${label}: dark HUD base tint 0.78 + boost-card`)
    assert.match(source, /--nb-poster-hud:rgba\(255,255,255,calc\(\.80 \+ var\(--kode-glass-boost-card,0\)\)\)/, `${label}: light HUD base tint 0.80 + boost-card`)
    assert.match(source, /--nb-poster-panel:rgba\(12,16,28,calc\(\.82 \+ var\(--kode-glass-boost-card,0\)\)\)/, `${label}: dark panel base tint 0.82 + boost-card`)
    assert.match(source, /--nb-poster-panel:rgba\(255,255,255,calc\(\.84 \+ var\(--kode-glass-boost-card,0\)\)\)/, `${label}: light panel base tint 0.84 + boost-card`)
    assert.match(source, /opacity='0\.018'/, `${label}: panel micro-noise uses 0.018 opacity`)
    assert.match(source, /background-blend-mode:soft-light,normal,normal/, `${label}: panel applies soft-light micro-noise blend`)
  }
  assert.doesNotMatch(css, /\.kode-island-hud\{[^}]*--nb-noise/, 'Hover HUD disables noise layer')
  assert.doesNotMatch(css, /\.kode-token-notch\{[^}]*--nb-noise/, 'Collapsed notch disables noise layer')
  assert.doesNotMatch(css, /\.kode-n1-top-strip\{[^}]*--nb-noise/, 'Top strip disables noise layer')
})

test('usage-island poster offset sync skips body/html snapshot root, reacts to late poster & sidebar resize, and binds zero scroll listeners', () => {
  const state = []
  let idx = 0
  const effects = []
  const cleanups = []
  const winListeners = new Map()
  const observed = new Set()
  let roCb = null
  let moCb = null
  let moObservedTarget = null
  let moObservedOptions = null
  let sceneMounted = false
  let sceneLeft = 240
  let railLeft = 400
  const makeNode = (cls, getRect) => {
    const props = new Map()
    return {
      tagName: 'DIV',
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
  const sceneEl = {
    tagName: 'DIV',
    getBoundingClientRect: () => ({ left: sceneLeft, top: 0, width: 1280 - sceneLeft, height: 800 }),
  }
  const bodyAttrs = new Map()
  const bodyStyleProps = new Map()
  const fakeBody = {
    tagName: 'BODY',
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    getAttribute: k => bodyAttrs.get(k) ?? null,
    setAttribute: (k, v) => bodyAttrs.set(k, String(v)),
    style: {
      setProperty: (k, v) => bodyStyleProps.set(k, v),
      getPropertyValue: k => bodyStyleProps.get(k) ?? '',
    },
  }
  const fakeWin = {
    ResizeObserver: class {
      constructor(cb) { roCb = cb }
      observe(node) { observed.add(node) }
      unobserve(node) { observed.delete(node) }
      disconnect() { observed.clear() }
    },
    MutationObserver: class {
      constructor(cb) { moCb = cb }
      observe(node, opts) { moObservedTarget = node; moObservedOptions = opts }
      disconnect() { moObservedTarget = null }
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
    body: fakeBody,
    documentElement: { tagName: 'HTML', dataset: { kodeMenuCamera: 'false' }, getAttribute: () => 'false' },
    addEventListener() {},
    removeEventListener() {},
    // Simulate real glass-backdrop.js DOM order: body AND sceneEl both carry data-kode-scene-glass="snapshot",
    // with body appearing FIRST in document order.
    querySelectorAll: sel => {
      if (sel === '[data-kode-scene-glass="snapshot"]') {
        const list = []
        if (bodyAttrs.get('data-kode-scene-glass') === 'snapshot') list.push(fakeBody)
        if (sceneMounted) list.push(sceneEl)
        return list
      }
      if (sel === '[data-kode-scene]') return sceneMounted ? [sceneEl] : []
      return []
    },
    querySelector: sel => {
      if (sel === '[data-kode-scene-glass="snapshot"]') {
        return bodyAttrs.get('data-kode-scene-glass') === 'snapshot' ? fakeBody : (sceneMounted ? sceneEl : null)
      }
      return null
    },
  }
  const railEl = {
    tagName: 'DIV',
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
    let setStateCalls = 0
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
        return [state[slot], next => { setStateCalls++; state[slot] = typeof next === 'function' ? next(state[slot]) : next }]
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

    // 1. Before snapshot/poster mounts, falls back cleanly to viewport origin (0, 0).
    assert.equal(panelEl._props.get('--kode-notch-gp-x'), '-400px', 'initial pre-scene panel aligns to viewport origin')
    assert.equal(observed.has(fakeBody), false, 'ResizeObserver never observes body')
    assert.equal(moObservedTarget, fakeBody, 'MutationObserver observes body for late poster/glass changes')
    assert.deepEqual(moObservedOptions, { attributes: true, attributeFilter: ['data-kode-scene-glass', 'style'] })
    assert.equal(winListeners.has('scroll'), false, 'never registers a scroll listener')
    assert.equal(winListeners.get('resize')?.size, 1, 'registers passive resize listener')

    // 2. Late-arriving poster & snapshot attribute on BOTH body and sceneEl (240px left sidebar):
    //    must skip body, lock onto sceneEl (left=240), attach RO to sceneEl, and NOT call setState.
    const setStateBefore = setStateCalls
    sceneMounted = true
    fakeBody.setAttribute('data-kode-scene-glass', 'snapshot')
    fakeBody.style.setProperty('--kode-glass-blurred-poster', 'url("blob:poster-1")')
    fakeBody.style.setProperty('--kode-gp-vw', '1040px')
    fakeBody.style.setProperty('--kode-gp-vh', '800px')
    moCb?.()

    assert.equal(setStateCalls, setStateBefore, 'poster sync never triggers React setState')
    assert.equal(notchEl._props.get('--kode-notch-gp-x'), '-380px', 'notch x = sceneLeft(240) - notchLeft(620), skipping body(0)')
    assert.equal(notchEl._props.get('--kode-notch-gp-y'), '-4px', 'notch y = sceneTop(0) - notchTop(4)')
    assert.equal(panelEl._props.get('--kode-notch-gp-x'), '-160px', 'panel x = sceneLeft(240) - panelLeft(400), skipping body(0)')
    assert.equal(panelEl._props.get('--kode-notch-gp-y'), '0px', 'panel y = 0px')
    assert.equal(stripEl._props.get('--kode-notch-gp-x'), '-160px', 'strip x = sceneLeft(240) - stripLeft(400)')
    assert.equal(observed.has(fakeBody), false, 'ResizeObserver still excludes body')
    assert.ok(observed.has(sceneEl) && observed.has(panelEl), 'ResizeObserver attaches to real sceneEl and panel')

    // 3. Simulate sidebar collapse (240px -> 64px) triggering RO on real sceneEl
    sceneLeft = 64
    railLeft = 320
    roCb?.()
    assert.equal(panelEl._props.get('--kode-notch-gp-x'), '-256px', 'ResizeObserver updates panel offset after sidebar shift')
    assert.equal(notchEl._props.get('--kode-notch-gp-x'), '-476px', 'ResizeObserver updates notch offset after sidebar shift')

    for (const c of cleanups) c()
    assert.equal(winListeners.get('resize')?.size ?? 0, 0, 'unmount removes resize listener')
    assert.equal(moObservedTarget, null, 'unmount disconnects body MutationObserver')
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
  <div id="bg-prose"></div>
  <div id="rail" class="kode-token-rail" data-dsh="true" style="position:relative;left:0;transform:none;height:auto;flex-direction:column;align-items:center;pointer-events:auto;z-index:220">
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

    <div id="top-strip" class="kode-n1-top-strip" data-open="true" data-state="running" style="position:relative;width:100%;margin-top:8px">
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

    const setMode = (theme, { camera = false, motion = false, poster = false, boostTop = undefined, boostCard = undefined } = {}) => evalJson(`(async () => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      if (${camera}) document.documentElement.setAttribute('data-kode-menu-camera', 'true');
      else document.documentElement.removeAttribute('data-kode-menu-camera');
      if (${motion}) document.documentElement.setAttribute('data-kode-scene-motion', '');
      else document.documentElement.removeAttribute('data-kode-scene-motion');
      if (${boostTop === undefined}) document.body.style.removeProperty('--kode-glass-boost-top');
      else document.body.style.setProperty('--kode-glass-boost-top', String(${JSON.stringify(boostTop ?? '')}));
      if (${boostCard === undefined}) document.body.style.removeProperty('--kode-glass-boost-card');
      else document.body.style.setProperty('--kode-glass-boost-card', String(${JSON.stringify(boostCard ?? '')}));
      if (${poster}) {
        const url = ${JSON.stringify(theme)} === 'light' ? ${JSON.stringify(posterLightUrl)} : ${JSON.stringify(posterDarkUrl)};
        const pre = new Image();
        pre.src = url;
        await pre.decode().catch(() => {});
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
      document.body.offsetHeight;
      for (const anim of document.getAnimations()) {
        if ('transitionProperty' in anim) anim.finish();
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
          bgBlendMode: cs.backgroundBlendMode,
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
    const wcagPrimaryKeys = [
      'capsuleNum', 'hudTitle', 'heroTotal', 'costPill', 'activeTab', 'filterActive',
      'meterPrimaryVal', 'meterSecondaryVal', 'meterWarnVal', 'meterCritVal', 'tableLastTd', 'popTitle',
    ]
    const wcagSecondaryKeys = ['capsulePeriod', 'hudLine', 'accountMeta', 'popSub']
    for (const theme of ['dark', 'light']) {
      const expectedInk = theme === 'dark' ? 'rgb(243, 246, 252)' : 'rgb(15, 23, 42)'
      const expectedAccent = theme === 'dark' ? 'rgb(165, 204, 255)' : 'rgb(29, 78, 216)'
      const expectedOk = theme === 'dark' ? 'rgb(78, 209, 126)' : 'rgb(22, 163, 74)'

      // 1a. WITH poster (static vs motion must be 100% identical!)
      //     Verify rgba(..., calc(... + var(--kode-glass-boost-*, 0))) across 3 cases: undefined fallback, explicit 0, and 0.20 boost.
      await setMode(theme, { camera: false, motion: false, poster: true })
      const withPosterStatic = await inspect()
      await setMode(theme, { camera: false, motion: true, poster: true })
      const withPosterMotion = await inspect()
      await setMode(theme, { camera: false, motion: false, poster: true, boostTop: '0', boostCard: '0' })
      const withPosterBoostZero = await inspect()
      await setMode(theme, { camera: false, motion: false, poster: true, boostTop: '0.20', boostCard: '0.20' })
      const withPosterBoostMax = await inspect()
      await setMode(theme, { camera: false, motion: false, poster: true })

      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(withPosterStatic[key].backdropFilter, 'none', `${theme} poster static ${key}: 0 live GPU blur`)
        assert.equal(withPosterMotion[key].backdropFilter, 'none', `${theme} poster motion ${key}: 0 live GPU blur`)
        assert.equal(withPosterStatic[key].bgImage, withPosterMotion[key].bgImage, `${theme} ${key}: static and motion poster slices are 100% identical`)
        assert.equal(withPosterStatic[key].bg, withPosterMotion[key].bg, `${theme} ${key}: static and motion base tint are 100% identical`)
        assert.match(withPosterStatic[key].bgImage, /linear-gradient\(/, `${theme} ${key}: overlays stepped tint gradient`)
        assert.match(withPosterStatic[key].bgImage, /data:image\/svg\+xml/, `${theme} ${key}: includes static poster slice`)
        assert.ok(
          Math.abs(withPosterStatic[key].posterTintAlpha - withPosterBoostZero[key].posterTintAlpha) <= 0.005,
          `${theme} ${key}: undefined boost fallback matches explicit boost=0 (${withPosterStatic[key].posterTintAlpha} vs ${withPosterBoostZero[key].posterTintAlpha})`,
        )
      }
      const expNotchTint = theme === 'dark' ? 0.56 : 0.58
      const expStripTint = theme === 'dark' ? 0.62 : 0.64
      const expHudTint = theme === 'dark' ? 0.78 : 0.80
      const expPanelTint = theme === 'dark' ? 0.82 : 0.84
      assert.ok(Math.abs(withPosterStatic.notch.posterTintAlpha - expNotchTint) <= 0.01, `${theme}: notch base poster tint is ${expNotchTint} (got ${withPosterStatic.notch.posterTintAlpha})`)
      assert.ok(withPosterStatic.notch.posterTintAlpha <= 0.64, `${theme}: airy glass guardrail — collapsed notch base alpha must stay <= 0.64 (got ${withPosterStatic.notch.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.topStrip.posterTintAlpha - expStripTint) <= 0.01, `${theme}: topStrip base poster tint is ${expStripTint} (got ${withPosterStatic.topStrip.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.hud.posterTintAlpha - expHudTint) <= 0.01, `${theme}: HUD base poster tint is ${expHudTint} (got ${withPosterStatic.hud.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterStatic.panel.posterTintAlpha - expPanelTint) <= 0.01, `${theme}: panel base poster tint is ${expPanelTint} (got ${withPosterStatic.panel.posterTintAlpha})`)

      // Verify Track 1 adaptive --kode-glass-boost-* = 0.20 increments each tier accurately (clamping cleanly at 1.0).
      assert.ok(Math.abs(withPosterBoostMax.notch.posterTintAlpha - Math.min(1, expNotchTint + 0.20)) <= 0.01, `${theme}: boosted notch tint is ${Math.min(1, expNotchTint + 0.20)} (got ${withPosterBoostMax.notch.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterBoostMax.topStrip.posterTintAlpha - Math.min(1, expStripTint + 0.20)) <= 0.01, `${theme}: boosted topStrip tint is ${Math.min(1, expStripTint + 0.20)} (got ${withPosterBoostMax.topStrip.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterBoostMax.hud.posterTintAlpha - Math.min(1, expHudTint + 0.20)) <= 0.01, `${theme}: boosted HUD tint is ${Math.min(1, expHudTint + 0.20)} (got ${withPosterBoostMax.hud.posterTintAlpha})`)
      assert.ok(Math.abs(withPosterBoostMax.panel.posterTintAlpha - Math.min(1, expPanelTint + 0.20)) <= 0.01, `${theme}: boosted panel tint is ${Math.min(1, expPanelTint + 0.20)} (got ${withPosterBoostMax.panel.posterTintAlpha})`)

      // Noise slimming: OFF on notch, topStrip, HUD; 0.018 soft-light retained on large expanded panel only.
      for (const noNoiseKey of ['notch', 'topStrip', 'hud']) {
        assert.doesNotMatch(withPosterStatic[noNoiseKey].bgImage, /feTurbulence/, `${theme} ${noNoiseKey}: noise disabled`)
        assert.equal(withPosterStatic[noNoiseKey].bgSize, '100% 100%, 800px 900px', `${theme} ${noNoiseKey}: 2-layer tint+poster background-size`)
      }
      assert.match(withPosterStatic.panel.bgImage, /feTurbulence/, `${theme}: expanded panel keeps micro-noise anti-banding layer`)
      assert.match(withPosterStatic.panel.bgImage, /0\.018/, `${theme}: expanded panel micro-noise uses 0.018 opacity`)
      assert.equal(withPosterStatic.panel.bgBlendMode, 'soft-light, normal, normal', `${theme}: expanded panel micro-noise uses soft-light blend mode`)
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
      assert.equal(withPosterStatic.meterPrimaryVal.color, theme === 'dark' ? 'rgb(120, 180, 255)' : 'rgb(29, 78, 216)', `${theme}: primary 5h meter uses Cobalt`)
      assert.equal(withPosterStatic.meterSecondaryVal.color, theme === 'dark' ? 'rgb(192, 168, 255)' : 'rgb(109, 40, 217)', `${theme}: secondary 7d meter uses Iris`)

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

      // WCAG contrast across calibrated wallpaper (boost=0) and no-poster fallback:
      // primary readouts >= 4.5:1, secondary labels >= 3.0:1 (and >= 4.5:1 in no-poster).
      for (const [modeLabel, snap] of [['poster', withPosterStatic], ['no-poster', noPosterStatic]]) {
        for (const key of wcagPrimaryKeys) {
          assert.ok(
            snap[key].contrast >= 4.5,
            `${theme} ${modeLabel} primary ${key}: WCAG AA contrast must be >= 4.5:1, got ${snap[key].contrast.toFixed(2)}:1 (fg=${snap[key].color})`,
          )
        }
        for (const key of wcagSecondaryKeys) {
          const minCr = modeLabel === 'no-poster' ? 4.5 : 3.0
          assert.ok(
            snap[key].contrast >= minCr,
            `${theme} ${modeLabel} secondary ${key}: contrast must be >= ${minCr}:1, got ${snap[key].contrast.toFixed(2)}:1 (fg=${snap[key].color})`,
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
      // Toggle dense high-contrast prose content underneath the expanded panel while keeping the fixed
      // backdrop container mounted (avoiding compositor layer promotion/demotion subpixel snapping under
      // --disable-gpu) and prove 0 pixel difference inside panel interior.
      await setMode(theme, { camera: false, motion: false, poster: true })
      const panelRect = await evalJson(`(async () => {
        document.body.classList.add('kode-motion-paused');
        const bg = document.getElementById('bg-prose');
        bg.style.color = ${JSON.stringify(theme)} === 'dark' ? '#ffffff' : '#000000';
        bg.textContent = '';
        document.body.offsetHeight;
        for (const anim of document.getAnimations()) {
          if ('transitionProperty' in anim) anim.finish();
        }
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const r = document.getElementById('panel').getBoundingClientRect();
        // Inset by 18px so all sampled pixels lie strictly inside the 16px border-radius interior.
        return { x: Math.round(r.left) + 18, y: Math.round(r.top) + 18, width: Math.round(r.width) - 36, height: Math.round(r.height) - 36 };
      })()`)
      const shotWithoutText = await cdp('Page.captureScreenshot', { format: 'png', clip: { ...panelRect, scale: 1 } })
      await evalJson(`(async () => {
        const bg = document.getElementById('bg-prose');
        bg.textContent = Array.from({ length: 40 }, (_, i) => 'HIGH CONTRAST CONVERSATION LINE ' + i + ' █████████ 0123456789 ABCDEF').join(' ');
        document.body.offsetHeight;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return true;
      })()`)
      const shotWithText = await cdp('Page.captureScreenshot', { format: 'png', clip: { ...panelRect, scale: 1 } })
      await evalJson(`(() => { document.getElementById('bg-prose').textContent = ''; document.body.classList.remove('kode-motion-paused'); return true; })()`)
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

function srgbChannel(c) {
  const s = c / 255
  return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
}
function srgbLuminance(rgb) {
  return 0.2126 * srgbChannel(rgb.r) + 0.7152 * srgbChannel(rgb.g) + 0.0722 * srgbChannel(rgb.b)
}
function wcagContrast(fg, bg) {
  const l1 = Math.max(srgbLuminance(fg), srgbLuminance(bg))
  const l2 = Math.min(srgbLuminance(fg), srgbLuminance(bg))
  return (l1 + 0.05) / (l2 + 0.05)
}
function parseRgbString(str) {
  const m = /rgba?\(([^)]+)\)/.exec(str || '')
  assert.ok(m, `expected rgb/rgba color, got ${str}`)
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: p[0], g: p[1], b: p[2] }
}
function samplePatchExtremeRgb(img, rect, pickBrightest) {
  const x0 = Math.max(0, Math.floor(rect.x))
  const y0 = Math.max(0, Math.floor(rect.y))
  const x1 = Math.min(img.width, Math.ceil(rect.x + rect.width))
  const y1 = Math.min(img.height, Math.ceil(rect.y + rect.height))
  assert.ok(x1 > x0 && y1 > y0, `empty sample rect ${JSON.stringify(rect)}`)
  let best = null
  let bestLum = pickBrightest ? -1 : 2
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const idx = (y * img.width + x) * 4
      const rgb = { r: img.data[idx], g: img.data[idx + 1], b: img.data[idx + 2] }
      const lum = srgbLuminance(rgb)
      if ((pickBrightest && lum > bestLum) || (!pickBrightest && lum < bestLum)) {
        bestLum = lum
        best = rgb
      }
    }
  }
  return best
}

test('headless Chrome: calibrated wallpaper (boost=0, notch alpha <= 0.64) and worst-case pure-white/pure-black frames (Track 1 --kode-glass-boost-*: 0.20) real PNG pixel contrast across all notch surfaces', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-notch-worst-frame-' })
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
    await cdp('DOM.enable')
    await cdp('CSS.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 820, height: 860, deviceScaleFactor: 1, mobile: false })

    // Render real surfaces with clean text-free background probe patches directly inside each surface so PNG
    // sampling reads exact compositor output (poster + tint + 2% noise + L2 surface layers) with zero glyph pollution.
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
body { margin: 0; padding: 20px; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
${css}
.kode-token-panel, .kode-n1-ring-popover { animation: none !important; }
.probe { display: inline-block; width: 16px; height: 12px; pointer-events: none; }
</style>
</head>
<body>
  <div id="rail" class="kode-token-rail" data-dsh="true" style="position:relative;left:0;transform:none;height:auto;flex-direction:column;align-items:center;pointer-events:auto">
    <button id="notch" type="button" class="kode-token-notch" data-state="idle" aria-expanded="false" style="min-width:220px;justify-content:space-between;padding:0 14px">
      <span class="kode-token-notch-grid" style="justify-content:space-between">
        <span class="kode-island-host"><span id="notch-probe" class="probe"></span></span>
        <span class="kode-island-usage"><span class="kode-island-token-stack"><strong id="capsule-num">1.4M</strong><span id="capsule-period" class="kode-island-period-label">今日</span></span></span>
      </span>
    </button>

    <div id="top-strip" class="kode-n1-top-strip" data-open="true" data-state="idle" style="position:relative;width:100%;margin-top:12px">
      <span class="kode-n1-top-left">
        <div class="kode-n1-tabs">
          <button id="active-tab" type="button" class="kode-n1-tab" aria-selected="true" style="padding:0 14px"><span id="active-tab-probe" class="probe"></span><span id="active-tab-lbl" class="kode-n1-tab-label">Claude</span></button>
          <button id="all-tab" type="button" class="kode-n1-tab kode-n1-tab-all" aria-selected="false" style="padding:0 14px"><span id="all-tab-probe" class="probe"></span>全部并排</button>
          <span id="strip-probe" class="probe" style="margin-left:8px"></span>
        </div>
      </span>
      <button type="button" class="kode-n1-top-readout"><span class="kode-island-token-stack"><strong id="strip-num">1.4M</strong><span id="strip-muted" class="kode-island-period-label">今日</span></span></button>
    </div>

    <section id="panel" class="kode-token-panel" data-open="true" data-hoisted="true" style="position:relative;left:0;translate:none;margin-top:12px">
      <div style="height:20px;display:flex;align-items:center"><span id="panel-probe" class="probe"></span></div>
      <section id="quota-card" class="kode-quota kode-quota-n1">
        <div class="kode-n1-detail-bar">
          <span id="account-meta" class="kode-n1-account-meta">Claude Max · 刚刚</span>
          <span id="quota-probe" class="probe"></span>
          <span class="kode-n1-detail-actions">
            <button id="filter-active" type="button" class="kode-n1-filter-btn" aria-pressed="true"><span id="filter-probe" class="probe"></span>已筛</button>
          </span>
        </div>
        <div class="kode-n1-meters">
          <div class="kode-pace-meter" data-level="normal"><div class="kode-pace-head"><span id="meter-label" class="kode-pace-label">5h</span><span class="kode-pace-meta"><strong id="meter-primary-val" class="kode-pace-value">78%</strong></span></div></div>
          <div class="kode-pace-meter" data-level="normal"><div class="kode-pace-head"><span class="kode-pace-label">7d</span><span class="kode-pace-meta"><strong id="meter-secondary-val" class="kode-pace-value">64%</strong></span></div></div>
          <div class="kode-pace-meter" data-level="warning"><div class="kode-pace-head"><span class="kode-pace-label">warn</span><span class="kode-pace-meta"><strong id="meter-warn-val" class="kode-pace-value">28%</strong></span></div></div>
          <div class="kode-pace-meter" data-level="critical"><div class="kode-pace-head"><span class="kode-pace-label">crit</span><span class="kode-pace-meta"><strong id="meter-crit-val" class="kode-pace-value">8%</strong></span></div></div>
        </div>
        <div id="cli-popover" class="kode-n1-cli-popover" style="margin-top:8px">
          <div style="display:flex;align-items:center;gap:8px"><span id="pop-probe" class="probe"></span><strong id="pop-title">自动显示</strong><small id="pop-sub" style="color:var(--island-muted)">副标题</small></div>
        </div>
      </section>

      <dl id="totals-card" class="kode-token-totals">
        <div><dt id="totals-dt">总计</dt><dd id="hero-total">1.42M<span id="cost-pill" class="kode-token-cost-pill">$4.82</span></dd><div style="margin-top:4px"><span class="kode-token-cost-pill" style="padding:2px 8px;margin:0"><span id="cost-probe" class="probe"></span></span></div></div>
        <div><dt>输入</dt><dd>982K</dd><span id="totals-probe" class="probe"></span></div>
        <div><dt>输出</dt><dd>214K</dd></div>
        <div><dt>缓存</dt><dd>224K</dd></div>
      </dl>

      <div class="kode-token-table-scroll">
        <table><tbody><tr><th scope="row">Claude</th><td>982K</td><td id="table-last-td">1.42M</td></tr></tbody></table>
      </div>
    </section>

    <div id="hud" class="kode-island-hud" style="position:relative;margin-top:12px">
      <div style="display:flex;justify-content:space-between"><span id="hud-title" class="kode-island-hud-title">Claude</span><span id="hud-probe" class="probe"></span></div>
      <div id="hud-line" class="kode-island-hud-line">980,420 tokens</div>
    </div>
  </div>
</body>
</html>`
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })
    const { root: domRoot } = await cdp('DOM.getDocument', { depth: -1 })
    const { nodeId: notchNodeId } = await cdp('DOM.querySelector', { nodeId: domRoot.nodeId, selector: '#notch' })

    const checks = [
      ['notch:primary', 'capsule-num', 'notch-probe', 'primary'],
      ['notch:muted', 'capsule-period', 'notch-probe', 'secondary'],
      ['strip:primary', 'strip-num', 'strip-probe', 'primary'],
      ['strip:muted', 'strip-muted', 'strip-probe', 'secondary'],
      ['strip:active-tab', 'active-tab', 'active-tab-probe', 'primary'],
      ['strip:all-tab', 'all-tab', 'all-tab-probe', 'secondary'],
      ['quota:meta', 'account-meta', 'quota-probe', 'secondary'],
      ['quota:label', 'meter-label', 'quota-probe', 'primary'],
      ['quota:filter-active', 'filter-active', 'filter-probe', 'primary'],
      ['quota:meter-primary', 'meter-primary-val', 'quota-probe', 'primary'],
      ['quota:meter-secondary', 'meter-secondary-val', 'quota-probe', 'primary'],
      ['quota:meter-warn', 'meter-warn-val', 'quota-probe', 'primary'],
      ['quota:meter-crit', 'meter-crit-val', 'quota-probe', 'primary'],
      ['popover:title', 'pop-title', 'pop-probe', 'primary'],
      ['popover:sub', 'pop-sub', 'pop-probe', 'secondary'],
      ['totals:hero', 'hero-total', 'totals-probe', 'primary'],
      ['totals:dt', 'totals-dt', 'totals-probe', 'secondary'],
      ['totals:cost-pill', 'cost-pill', 'cost-probe', 'primary'],
      ['panel:table', 'table-last-td', 'panel-probe', 'primary'],
      ['hud:title', 'hud-title', 'hud-probe', 'primary'],
      ['hud:line', 'hud-line', 'hud-probe', 'secondary'],
    ]

    const scenarios = [
      // Everyday calibrated wallpapers (boost = 0): airy notch (alpha <= 0.64), primary >= 4.5:1, secondary >= 3.0:1.
      { label: 'calibrated', theme: 'dark', bgHex: '#22355c', pickBrightest: true, boost: null, secondaryMin: 3.0 },
      { label: 'calibrated', theme: 'light', bgHex: '#dce8f8', pickBrightest: false, boost: null, secondaryMin: 3.0 },
      // Opposite-polarity worst-case frames with Track 1 adaptive boost (0.20): every readout >= 4.5:1.
      { label: 'worst-frame+boost0.20', theme: 'dark', bgHex: '#ffffff', pickBrightest: true, boost: '0.20', secondaryMin: 4.5 },
      { label: 'worst-frame+boost0.20', theme: 'light', bgHex: '#000000', pickBrightest: false, boost: '0.20', secondaryMin: 4.5 },
    ]

    for (const { label: scenarioLabel, theme, bgHex, pickBrightest, boost, secondaryMin } of scenarios) {
      const meta = await evalJson(`(async () => {
        document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
        document.body.style.background = ${JSON.stringify(bgHex)};
        if (${boost === null}) {
          document.body.style.removeProperty('--kode-glass-boost-top');
          document.body.style.removeProperty('--kode-glass-boost-card');
        } else {
          document.body.style.setProperty('--kode-glass-boost-top', ${JSON.stringify(boost ?? '')});
          document.body.style.setProperty('--kode-glass-boost-card', ${JSON.stringify(boost ?? '')});
        }
        const c = document.createElement('canvas');
        c.width = 64; c.height = 64;
        const ctx = c.getContext('2d');
        ctx.fillStyle = ${JSON.stringify(bgHex)};
        ctx.fillRect(0, 0, 64, 64);
        const url = c.toDataURL('image/jpeg', 1.0);
        const pre = new Image();
        pre.src = url;
        await pre.decode().catch(() => {});
        document.body.style.setProperty('--kode-glass-blurred-poster', 'url(' + JSON.stringify(url) + ')');
        document.body.style.setProperty('--kode-gp-vw', '820px');
        document.body.style.setProperty('--kode-gp-vh', '860px');
        for (const id of ['notch', 'top-strip', 'panel', 'hud']) {
          const el = document.getElementById(id);
          const r = el.getBoundingClientRect();
          el.style.setProperty('--kode-notch-gp-x', (-r.left).toFixed(1) + 'px');
          el.style.setProperty('--kode-notch-gp-y', (-r.top).toFixed(1) + 'px');
        }
        // Flush all CSS color/background transitions (e.g. .kode-n1-tab 120ms color transition on dark->light switch)
        // before sampling computed foreground colors and capturing the settled PNG frame.
        document.body.offsetHeight;
        for (const anim of document.getAnimations()) {
          if ('transitionProperty' in anim) anim.finish();
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        document.body.offsetHeight;
        for (const anim of document.getAnimations()) {
          if ('transitionProperty' in anim) anim.finish();
        }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const notchBgImage = getComputedStyle(document.getElementById('notch')).backgroundImage;
        const mTint = /linear-gradient\\((rgba?\\([^)]+\\))/.exec(notchBgImage || '');
        const notchTintAlpha = (() => {
          if (!mTint) return null;
          const p = /rgba?\\(([^)]+)\\)/.exec(mTint[1])[1].split(/[\\s,/]+/).filter(Boolean).map(Number);
          return p.length >= 4 ? p[3] : 1;
        })();
        const colors = {};
        const probes = {};
        for (const [name, fgId, probeId] of ${JSON.stringify(checks)}) {
          colors[fgId] = getComputedStyle(document.getElementById(fgId)).color;
          const r = document.getElementById(probeId).getBoundingClientRect();
          probes[probeId] = { x: r.left + 2, y: r.top + 2, width: Math.max(4, r.width - 4), height: Math.max(4, r.height - 4) };
        }
        return { colors, probes, notchTintAlpha };
      })()`)

      assert.equal(
        meta.colors['active-tab'],
        theme === 'dark' ? 'rgb(165, 204, 255)' : 'rgb(29, 78, 216)',
        `${theme} ${scenarioLabel}: active-tab color transition must settle before PNG capture`,
      )
      if (boost === null) {
        assert.ok(
          meta.notchTintAlpha !== null && meta.notchTintAlpha <= 0.64,
          `${theme} ${scenarioLabel}: collapsed notch base alpha guardrail <= 0.64 (got ${meta.notchTintAlpha})`,
        )
      }
      const shot = decodePngRgba(Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      for (const [label, fgId, probeId, tier] of checks) {
        const fg = parseRgbString(meta.colors[fgId])
        const bg = samplePatchExtremeRgb(shot, meta.probes[probeId], pickBrightest)
        const ratio = wcagContrast(fg, bg)
        const minCr = tier === 'primary' ? 4.5 : secondaryMin
        assert.ok(
          ratio >= minCr,
          `${theme} ${scenarioLabel} (${bgHex}) ${label}: real PNG contrast must be >= ${minCr}:1, got ${ratio.toFixed(2)}:1 (fg=${meta.colors[fgId]}, sampledBg=rgb(${bg.r},${bg.g},${bg.b}))`,
        )
      }

      // Also verify :hover state on collapsed notch under the same frame.
      await cdp('CSS.forcePseudoState', { nodeId: notchNodeId, forcedPseudoClasses: ['hover'] })
      await evalJson(`(async () => {
        for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish(); }
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        return true;
      })()`)
      const hoverShot = decodePngRgba(Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
      const hoverBg = samplePatchExtremeRgb(hoverShot, meta.probes['notch-probe'], pickBrightest)
      for (const [label, fgId, tier] of [['notch:hover:primary', 'capsule-num', 'primary'], ['notch:hover:muted', 'capsule-period', 'secondary']]) {
        const fg = parseRgbString(meta.colors[fgId])
        const ratio = wcagContrast(fg, hoverBg)
        const minCr = tier === 'primary' ? 4.5 : secondaryMin
        assert.ok(
          ratio >= minCr,
          `${theme} ${scenarioLabel} (${bgHex}) ${label}: real PNG contrast must be >= ${minCr}:1, got ${ratio.toFixed(2)}:1 (fg=${meta.colors[fgId]}, sampledBg=rgb(${hoverBg.r},${hoverBg.g},${hoverBg.b}))`,
        )
      }
      await cdp('CSS.forcePseudoState', { nodeId: notchNodeId, forcedPseudoClasses: [] })
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('headless Chrome: real usage-island.js coordinate sync skips body snapshot, aligns poster across 240px sidebar, and updates on late poster & sidebar resize', { skip: !CHROME_PATH }, async () => {
  const workbenchSource = await readWorkbenchUi()
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-notch-real-sync-' })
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
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate exception')
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1120, height: 760, deviceScaleFactor: 1, mobile: false })

    // Split two-tone poster (left half pure red #d92626, right half pure blue #1d64e8) so a 240px misalignment
    // shifts the seam visibly inside the 640px panel (viewport x=240..880, scene x=240..1120, seam at scene mid=440 -> viewport x=680).
    const html = `<!doctype html>
<html data-theme="dark">
<head>
<meta charset="utf-8" />
<style>
*{box-sizing:border-box}
html,body{margin:0;width:1120px;height:760px;overflow:hidden;background:#101624}
#sidebar{position:fixed;left:0;top:0;width:240px;height:760px;background:#0b101b;z-index:1}
#scene{position:fixed;left:240px;top:0;width:880px;height:760px;z-index:1}
${css}
.kode-token-panel,.kode-n1-ring-popover{animation:none !important}
.kode-token-panel{--nb-poster-panel:rgba(12,16,28,.40)}
</style>
</head>
<body>
  <div id="sidebar"></div>
  <div id="scene"></div>
  <div id="rail" class="kode-token-rail" data-dsh="true" data-hoisted="true">
    <button id="notch" type="button" class="kode-token-notch" data-state="idle" aria-expanded="false">
      <span class="kode-token-notch-grid"><span class="kode-island-host">Kode</span></span>
    </button>
    <div id="strip" class="kode-n1-top-strip" data-open="true" data-state="idle"></div>
    <section id="panel" class="kode-token-panel" data-open="true" data-hoisted="true" style="height:260px"></section>
  </div>
  <script>${workbenchSource.replace(/<\/script>/gi, '<\\/script>')}</script>
  <script>
    // Mount real renderUsageIsland effects wired to real Chrome DOM refs (no hand-written offset calculation).
    window.__mountRealIsland = function() {
      const state = [], effects = [];
      let idx = 0;
      const react = {
        Fragment: 'Fragment',
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(Boolean) }),
        useId: () => 'real-sync',
        useRef: init => { const s = idx++; if (s >= state.length) state.push({ current: init }); return state[s]; },
        useState: init => { const s = idx++; if (s >= state.length) state.push(typeof init === 'function' ? init() : init); return [state[s], v => { state[s] = typeof v === 'function' ? v(state[s]) : v; }]; },
        useEffect: fn => effects.push(fn),
        useLayoutEffect: fn => effects.push(fn),
        useSyncExternalStore: (_sub, snap) => snap(),
      };
      const origFetch = window.fetch;
      window.fetch = async () => ({ ok: true, status: 200, json: async () => ({}) });
      const find = (node, pred) => {
        if (!node || typeof node !== 'object') return null;
        if (pred(node)) return node;
        for (const ch of node.children ?? []) { const h = find(ch, pred); if (h) return h; }
        return null;
      };
      const tree = renderUsageIsland(react, {}, {}, {
        appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }) },
        desktop: { open: true, present: true, setOpen() {}, panelRef() {}, onPanelAnimationEnd() {} },
      });
      find(tree, n => n.props?.className === 'kode-token-rail').props.ref.current = document.getElementById('rail');
      find(tree, n => n.props?.className === 'kode-token-notch').props.ref.current = document.getElementById('notch');
      window.__cleanups = [];
      while (effects.length) {
        const c = effects.shift()?.();
        if (typeof c === 'function') window.__cleanups.push(c);
      }
      window.fetch = origFetch;
      return true;
    };
  </script>
</body>
</html>`
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    // 1. Mount real usage-island.js BEFORE poster or data-kode-scene-glass exists -> viewport origin (0, 0).
    const before = await evalJson(`(async () => {
      window.__mountRealIsland();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const panel = document.getElementById('panel');
      const notch = document.getElementById('notch');
      return {
        panelLeft: panel.getBoundingClientRect().left,
        panelX: panel.style.getPropertyValue('--kode-notch-gp-x'),
        notchX: notch.style.getPropertyValue('--kode-notch-gp-x'),
      };
    })()`)
    assert.equal(before.panelLeft, 240, '640px centered rail in 1120px viewport starts at left=240px')
    assert.equal(before.panelX, '-240px', 'before scene snapshot mounts, panel aligns to viewport origin 0')

    // 2. Late-arriving glass-backdrop snapshot: BOTH body and #scene receive data-kode-scene-glass="snapshot",
    //    body publishes split red/blue poster + --kode-gp-vw=880px. Real MutationObserver must skip body,
    //    lock onto #scene (left=240), and set panel --kode-notch-gp-x = 0px (240 - 240)!
    const afterLatePoster = await evalJson(`(async () => {
      const c = document.createElement('canvas');
      c.width = 880; c.height = 760;
      const ctx = c.getContext('2d');
      ctx.fillStyle = '#d92626'; ctx.fillRect(0, 0, 440, 760);
      ctx.fillStyle = '#1d64e8'; ctx.fillRect(440, 0, 440, 760);
      const url = c.toDataURL('image/jpeg', 0.95);
      const pre = new Image();
      pre.src = url;
      await pre.decode().catch(() => {});
      const scene = document.getElementById('scene');
      scene.setAttribute('data-kode-scene', 'aurora');
      scene.setAttribute('data-kode-scene-glass', 'snapshot');
      document.body.setAttribute('data-kode-scene-glass', 'snapshot');
      document.body.style.setProperty('--kode-glass-blurred-poster', 'url(' + JSON.stringify(url) + ')');
      document.body.style.setProperty('--kode-gp-vw', '880px');
      document.body.style.setProperty('--kode-gp-vh', '760px');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))));
      const panel = document.getElementById('panel');
      const strip = document.getElementById('strip');
      const notch = document.getElementById('notch');
      return {
        panelX: panel.style.getPropertyValue('--kode-notch-gp-x'),
        stripX: strip.style.getPropertyValue('--kode-notch-gp-x'),
        notchLeft: notch.getBoundingClientRect().left,
        notchX: notch.style.getPropertyValue('--kode-notch-gp-x'),
      };
    })()`)
    assert.equal(afterLatePoster.panelX, '0px', 'late poster skips body(0) and aligns panel(240) to #scene(240) -> 0px')
    assert.equal(afterLatePoster.stripX, '0px', 'late poster aligns top-strip(240) to #scene(240) -> 0px')
    const expectedNotchX = `${Math.round((240 - afterLatePoster.notchLeft) * 10) / 10}px`
    assert.equal(afterLatePoster.notchX, expectedNotchX, `notch aligns to #scene(240) (${expectedNotchX})`)

    // Real PNG pixel seam check inside #panel: seam at scene x=440 -> viewport x=680 (NOT x=440!).
    // Sample left of seam (x=640, y=140) -> red-dominant; right of seam (x=720, y=140) -> blue-dominant.
    const shot = decodePngRgba(Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64'))
    const pxAt = (x, y) => {
      const i = (y * shot.width + x) * 4
      return { r: shot.data[i], g: shot.data[i + 1], b: shot.data[i + 2] }
    }
    const leftOfSeam = pxAt(640, 140)
    const rightOfSeam = pxAt(720, 140)
    assert.ok(leftOfSeam.r > leftOfSeam.b + 40, `panel pixel at x=640 (scene x=400) must sample RED half of poster, got rgb(${leftOfSeam.r},${leftOfSeam.g},${leftOfSeam.b})`)
    assert.ok(rightOfSeam.b > rightOfSeam.r + 40, `panel pixel at x=720 (scene x=480) must sample BLUE half of poster, got rgb(${rightOfSeam.r},${rightOfSeam.g},${rightOfSeam.b})`)

    // 3. Collapse sidebar from 240px -> 64px (scene width 880px -> 1056px): real ResizeObserver on #scene must resync automatically!
    const afterCollapse = await evalJson(`(async () => {
      document.getElementById('sidebar').style.width = '64px';
      const scene = document.getElementById('scene');
      scene.style.left = '64px';
      scene.style.width = '1056px';
      document.body.style.setProperty('--kode-gp-vw', '1056px');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 60))));
      const panel = document.getElementById('panel');
      const strip = document.getElementById('strip');
      return {
        panelX: panel.style.getPropertyValue('--kode-notch-gp-x'),
        stripX: strip.style.getPropertyValue('--kode-notch-gp-x'),
      };
    })()`)
    assert.equal(afterCollapse.panelX, '-176px', 'sidebar collapse (240->64) triggers real RO and updates panel offset to 64-240=-176px')
    assert.equal(afterCollapse.stripX, '-176px', 'sidebar collapse triggers real RO and updates strip offset to -176px')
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
