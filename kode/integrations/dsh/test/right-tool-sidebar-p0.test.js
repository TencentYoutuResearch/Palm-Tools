import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { createBrowserPage } from '../packages/browser/page-source.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  diskAgentClient,
  agentClientEntry,
  sceneSidebarCss,
  partnerCss,
  settingsCss,
  partnerAuthQueueSrc,
  browserClientBundle,
  agyMcpTerminalSrc,
  desktopPanelsSrc,
  gitChangesSrc,
] = await Promise.all([
  readAgentClientSource(),
  readText('../lib/agent-client.js').catch(() => null),
  readText('../src/agent-client.js'),
  readText('../src/agent-client/styles-scene-sidebar.css'),
  readText('../src/agent-client/styles-partner.css'),
  readText('../src/agent-client/styles-settings.css'),
  readText('../packages/browser/partner-auth-queue.js'),
  readText('../packages/browser/client.js'),
  readText('../src/agent-client/agy-mcp-terminal.js'),
  readText('../src/agent-client/desktop-panels.js'),
  readText('../src/agent-client/git-changes.js'),
])

function decodePng(pngBuffer) {
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0
  const idat = []
  while (offset + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset)
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8)
    const data = pngBuffer.subarray(offset + 8, offset + 8 + len)
    offset += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') idat.push(data)
    else if (type === 'IEND') break
  }
  const bpp = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const pixels = Buffer.alloc(height * stride)
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c)
  }
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)]
    const rowIn = y * (stride + 1) + 1
    const rowOut = y * stride
    for (let i = 0; i < stride; i++) {
      const x = raw[rowIn + i]
      const a = i >= bpp ? pixels[rowOut + i - bpp] : 0
      const b = y > 0 ? pixels[rowOut - stride + i] : 0
      const c = (y > 0 && i >= bpp) ? pixels[rowOut - stride + i - bpp] : 0
      let v = x
      if (f === 1) v = (x + a) & 0xff
      else if (f === 2) v = (x + b) & 0xff
      else if (f === 3) v = (x + ((a + b) >> 1)) & 0xff
      else if (f === 4) v = (x + paeth(a, b, c)) & 0xff
      pixels[rowOut + i] = v
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const px = Math.min(width - 1, Math.max(0, Math.round(x)))
      const py = Math.min(height - 1, Math.max(0, Math.round(y)))
      const idx = py * stride + px * bpp
      return { r: pixels[idx], g: pixels[idx + 1], b: pixels[idx + 2] }
    },
  }
}

function extractPartnerAuthQueueCss() {
  const m = /const PARTNER_AUTH_QUEUE_CSS = (\[[\s\S]*?\])\.join\(''\)/.exec(partnerAuthQueueSrc)
  assert.ok(m, 'PARTNER_AUTH_QUEUE_CSS must exist in partner-auth-queue.js')
  return new Function(`return ${m[1]}.join('')`)()
}

function parseColor(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const srgb = /color\(srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)(?:\s*\/\s*([^\s)]+))?\)/.exec(s)
  if (srgb) {
    return {
      r: Number(srgb[1]) * 255,
      g: Number(srgb[2]) * 255,
      b: Number(srgb[3]) * 255,
      a: srgb[4] !== undefined ? Number(srgb[4]) : 1,
    }
  }
  const m = /rgba?\(([^)]+)\)/.exec(s)
  if (!m) return { r: 0, g: 0, b: 0, a: 0 }
  const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length >= 4 ? parts[3] : 1 }
}

function compositeOver(fg, bg) {
  const a = fg.a ?? 1
  return {
    r: fg.r * a + bg.r * (1 - a),
    g: fg.g * a + bg.g * (1 - a),
    b: fg.b * a + bg.b * (1 - a),
    a: 1,
  }
}

function relativeLuminance({ r, g, b }) {
  const chan = v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
}

function contrastRatio(fg, bg) {
  const l1 = relativeLuminance(fg)
  const l2 = relativeLuminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

test('P0 static contracts: built bundles stay synced, glass-backdrop tracks [data-dockkit-float], and Git/terminal/auth tokens are wired', () => {
  if (diskAgentClient !== null) {
    assert.equal(diskAgentClient, builtAgentClient, 'lib/agent-client.js must match build:client output')
  }

  // Top 1: glass-backdrop registers [data-dockkit-float]
  const glass = createGlassBackdrop()
  assert.ok(glass.DYNAMIC_PANEL_SELECTORS.includes('[data-dockkit-float]'), 'glass-backdrop must register [data-dockkit-float]')
  const floatEl = {
    style: { props: new Map(), setProperty(k, v) { this.props.set(k, v) }, getPropertyValue(k) { return this.props.get(k) || '' } },
    getBoundingClientRect: () => ({ left: 120, top: 80, width: 420, height: 320 }),
  }
  const fakeScene = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    ownerDocument: {
      body: { style: { props: new Map(), setProperty(k, v) { this.props.set(k, v) }, getPropertyValue(k) { return this.props.get(k) || '' } } },
      querySelectorAll: sel => (String(sel).split(',').map(s => s.trim()).includes('[data-dockkit-float]') ? [floatEl] : []),
    },
  }
  const synced = glass.syncDynamicPanelOffsets(fakeScene, null, new WeakMap())
  assert.equal(synced, 1)
  assert.equal(floatEl.style.getPropertyValue('--kode-gp-x'), '-120px')
  assert.equal(floatEl.style.getPropertyValue('--kode-gp-y'), '-80px')

  // Top 1: [data-side="rightbar"] and [data-dockkit-divider] highlights + [data-dockkit-float] 16px & a11y fallbacks
  assert.match(partnerCss, /\[data-side="rightbar"\]:hover::after/)
  assert.match(partnerCss, /\[data-side="rightbar"\]\[data-dragging\]::after/)
  assert.match(partnerCss, /\[data-dockkit-divider\]:hover::after/)
  assert.match(partnerCss, /\[data-dockkit-float\][^}]*border-radius:var\(--kode-float-radius-card,16px\)/)
  assert.match(partnerCss, /data-kode-scene-glass="snapshot"[^}]*\[data-dockkit-float\]/)

  // Top 6: Git semantic tokens replace legacy fluorescent hardcoded colors
  for (const token of [
    '--kode-git-add:#146c2e',
    '--kode-git-del:#b42318',
    '--kode-git-warn:#925300',
    '--kode-git-info:#1d4ed8',
    '--kode-git-accent:#c2410c',
    '--kode-git-add:#4ade80',
    '--kode-git-del:#ff7b72',
    '--kode-git-warn:#fbbf24',
    '--kode-git-info:#7dd3fc',
    '--kode-git-accent:#fb923c',
    '--kode-term-bg:#f6f8fc',
    '--kode-term-bg:#0e121b',
  ]) {
    assert.ok(sceneSidebarCss.includes(token), `styles-scene-sidebar.css must declare ${token}`)
  }
  const gitSection = sceneSidebarCss.slice(
    sceneSidebarCss.indexOf('.kode-git-tab-icon{'),
    sceneSidebarCss.indexOf('.kode-git-diff-line.is-meta{'),
  )
  for (const legacyHex of ['#f97316', '#eab308', '#22c55e', '#60a5fa', '#f59e0b', '#ef4444', '#3b82f6', '#94a3b8']) {
    assert.ok(!gitSection.includes(legacyHex), `Git styles must not hardcode legacy color ${legacyHex}`)
  }
  assert.ok(!settingsCss.includes('background:#14161b'), 'styles-settings.css must use --kode-term-bg instead of hardcoded #14161b')
  assert.match(settingsCss, /\.kode-agy-mcp-terminal\{[^}]*background:var\(--kode-term-bg/)
  assert.match(settingsCss, /\.kode-agy-mcp-terminal-frame\{[^}]*background:var\(--kode-term-bg/)

  // Top 6: PartnerAuthQueue translucent styling synced into built browser bundle
  const authCss = extractPartnerAuthQueueCss()
  assert.match(authCss, /\.kode-browser-auth-queue\{[^}]*border-bottom:1px solid var\(--kode-float-border/)
  assert.match(authCss, /\.kode-browser-auth-item\{[^}]*border:1px solid var\(--kode-float-border/)
  assert.match(authCss, /backdrop-filter:none/)
  assert.ok(browserClientBundle.includes('var(--kode-float-border'), 'packages/browser/client.js must be rebuilt with PartnerAuthQueue changes')
  assert.ok(browserClientBundle.includes('Math.round(r.left)'), 'packages/browser/client.js must be rebuilt with page-source.js Math.round()')
  assert.ok(browserClientBundle.includes('[data-chat-flow],[contenteditable],[data-conversation-scroll]'), 'packages/browser/client.js must be rebuilt with MutationObserver subtree filter')
})

test('Top 3a: native browser page-source skips chat/composer/scroll subtrees in MutationObserver and rounds bounds', async t => {
  const calls = []
  let rect = { left: 12.4, top: 30.6, width: 440.7, height: 619.2 }
  let mutationCb = null
  const rafQueue = []

  const host = {
    isConnected: true,
    getBoundingClientRect: () => rect,
    contains: node => node === host,
  }
  const prevDescriptors = new Map()
  const setGlobal = (key, value) => {
    prevDescriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  t.after(() => {
    for (const [key, desc] of prevDescriptors) {
      if (desc) Object.defineProperty(globalThis, key, desc)
      else delete globalThis[key]
    }
  })

  setGlobal('kodeDesktop', {
    browser: {
      onState: () => () => {},
      async request(action, data) {
        calls.push({ action, ...data })
        return { id: data.id, url: data.url ?? 'https://example.com/', title: 'Example', loading: false }
      },
    },
  })
  setGlobal('document', {
    getElementById: () => host,
    elementFromPoint: () => host,
    body: { closest: () => null },
    hidden: false,
    addEventListener() {},
    removeEventListener() {},
  })
  setGlobal('window', { addEventListener() {}, removeEventListener() {} })
  setGlobal('getComputedStyle', () => ({ visibility: 'visible' }))
  setGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  setGlobal('IntersectionObserver', class { observe() {} disconnect() {} })
  setGlobal('MutationObserver', class {
    constructor(fn) { mutationCb = fn }
    observe() {}
    disconnect() {}
  })
  setGlobal('requestAnimationFrame', fn => { rafQueue.push(fn); return rafQueue.length })
  setGlobal('cancelAnimationFrame', () => {})

  const page = createBrowserPage({ persist() {}, openRequested() {} })
  const detach = page.presentation.mount('viewport')
  page.frame.loadUrl({ kind: 'https', url: 'https://example.com/' })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  rafQueue.splice(0).forEach(fn => fn())

  const initialBounds = calls.filter(c => c.action === 'bounds')
  assert.equal(initialBounds.length, 1)
  assert.deepEqual(initialBounds[0].rect, { x: 12, y: 31, width: 441, height: 619 })

  // Streaming mutations inside [data-chat-flow], [contenteditable], or [data-conversation-scroll] must be ignored.
  const makeNode = matched => ({ closest: sel => (matched && sel.includes(matched) ? {} : null) })
  mutationCb([{ target: makeNode('[data-chat-flow]') }])
  mutationCb([{ target: makeNode('[contenteditable]') }])
  mutationCb([{ target: makeNode('[data-conversation-scroll]') }])
  mutationCb([{ target: { parentElement: makeNode('[data-chat-flow]') } }])
  assert.equal(rafQueue.length, 0, 'chat/composer/scroll subtree mutations must not schedule rAF measurement')

  // Sub-pixel wobble that rounds to the same integer rect must not emit duplicate IPC.
  rect = { left: 12.1, top: 30.8, width: 440.6, height: 619.4 }
  mutationCb([{ target: makeNode(null) }])
  assert.equal(rafQueue.length, 1, 'non-ignored mutation must schedule rAF measurement')
  rafQueue.splice(0).forEach(fn => fn())
  assert.equal(calls.filter(c => c.action === 'bounds').length, 1, 'sub-pixel rounding jitter must not emit duplicate bounds IPC')

  // Real integer change outside ignored subtrees emits updated rounded bounds.
  rect = { left: 20.6, top: 30.4, width: 500.2, height: 620.9 }
  mutationCb([{ target: makeNode(null) }])
  rafQueue.splice(0).forEach(fn => fn())
  assert.deepEqual(calls.filter(c => c.action === 'bounds').at(-1).rect, { x: 21, y: 30, width: 500, height: 621 })

  detach()
  await page.frame.dispose()
})

test('Top 3a & Top 6: AgyMcpTerminal reads --kode-term-bg/--kode-term-fg, batches fit via rAF, and debounces mcp-terminal-resize by 100ms', async () => {
  let effectCleanup = null
  let resizeCb = null
  const hubCalls = []
  const rafQueue = []
  const timeouts = []
  let nextTimeoutId = 1
  const clearedTimeouts = new Set()
  let proposed = { cols: 90, rows: 24 }
  let createdTheme = null
  const termResizes = []

  const fakeEl = { style: {} }
  const fakeDoc = {
    head: { append(link) { queueMicrotask(() => link.onload?.()) } },
    body: { hasAttribute: name => name === 'data-ds-dark-theme' },
    createElement: () => ({ rel: '', href: '', remove() {} }),
  }

  class FakeTerminal {
    constructor(opts) {
      this.cols = opts.cols
      this.rows = opts.rows
      createdTheme = opts.theme
      this.textarea = { setAttribute() {}, addEventListener() {} }
    }
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    onData() { return { dispose() {} } }
    resize(cols, rows) { this.cols = cols; this.rows = rows; termResizes.push([cols, rows]) }
    focus() {}
    reset() {}
    write() {}
    dispose() {}
  }
  class FakeFitAddon {
    proposeDimensions() { return proposed }
  }

  // Replace dynamic import(asset(...)) so the component runs cleanly in Node without real HTTP.
  const instrumented = agyMcpTerminalSrc.replace(
    "Promise.all([import(asset('js')), import(asset('fit')), styles])",
    'Promise.all([Promise.resolve({ Terminal: FakeTerminal }), Promise.resolve({ FitAddon: FakeFitAddon }), styles])',
  )
  const buildComponent = new Function(
    'h', 'useRef', 'useState', 'useEffect', 'Modal', 'Button', 'LoadingStatus', 'Failure',
    'transport', 'hubCall', 'document', 'window', 'getComputedStyle',
    'ResizeObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'setTimeout', 'clearTimeout',
    'FakeTerminal', 'FakeFitAddon',
    `${instrumented}\nreturn AgyMcpTerminal`,
  )
  const AgyMcpTerminal = buildComponent(
    () => null,
    () => ({ current: fakeEl }),
    init => [init, () => {}],
    fn => { effectCleanup = fn() },
    () => null, () => null, () => null, () => null,
    null,
    async payload => {
      hubCalls.push(payload)
      if (payload.action === 'mcp-terminal-read') return { output: '', offset: 0, done: false }
      return { ok: true }
    },
    fakeDoc,
    { open() {} },
    () => ({ getPropertyValue: k => (k === '--kode-term-bg' ? '#0e121b' : k === '--kode-term-fg' ? '#e2e8f0' : '') }),
    class { constructor(fn) { resizeCb = fn } observe() {} disconnect() {} },
    fn => { rafQueue.push(fn); return rafQueue.length },
    id => { rafQueue[id - 1] = null },
    (fn, ms) => { const id = nextTimeoutId++; timeouts.push({ id, fn, ms }); return id },
    id => { clearedTimeouts.add(id) },
    FakeTerminal,
    FakeFitAddon,
  )

  AgyMcpTerminal({ target: { id: 't1', host: 'local', plugin: 'p', name: 'n', hostName: 'local' }, onClose() {} })
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(createdTheme, { background: '#0e121b', foreground: '#e2e8f0', cursor: '#e2e8f0' })
  assert.ok(typeof resizeCb === 'function', 'ResizeObserver must be installed')

  // Burst 4 ResizeObserver triggers in the same frame -> coalesced into 1 rAF
  proposed = { cols: 100, rows: 30 }
  resizeCb(); resizeCb(); resizeCb(); resizeCb()
  assert.equal(rafQueue.filter(Boolean).length, 1, 'ResizeObserver bursts must coalesce into a single rAF')

  // Flush rAF -> local term.resize runs once, remote IPC debounced at 100ms (not sent yet)
  rafQueue.splice(0).forEach(fn => fn?.())
  assert.deepEqual(termResizes, [[100, 30]])
  assert.equal(hubCalls.filter(c => c.action === 'mcp-terminal-resize').length, 0)
  const firstDebounce = timeouts.filter(t => t.ms === 100).at(-1)
  assert.ok(firstDebounce, 'must schedule 100ms debounce timer for mcp-terminal-resize')

  // Another resize before 100ms expires -> replaces prior debounce timer
  proposed = { cols: 112, rows: 34 }
  resizeCb()
  rafQueue.splice(0).forEach(fn => fn?.())
  assert.ok(clearedTimeouts.has(firstDebounce.id), 'subsequent resize within 100ms must cancel prior debounce timer')
  assert.equal(hubCalls.filter(c => c.action === 'mcp-terminal-resize').length, 0)

  // Fire final 100ms debounce timer -> single IPC with latest dimensions
  const finalDebounce = timeouts.filter(t => t.ms === 100 && !clearedTimeouts.has(t.id)).at(-1)
  assert.ok(finalDebounce)
  finalDebounce.fn()
  await new Promise(resolve => setImmediate(resolve))
  const resizeCalls = hubCalls.filter(c => c.action === 'mcp-terminal-resize')
  assert.equal(resizeCalls.length, 1)
  assert.deepEqual({ cols: resizeCalls[0].cols, rows: resizeCalls[0].rows }, { cols: 112, rows: 34 })

  // Unmount cancels any pending resize debounce
  proposed = { cols: 120, rows: 36 }
  resizeCb()
  rafQueue.splice(0).forEach(fn => fn?.())
  const pendingBeforeUnmount = timeouts.filter(t => t.ms === 100 && !clearedTimeouts.has(t.id)).at(-1)
  effectCleanup()
  assert.ok(clearedTimeouts.has(pendingBeforeUnmount.id), 'cleanup must cancel pending resize debounce timer')
})

test('Top 3a: desktop-panels KodePanelPage rounds DOMRect and throttles IPC during [data-dragging]', () => {
  const requests = []
  const frames = []
  const timers = []
  let nextTimer = 1
  const cleared = new Set()
  let observed = null
  let dragging = false
  let box = { left: 220.4, top: 28.6, width: 800.3, height: 599.8 }

  const snippet = desktopPanelsSrc.slice(
    desktopPanelsSrc.indexOf('  const PANEL_GLYPH'),
    desktopPanelsSrc.indexOf('  function HandoffAction('),
  )
  const buildPanel = new Function(
    'h', 'useRef', 'useEffect', 'requestAnimationFrame', 'cancelAnimationFrame',
    'setTimeout', 'clearTimeout', 'ResizeObserver', 'window', 'document',
    `${snippet}\nreturn KodePanelPage`,
  )
  let cleanup = null
  const KodePanelPage = buildPanel(
    (type, props) => ({ type, props }),
    () => ({ current: { getBoundingClientRect: () => box, closest: sel => (dragging && sel === '[data-dragging]' ? {} : null) } }),
    fn => { cleanup = fn() },
    fn => { frames.push(fn); return frames.length },
    id => { frames[id - 1] = null },
    (fn, ms) => { const id = nextTimer++; timers.push({ id, fn, ms }); return id },
    id => { cleared.add(id) },
    class { constructor(fn) { observed = fn } observe() {} disconnect() { observed = null } },
    { kodeHost: { request: (a, p) => requests.push([a, p]) }, addEventListener() {}, removeEventListener() {} },
    { querySelector: sel => (dragging && sel === '[data-dragging]' ? {} : null) },
  )

  KodePanelPage({ panel: { extension: 'kode.ext', id: 'p1', title: 'P1' } })
  frames.splice(0).forEach(fn => fn?.())
  assert.deepEqual(requests, [['panel-show', { extension: 'kode.ext', panel: 'p1', rect: { x: 220, y: 29, width: 800, height: 600 } }]])

  // Sub-pixel wobble rounding to identical integers must not emit duplicate panel-show
  box = { left: 220.1, top: 28.9, width: 800.4, height: 599.6 }
  observed()
  frames.splice(0).forEach(fn => fn?.())
  assert.equal(requests.length, 1, 'sub-pixel fluctuations must not trigger duplicate panel-show IPC')

  // During [data-dragging], burst of ResizeObserver events throttles into a single timer
  dragging = true
  box = { left: 250.2, top: 28.6, width: 770.4, height: 600.1 }
  observed()
  box = { left: 280.4, top: 28.6, width: 740.2, height: 600.1 }
  observed()
  box = { left: 300.6, top: 28.6, width: 720.1, height: 600.1 }
  observed()
  assert.equal(frames.filter(Boolean).length, 0, 'drag burst must be throttled rather than scheduling rAF on every callback')
  assert.equal(timers.length, 1, 'multiple drag resize events must share one throttle timer')
  timers[0].fn()
  frames.splice(0).forEach(fn => fn?.())
  assert.deepEqual(requests.at(-1), ['panel-show', { extension: 'kode.ext', panel: 'p1', rect: { x: 301, y: 29, width: 720, height: 600 } }])

  cleanup()
  assert.deepEqual(requests.at(-1), ['panel-hide', { extension: 'kode.ext', panel: 'p1' }])
})

test('Top 3a: git-changes pauses 12s polling while invisible via IntersectionObserver and refreshes once on becoming visible', async () => {
  let intersectionCb = null
  let intervalCb = null
  let intervalMs = 0
  let fetchCount = 0
  const effects = []
  const refs = []
  const paneNode = { tag: 'div' }

  const buildGit = new Function(
    'React', 'h', 'useRef', 'useState', 'useEffect', 'useCallback', 'useMemo', 'useSyncExternalStore',
    'transport', 'fetchHost', 'parseHostJson', 'kodeT', 'Failure',
    'IconBranchOutlineRegular', 'IconSearchOutlineRegular', 'IconChevronRightOutlineRegular',
    'IconChevronDownOutlineRegular', 'IconFolderCloseRegular',
    'window', 'document', 'IntersectionObserver', 'setInterval', 'clearInterval',
    `${gitChangesSrc}\nreturn GitChangesSidebar`,
  )
  const cleanups = []
  const GitChangesSidebar = buildGit(
    { Fragment: Symbol('Fragment') },
    (type, props) => {
      if (props?.className === 'kode-git-pane' && props.ref) props.ref.current = paneNode
      return { type, props }
    },
    init => { const r = { current: init }; refs.push(r); return r },
    init => [typeof init === 'function' ? init() : init, () => {}],
    fn => { effects.push(fn) },
    fn => fn,
    fn => fn(),
    (_sub, snap) => snap(),
    { current: 'local', subscribe: () => () => {} },
    async () => { fetchCount += 1; return { ok: true } },
    async () => ({ git: { branch: 'main' }, staged: [], unstaged: [], untracked: [], commits: [] }),
    s => s,
    () => null,
    () => null, () => null, () => null, () => null, () => null,
    { addEventListener() {}, removeEventListener() {} },
    { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    class { constructor(fn) { intersectionCb = fn } observe() {} disconnect() {} },
    (fn, ms) => { intervalCb = fn; intervalMs = ms; return 1 },
    () => {},
  )

  GitChangesSidebar({ sessionId: 'sess-1', sessions: null })
  for (const eff of effects) {
    const c = eff()
    if (typeof c === 'function') cleanups.push(c)
  }
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(intervalMs, 12_000)
  assert.equal(fetchCount, 1, 'initial mount fetches once')
  assert.ok(typeof intersectionCb === 'function', 'IntersectionObserver must be attached to .kode-git-pane')

  // Hidden panel -> 12s polls must be paused
  intersectionCb([{ isIntersecting: false, intersectionRatio: 0 }])
  intervalCb(); intervalCb(); intervalCb()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCount, 1, '12s polling must pause while Git pane is not intersecting')

  // Becoming visible again -> triggers exactly one immediate silent catch-up refresh
  intersectionCb([{ isIntersecting: true, intersectionRatio: 1 }])
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCount, 2, 'returning to visible must trigger a catch-up refresh')

  // Subsequent 12s poll while visible runs normally
  intervalCb()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(fetchCount, 3, '12s polling must resume once visible')

  for (const c of cleanups) c()
})

const CHROME_PATH = resolveChrome()

test('Headless Chrome: Right Tool Sidebar P0 floating shell, zero backdrop-filter, L3 solid exemptions, drag handle, a11y fallbacks, and >=4.5:1 WCAG AA contrast', { skip: !CHROME_PATH }, async t => {
  const authQueueCss = extractPartnerAuthQueueCss()
  const upstreamMinimalCss = `
    :root, body {
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(245, 247, 251);
      --dsw-alias-bg-layer-2: rgb(235, 239, 246);
      --dsw-alias-bg-module-platform: rgb(245, 246, 247);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(71, 85, 105);
      --dsw-alias-label-tertiary: rgb(100, 116, 139);
      --dsw-alias-border-l1: rgba(15, 23, 42, 0.14);
      --dsw-alias-border-l2: rgba(15, 23, 42, 0.10);
      --dsw-alias-border-l3: rgba(15, 23, 42, 0.08);
      --dsw-alias-border-l4: rgba(15, 23, 42, 0.08);
      --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.06);
      --dsw-alias-state-business-primary: rgb(37, 99, 235);
      --dsw-alias-state-warn-primary: rgb(217, 119, 6);
      --dsw-alias-state-warn-tertiary: rgba(217, 119, 6, 0.14);
      --dsw-alias-state-error-primary: rgb(180, 35, 24);
      --dsw-radius-sm: 6px;
      --dsw-radius-panel: 18px;
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(29, 30, 34);
      --dsw-alias-bg-layer-2: rgb(35, 36, 40);
      --dsw-alias-bg-module-platform: rgb(43, 44, 49);
      --dsw-alias-label-primary: rgb(248, 250, 255);
      --dsw-alias-label-secondary: rgb(203, 213, 225);
      --dsw-alias-label-tertiary: rgb(148, 163, 184);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.08);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.08);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    }
    .PIRFFq_rightbarCol { background: var(--dsw-alias-bg-base); position: relative; }
    .hFJyKa_tabHost { background: var(--dsw-alias-bg-base); display: flex; flex-direction: column; }
    .hFJyKa_dockScrim { position: absolute; inset: 0; background: color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent); backdrop-filter: blur(6px); }
    .hFJyKa_float { position: fixed; width: 320px; height: 240px; border-radius: var(--dsw-radius-panel); background: var(--dsw-alias-bg-layer-2); }
    .PIRFFq_handle { position: absolute; top: 0; bottom: 0; width: 8px; }
    .SB_kFW_root { background: var(--dsw-alias-bg-base); }
    .SB_kFW_viewport { min-height: 80px; }
    .goh5Wq_screen { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); min-height: 80px; }
  `

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>${upstreamMinimalCss}</style>
<style>${sceneSidebarCss.replace(/\$\{[^}]+\}/g, '16')}</style>
<style>${partnerCss}</style>
<style>${settingsCss}</style>
<style>${authQueueCss}</style>
</head>
<body>
  <div data-slot="root">
    <div class="PIRFFq_frame">
      <div class="PIRFFq_centerCol">
        <div data-conversation-content data-kode-scene="aurora"></div>
      </div>
      <div class="PIRFFq_rightbarCol" data-rightbar-col>
        <div data-sidebar-right-panel="push" data-sidebar-right-open>
          <div data-dockkit-surface>
            <div class="hFJyKa_tabLayout">
              <div data-dockkit-host="dock" data-dockkit-column="0">
                <section id="dock-host" class="hFJyKa_tabHost hFJyKa_pane" data-dockkit-pane="p1" data-dockkit-column="0">
                  <div class="hFJyKa_tabHostHeader">
                    <div id="dock-strip" data-dockkit-strip="p1">Tabs</div>
                  </div>
                  <div id="dock-body" data-dockkit-pane-body="">
                    <div id="dock-scrim" class="hFJyKa_dockScrim" data-dockkit-dock-scrim></div>
                    <div id="browser-root" class="SB_kFW_root">
                      <section id="auth-queue" class="kode-browser-auth-queue">
                        <div id="auth-item" class="kode-browser-auth-item">Auth Item</div>
                      </section>
                      <div id="browser-viewport" class="SB_kFW_viewport">Web</div>
                    </div>
                    <div data-sidebar-terminal>
                      <div id="term-screen" class="goh5Wq_screen">Prompt</div>
                    </div>
                    <div class="kode-git-pane">
                      <span id="git-chip-head" class="kode-git-ref-chip is-head">HEAD</span>
                      <span id="git-chip-branch" class="kode-git-ref-chip is-branch">main</span>
                      <span id="git-chip-remote" class="kode-git-ref-chip is-remote">origin/main</span>
                      <span id="git-chip-tag" class="kode-git-ref-chip is-tag">tag: v1</span>
                      <span id="git-badge-M" class="kode-git-badge is-M">M</span>
                      <span id="git-badge-A" class="kode-git-badge is-A">A</span>
                      <span id="git-badge-D" class="kode-git-badge is-D">D</span>
                      <span id="git-badge-R" class="kode-git-badge is-R">R</span>
                      <span class="kode-git-stat"><span id="git-stat-add" class="is-add">+12</span><span id="git-stat-del" class="is-del">-4</span></span>
                      <span id="git-commit-hash" class="kode-git-commit-hash">331ba1f</span>
                      <section id="git-diff" class="kode-git-diff">
                        <pre id="git-diff-pre" class="kode-git-diff-pre"><span id="git-diff-add" class="kode-git-diff-line is-add">+added</span><span id="git-diff-del" class="kode-git-diff-line is-del">-removed</span><span id="git-diff-hunk" class="kode-git-diff-line is-hunk">@@ -1,2 +1,2 @@</span></pre>
                      </section>
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div id="rightbar-handle" class="PIRFFq_handle" data-side="rightbar" data-dragging></div>
      <div id="dock-float" class="hFJyKa_tabHost hFJyKa_float" data-dockkit-float="f1">Float</div>
    </div>
  </div>
  <div id="agy-term-frame" class="kode-agy-mcp-terminal-frame"><div id="agy-term" class="kode-agy-mcp-terminal"></div></div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ executable: CHROME_PATH, prefix: 'kode-right-sidebar-p0-' })
  t.after(() => chrome.close())

  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()
  const pageTarget = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl)
  assert.ok(pageTarget, 'headless Chrome must expose a page target')
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  t.after(() => ws.close())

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
  const evalJs = async expr => {
    const out = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    return out.result?.value
  }

  await send('Page.enable')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.setDocumentContent', { frameId: pageTarget.id, html })

  for (const mode of ['light', 'dark']) {
    await evalJs(mode === 'dark'
      ? "document.body.setAttribute('data-ds-dark-theme', '')"
      : "document.body.removeAttribute('data-ds-dark-theme')")

    const probe = await evalJs(`(() => {
      const cs = (id, pseudo) => getComputedStyle(document.getElementById(id), pseudo)
      const pick = id => {
        const s = cs(id)
        return {
          bg: s.backgroundColor,
          color: s.color,
          blur: s.backdropFilter,
          wblur: s.webkitBackdropFilter,
          radius: s.borderRadius,
          margin: s.margin,
          borderTopWidth: s.borderTopWidth,
          borderBottomWidth: s.borderBottomWidth,
        }
      }
      const handleAfter = cs('rightbar-handle', '::after')
      return {
        host: pick('dock-host'),
        strip: pick('dock-strip'),
        body: pick('dock-body'),
        scrim: pick('dock-scrim'),
        floatEl: pick('dock-float'),
        browserRoot: pick('browser-root'),
        browserViewport: pick('browser-viewport'),
        authQueue: pick('auth-queue'),
        authItem: pick('auth-item'),
        termScreen: pick('term-screen'),
        agyTerm: pick('agy-term'),
        agyTermFrame: pick('agy-term-frame'),
        gitDiff: pick('git-diff'),
        gitDiffPre: pick('git-diff-pre'),
        handleAfter: { width: handleAfter.width, bg: handleAfter.backgroundColor },
        gitChecks: [
          ['chip-head', 'git-chip-head'],
          ['chip-branch', 'git-chip-branch'],
          ['chip-remote', 'git-chip-remote'],
          ['chip-tag', 'git-chip-tag'],
          ['badge-M', 'git-badge-M'],
          ['badge-A', 'git-badge-A'],
          ['badge-D', 'git-badge-D'],
          ['badge-R', 'git-badge-R'],
          ['stat-add', 'git-stat-add'],
          ['stat-del', 'git-stat-del'],
          ['commit-hash', 'git-commit-hash'],
          ['diff-add', 'git-diff-add'],
          ['diff-del', 'git-diff-del'],
          ['diff-hunk', 'git-diff-hunk'],
        ].map(([label, id]) => ({ label, color: cs(id).color, bg: cs(id).backgroundColor })),
      }
    })()`)

    // Top 1: floating island geometry + zero backdrop-filter leak
    assert.equal(probe.host.margin, '8px 8px 8px 0px', `${mode}: docked host margin`)
    assert.equal(probe.host.radius, '16px', `${mode}: docked host border-radius`)
    assert.equal(probe.host.borderTopWidth, '1px', `${mode}: docked host 1px border`)
    assert.equal(probe.host.blur, 'none', `${mode}: docked host must have zero backdrop-filter`)
    assert.equal(probe.strip.blur, 'none', `${mode}: tab strip must have zero backdrop-filter`)
    assert.equal(probe.body.blur, 'none', `${mode}: pane body must have zero backdrop-filter`)
    assert.equal(probe.scrim.blur, 'none', `${mode}: dockScrim must have zero backdrop-filter in all scenes`)
    assert.equal(probe.floatEl.radius, '16px', `${mode}: [data-dockkit-float] must use 16px border-radius`)

    const stripColor = parseColor(probe.strip.bg)
    const bodyColor = parseColor(probe.body.bg)
    if (mode === 'light') {
      assert.ok(Math.abs(stripColor.a - 0.56) < 0.02, `light Option B strip alpha expected ~0.56, got ${stripColor.a}`)
      assert.ok(Math.abs(bodyColor.a - 0.78) < 0.02, `light Option B body alpha expected ~0.78, got ${bodyColor.a}`)
    } else {
      assert.ok(Math.abs(stripColor.a - 0.52) < 0.02, `dark Option B strip alpha expected ~0.52, got ${stripColor.a}`)
      assert.ok(Math.abs(bodyColor.a - 0.76) < 0.02, `dark Option B body alpha expected ~0.76, got ${bodyColor.a}`)
    }

    // Top 1: [data-side="rightbar"] 2px blue dragging highlight
    assert.equal(probe.handleAfter.width, '2px', `${mode}: rightbar drag handle highlight must be 2px`)
    const handleBg = parseColor(probe.handleAfter.bg)
    assert.ok(handleBg.b > 200 && handleBg.a >= 0.5, `${mode}: rightbar drag handle must be blue, got ${probe.handleAfter.bg}`)

    // Top 1 & Top 6: L3 solid high-contrast exemptions (browser viewport, terminal canvas, Git diff <pre>)
    assert.equal(parseColor(probe.browserViewport.bg).a, 1, `${mode}: browser viewport must stay L3 solid`)
    assert.equal(parseColor(probe.termScreen.bg).a, 1, `${mode}: sidebar terminal screen must stay L3 solid`)
    assert.equal(parseColor(probe.gitDiff.bg).a, 1, `${mode}: Git diff container must stay L3 solid`)
    assert.equal(parseColor(probe.gitDiffPre.bg).a, 1, `${mode}: Git diff <pre> must stay L3 solid`)
    assert.equal(probe.termScreen.bg, probe.agyTerm.bg, `${mode}: sidebar terminal and Agy MCP terminal must share --kode-term-bg`)
    assert.equal(probe.termScreen.bg, probe.agyTermFrame.bg, `${mode}: Agy MCP terminal frame must share --kode-term-bg`)
    assert.equal(probe.authQueue.blur, 'none', `${mode}: PartnerAuthQueue must have zero backdrop-filter`)
    assert.equal(probe.authQueue.borderBottomWidth, '1px', `${mode}: PartnerAuthQueue must have 1px border`)
    assert.equal(probe.authItem.borderTopWidth, '1px', `${mode}: PartnerAuthQueue item must have 1px border`)

    // Top 6: WCAG AA >= 4.5:1 across all Git semantic tokens & terminal canvas
    const termRatio = contrastRatio(parseColor(probe.termScreen.color), parseColor(probe.termScreen.bg))
    assert.ok(termRatio >= 4.5, `${mode}: terminal contrast ${termRatio.toFixed(2)} must be >= 4.5`)

    const baseBg = mode === 'light'
      ? compositeOver(bodyColor, { r: 238, g: 242, b: 248, a: 1 })
      : compositeOver(bodyColor, { r: 13, g: 21, b: 40, a: 1 })
    const diffBaseBg = parseColor(probe.gitDiffPre.bg)
    for (const item of probe.gitChecks) {
      const fg = parseColor(item.color)
      const bgLayer = parseColor(item.bg)
      const hostGround = item.label.startsWith('diff-') ? diffBaseBg : baseBg
      const effectiveBg = bgLayer.a > 0 ? compositeOver(bgLayer, hostGround) : hostGround
      const ratio = contrastRatio(fg, effectiveBg)
      assert.ok(ratio >= 4.5, `${mode} ${item.label}: contrast ${ratio.toFixed(2)} (< 4.5) fg=${item.color} bg=${item.bg}`)
    }
  }

  // Emulate prefers-reduced-transparency: reduce and prefers-contrast: more -> solid opaque fallbacks
  await evalJs("document.body.removeAttribute('data-ds-dark-theme')")
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-transparency', value: 'reduce' }] })
  const reduced = await evalJs(`(() => ({
    stripBg: getComputedStyle(document.getElementById('dock-strip')).backgroundColor,
    bodyBg: getComputedStyle(document.getElementById('dock-body')).backgroundColor,
    floatBg: getComputedStyle(document.getElementById('dock-float')).backgroundColor,
    floatBlur: getComputedStyle(document.getElementById('dock-float')).backdropFilter,
  }))()`)
  assert.equal(parseColor(reduced.stripBg).a, 1, 'reduced-transparency must make tab strip solid')
  assert.equal(parseColor(reduced.bodyBg).a, 1, 'reduced-transparency must make pane body solid')
  assert.equal(parseColor(reduced.floatBg).a, 1, 'reduced-transparency must make [data-dockkit-float] solid')
  assert.equal(reduced.floatBlur, 'none', 'reduced-transparency must disable [data-dockkit-float] blur')

  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-contrast', value: 'more' }] })
  const highContrast = await evalJs(`(() => ({
    stripBg: getComputedStyle(document.getElementById('dock-strip')).backgroundColor,
    bodyBg: getComputedStyle(document.getElementById('dock-body')).backgroundColor,
    floatBg: getComputedStyle(document.getElementById('dock-float')).backgroundColor,
    floatBorder: getComputedStyle(document.getElementById('dock-float')).borderTopWidth,
    floatBlur: getComputedStyle(document.getElementById('dock-float')).backdropFilter,
  }))()`)
  assert.equal(parseColor(highContrast.stripBg).a, 1, 'prefers-contrast must make tab strip solid')
  assert.equal(parseColor(highContrast.bodyBg).a, 1, 'prefers-contrast must make pane body solid')
  assert.equal(parseColor(highContrast.floatBg).a, 1, 'prefers-contrast must make [data-dockkit-float] solid')
  assert.equal(highContrast.floatBorder, '1px', 'prefers-contrast must enforce 1px border on [data-dockkit-float]')
  assert.equal(highContrast.floatBlur, 'none', 'prefers-contrast must disable [data-dockkit-float] blur')
})

test('Headless Chrome: Floating Right Sidebar zero wallpaper compression, 8px wallpaper outer gap, inner solid-black leak fix, and unclipped/unoccluded docked session panel across 1280x800, 1440x900 & 1920x1080', { skip: !CHROME_PATH, timeout: 60000 }, async t => {
  const syncFnSource = agentClientEntry.slice(
    agentClientEntry.indexOf('  function parseFloatingSidebarExpandedWidth('),
    agentClientEntry.indexOf("  return { inject: ['slots'"),
  )
  const html = `<!doctype html>
<html data-kode-platform="macos" data-kode-embed="">
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root, body {
    --dsw-alias-bg-base: rgb(255, 255, 255);
    --dsw-alias-bg-layer-1: rgb(245, 247, 251);
    --dsw-alias-bg-layer-2: rgb(235, 239, 246);
    --dsw-alias-bg-module-platform: rgb(245, 246, 247);
    --dsw-alias-label-primary: rgb(15, 17, 21);
    --dsw-alias-label-secondary: rgb(71, 85, 105);
    --dsw-alias-label-tertiary: rgb(100, 116, 139);
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.14);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.10);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.08);
    --dsw-alias-border-l4: rgba(15, 23, 42, 0.08);
    --dsw-radius-panel: 18px;
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, sans-serif;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: rgb(21, 21, 23);
    --dsw-alias-bg-layer-1: rgb(29, 30, 34);
    --dsw-alias-bg-layer-2: rgb(35, 36, 40);
    --dsw-alias-bg-module-platform: rgb(43, 44, 49);
    --dsw-alias-label-primary: rgb(248, 250, 255);
    --dsw-alias-label-secondary: rgb(203, 213, 225);
    --dsw-alias-label-tertiary: rgb(148, 163, 184);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.08);
  }
  #root, [data-slot="root"] { width: 100%; height: 100%; overflow: hidden; }
  /* Mirror upstream AppFrame.module.css + SidebarRight + FilesBody + Browser + TextPreview */
  .AppFrame_frame { position: relative; display: grid; grid-template-columns: 280px minmax(0, 1fr) 0px; grid-template-rows: minmax(0, 1fr); width: 100%; height: 100%; overflow: hidden; }
  .AppFrame_sidebarCol { grid-column: 1; grid-row: 1; min-width: 0; }
  .AppFrame_centerCol { grid-column: 2; grid-row: 1; min-width: 0; position: relative; display: flex; flex-direction: column; overflow: hidden; }
  .AppFrame_rightbarCol { grid-column: 3; grid-row: 1; min-width: 0; background: var(--dsw-alias-bg-base); position: relative; }
  .AppFrame_handle { position: absolute; top: 0; bottom: 0; width: 8px; right: 360px; z-index: 10; }
  [data-sidebar-right-panel="push"] { position: absolute; top: 0; right: 0; bottom: 0; width: 360px; height: 100%; display: flex; flex-direction: column; transform: translateX(0); }
  [data-sidebar-right-panel="push"]:not([data-sidebar-right-open]) { width: 0; overflow: hidden; pointer-events: none; }
  [data-dockkit-surface], .hFJyKa_tabLayout, [data-dockkit-host="dock"] { width: 100%; height: 100%; display: flex; flex-direction: column; }
  .hFJyKa_tabHost { flex: 1; min-height: 0; display: flex; flex-direction: column; background: var(--dsw-alias-bg-base); }
  .hFJyKa_tabHostHeader { height: 36px; flex: none; }
  [data-dockkit-strip] { height: 36px; display: flex; align-items: center; padding: 0 10px; }
  [data-dockkit-pane-body] { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 6px; padding: 8px; }
  .FilesBody_navigator.FilesBody_push { background: var(--dsw-alias-bg-base); padding: 6px; }
  .SB_kFW_root { background: var(--dsw-alias-bg-base); }
  .SB_kFW_toolbar { background: var(--dsw-alias-bg-base); height: 28px; }
  .SB_kFW_viewport { background: var(--dsw-alias-bg-base); height: 36px; }
  .TextPreview_header, .TextPreview_changed { background: var(--dsw-alias-bg-base); height: 24px; }
  .TextPreview_preview pre { background: var(--dsw-alias-bg-base); margin: 0; height: 24px; }
  .goh5Wq_screen { background: var(--dsw-alias-bg-base); height: 32px; }
  [data-phase] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
  [data-conversation-content] { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
  .kode-scene-video { position: absolute; inset: 0; z-index: 0; background: rgb(14, 165, 233); }
  [data-conversation-scroll] {
    position: relative; z-index: 1; flex: 1; min-height: 0; overflow-y: auto;
    display: flex; flex-direction: column;
    --dsh-conversation-viewport-height: 800px; --dsh-composer-height: 152px;
  }
  .ConvRoot_viewArea { position: relative; flex: 1 0 auto; min-height: auto; display: flex; flex-direction: column; }
  [data-chat-aside] { position: sticky; top: 0; height: 0; z-index: 14; }
  aside[data-session-panel="docked"] {
    position: absolute; top: 0; right: 16px; width: 280px; height: 460px;
    padding: 12px; display: flex; flex-direction: column; justify-content: space-between;
  }
  .EvIC1a_frame { flex: 1 0 auto; display: flex; flex-direction: column; }
  .EvIC1a_root { flex: 1 0 auto; min-height: 1600px; padding: 16px 40px; }
  [data-composer-seat] { position: sticky; bottom: 0; margin-top: auto; z-index: 9; flex: none; height: 152px; padding: 12px 48px; }
  [data-composer-card] { width: 100%; max-width: 680px; height: 108px; margin: 0 auto; border-radius: 24px; }
  ${sceneSidebarCss.replace(/\$\{[^}]+\}/g, '16')}
  ${partnerCss}
</style>
</head>
<body data-ds-dark-theme="" data-kode-scene-motion="">
  <div id="root"><div data-slot="root">
    <div id="frame" class="AppFrame_frame" data-rightbar-collapsed="" style="grid-template-columns: 280px minmax(0, 1fr) 0px">
      <div id="sidebar-col" class="AppFrame_sidebarCol"></div>
      <div id="center-col" class="AppFrame_centerCol">
        <div data-phase="active" data-kode-topbar="partner">
          <header id="partner-header" data-window-drag="">
            <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
              <div class="kode-pg-island kode-pg-left">小奏</div>
              <div class="kode-pg-drag-spacer"></div>
              <div class="kode-pg-right-wrap"><div class="kode-pg-island kode-pg-tools">⋯</div></div>
            </div>
          </header>
          <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora" data-kode-scene-motion="">
            <div id="scene-video" class="kode-scene-video" data-scene-mode="motion"><canvas id="wall-canvas" width="1920" height="1080" style="width:100%;height:100%;display:block"></canvas></div>
            <div id="scroller" data-conversation-scroll="">
              <div id="view-area" class="ConvRoot_viewArea">
                <div id="chat-aside" data-chat-aside="">
                  <aside id="docked-panel" data-session-panel="docked">
                    <div id="panel-top-probe">资料卡顶部</div>
                    <div id="panel-mid-probe">资料卡中部</div>
                    <div id="panel-bottom-probe" style="height:28px;background:rgb(16,185,129);border-radius:6px">资料卡底部</div>
                  </aside>
                </div>
                <div class="EvIC1a_frame">
                  <div id="chat-root" class="EvIC1a_root">对话流正文</div>
                </div>
              </div>
              <div id="composer-seat" data-composer-seat=""><div id="composer-card" data-composer-card=""></div></div>
            </div>
          </div>
        </div>
      </div>
      <div id="rightbar-col" class="AppFrame_rightbarCol">
        <div id="rightbar-panel" data-sidebar-right-panel="push">
          <div data-dockkit-surface="">
            <div class="hFJyKa_tabLayout">
              <div data-dockkit-host="dock" data-dockkit-column="0">
                <section id="rb-pane" class="hFJyKa_tabHost hFJyKa_pane" data-dockkit-pane="p1" data-dockkit-column="0">
                  <div class="hFJyKa_tabHostHeader"><div id="rb-strip" data-dockkit-strip="p1">Files · Browser</div></div>
                  <div id="rb-body" data-dockkit-pane-body="">
                    <div id="file-nav" class="FilesBody_navigator FilesBody_push">FileNavigator</div>
                    <div id="br-root" class="SB_kFW_root">
                      <div id="br-toolbar" class="SB_kFW_toolbar">Toolbar</div>
                      <div id="br-viewport" class="SB_kFW_viewport">Browser L3</div>
                    </div>
                    <div class="TextPreview_preview">
                      <div id="tp-header" class="TextPreview_header">Preview Header</div>
                      <div id="tp-changed" class="TextPreview_changed">Changed Bar</div>
                      <pre id="tp-pre">const solid = true</pre>
                    </div>
                    <div data-sidebar-terminal=""><div id="rb-term" class="goh5Wq_screen">Terminal L3</div></div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        </div>
      </div>
      <div id="rightbar-handle" class="AppFrame_handle" data-side="rightbar"></div>
    </div>
  </div></div>
  <script>
    ${syncFnSource}
    const createGlassBackdrop = ${createGlassBackdrop.toString()};
    const wall = document.getElementById('wall-canvas');
    const wctx = wall.getContext('2d');
    wctx.fillStyle = '#0ea5e9';
    wctx.fillRect(0, 0, 1920, 1080);
    installFloatingSidebarWidthSync({ effect(fn) { return fn() } });
    const gb = createGlassBackdrop();
    window.__ctrl = gb.createController({ root: document.getElementById('conv') });
    window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
    window.__captureWall = () => window.__ctrl.captureFromSource(wall);
    window.__setRightbar = open => {
      const frame = document.getElementById('frame');
      const panel = document.getElementById('rightbar-panel');
      if (open) {
        frame.removeAttribute('data-rightbar-collapsed');
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr) 360px';
        panel.setAttribute('data-sidebar-right-open', '');
      } else {
        frame.setAttribute('data-rightbar-collapsed', '');
        frame.style.gridTemplateColumns = '280px minmax(0, 1fr) 0px';
        panel.removeAttribute('data-sidebar-right-open');
      }
      document.body.offsetHeight;
    };
  </script>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ executable: CHROME_PATH, prefix: 'kode-floating-rightbar-reg-' })
  t.after(() => chrome.close())
  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()
  const pageTarget = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl)
  assert.ok(pageTarget)
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  t.after(() => ws.close())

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
  const evalJs = async expr => {
    const out = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    return out.result?.value
  }
  const flush = () => evalJs('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')

  await send('Page.enable')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.setDocumentContent', { frameId: pageTarget.id, html })
  await flush()

  for (const [vw, vh] of [[1280, 800], [1440, 900], [1920, 1080]]) {
    const tag = `${vw}x${vh}`
    await send('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false })
    await evalJs(`(() => {
      document.getElementById('scroller').style.setProperty('--dsh-conversation-viewport-height', '${vh}px');
      window.__setRightbar(false);
    })()`)
    await flush()
    await evalJs('window.__captureWall()')
    await flush()

    const measure = () => evalJs(`(() => {
      const r = id => {
        const b = document.getElementById(id).getBoundingClientRect();
        return { left: +b.left.toFixed(1), top: +b.top.toFixed(1), right: +b.right.toFixed(1), bottom: +b.bottom.toFixed(1), width: +b.width.toFixed(1), height: +b.height.toFixed(1) };
      };
      const cs = id => getComputedStyle(document.getElementById(id));
      const frame = document.getElementById('frame');
      const panel = document.getElementById('docked-panel');
      const pr = panel.getBoundingClientRect();
      const hitAt = (x, y) => {
        const el = document.elementFromPoint(x, y);
        return Boolean(el && (el === panel || panel.contains(el)));
      };
      return {
        conv: r('conv'),
        video: r('scene-video'),
        rbPane: r('rb-pane'),
        panel: r('docked-panel'),
        panelBottomProbe: r('panel-bottom-probe'),
        headerRight: cs('partner-header').right,
        scrollerMarginEnd: cs('scroller').marginInlineEnd,
        rightInsetVar: frame.style.getPropertyValue('--kode-float-right-inset'),
        gpVw: document.body.style.getPropertyValue('--kode-gp-vw'),
        gpVh: document.body.style.getPropertyValue('--kode-gp-vh'),
        handleZ: Number(cs('rightbar-handle').zIndex),
        rbColPos: cs('rightbar-col').position,
        viewAreaMask: cs('view-area').maskImage,
        chatRootMask: cs('chat-root').maskImage,
        fileNavBg: cs('file-nav').backgroundColor,
        brRootBg: cs('br-root').backgroundColor,
        brToolbarBg: cs('br-toolbar').backgroundColor,
        brViewportBg: cs('br-viewport').backgroundColor,
        tpHeaderBg: cs('tp-header').backgroundColor,
        tpChangedBg: cs('tp-changed').backgroundColor,
        tpPreBg: cs('tp-pre').backgroundColor,
        rbTermBg: cs('rb-term').backgroundColor,
        panelHits: {
          top: hitAt(pr.left + pr.width / 2, pr.top + 16),
          mid: hitAt(pr.left + pr.width / 2, pr.top + pr.height / 2),
          bottom: hitAt(pr.left + pr.width / 2, pr.bottom - 16),
        },
      };
    })()`)

    const closed = await measure()
    assert.equal(closed.conv.width, vw, `${tag} closed: conv fills full viewport width`)
    assert.equal(closed.video.width, vw, `${tag} closed: .kode-scene-video fills full viewport width`)
    assert.equal(closed.rightInsetVar, '0px', `${tag} closed: --kode-float-right-inset === 0px`)

    // Open rightbar -> wallpaper & conv MUST NOT shift or scale by even 0.5px!
    await evalJs('window.__setRightbar(true)')
    await flush()
    const opened = await measure()

    assert.deepEqual(opened.conv, closed.conv, `${tag}: [data-conversation-content] has 0px shift/scale when opening floating rightbar`)
    assert.deepEqual(opened.video, closed.video, `${tag}: .kode-scene-video has 0px shift/scale when opening floating rightbar`)
    assert.equal(opened.gpVw, closed.gpVw, `${tag}: --kode-gp-vw stays stationary (${opened.gpVw})`)
    assert.equal(opened.gpVh, closed.gpVh, `${tag}: --kode-gp-vh stays stationary (${opened.gpVh})`)
    assert.equal(opened.rbColPos, 'absolute', `${tag}: _rightbarCol detaches from Grid push flow via position:absolute`)
    assert.ok(opened.rbPane.left >= vw - 365 && opened.rbPane.right <= vw - 6 && opened.rbPane.width >= 340, `${tag}: floating rightbar renders inside viewport with 8px right outer gap (rbPane=${JSON.stringify(opened.rbPane)})`)
    assert.ok(opened.handleZ >= 35, `${tag}: [data-side="rightbar"] drag handle sits at z-index >= 35 (got ${opened.handleZ})`)
    assert.equal(opened.rightInsetVar, 'calc(360px + 8px)', `${tag}: --kode-float-right-inset exports calc(360px + 8px)`)
    assert.equal(opened.headerRight, '368px', `${tag}: partner topbar right respects --kode-float-right-inset`)
    assert.equal(opened.scrollerMarginEnd, '370px', `${tag}: [data-conversation-scroll] margin-inline-end clears rightbar (368 + 2)`)

    // Inner solid-black leak fix vs L3 solid exemptions
    assert.equal(parseColor(opened.fileNavBg).a, 0, `${tag}: FileNavigator _push is transparent (no solid-black leak)`)
    assert.equal(parseColor(opened.brRootBg).a, 0, `${tag}: Browser outer root is transparent`)
    assert.equal(parseColor(opened.brToolbarBg).a, 0, `${tag}: Browser toolbar is transparent`)
    assert.equal(parseColor(opened.tpHeaderBg).a, 0, `${tag}: TextPreview header is transparent`)
    assert.equal(parseColor(opened.tpChangedBg).a, 0, `${tag}: TextPreview changedBar is transparent`)
    assert.equal(parseColor(opened.brViewportBg).a, 1, `${tag}: Browser viewport stays L3 100% solid`)
    assert.equal(parseColor(opened.tpPreBg).a, 1, `${tag}: TextPreview <pre> stays L3 100% solid`)
    assert.equal(parseColor(opened.rbTermBg).a, 1, `${tag}: Terminal screen stays L3 100% solid`)

    // Docked session panel: unoccluded by rightbar, unclipped by bottom mask, hits cleanly across top/mid/bottom, and stays at y=66 across scrollTop=0 & 300!
    assert.equal(opened.viewAreaMask, 'none', `${tag}: .viewArea wrapper stays unmasked so [data-chat-aside] is never clipped`)
    assert.match(opened.chatRootMask, /linear-gradient\(/, `${tag}: only .EvIC1a_root chat flow carries bottom prose mask`)
    assert.ok(opened.panel.right <= opened.rbPane.left + 0.5, `${tag}: docked session panel (${opened.panel.right}) stays strictly left of floating rightbar (${opened.rbPane.left})`)
    assert.deepEqual(opened.panelHits, { top: true, mid: true, bottom: true }, `${tag}: docked session panel passes elementFromPoint hit-test at top, mid & bottom`)
    assert.equal(Math.round(opened.panel.top), 66, `${tag}: docked session panel anchors cleanly at y=66px at scrollTop=0`)

    // Capture PNG and verify (a) 8px outer gap around rightbar shows the exact wallpaper pixel (matching open wallpaper canvas, NOT dead solid rgb(21,21,23)), and (b) session panel bottom green probe is 100% unclipped!
    const { data: pngB64 } = await send('Page.captureScreenshot', { format: 'png' })
    const png = decodePng(Buffer.from(pngB64, 'base64'))
    const openWallPx = png.pixel(300, Math.round(vh / 2))
    assert.ok(openWallPx.b - openWallPx.r >= 25, `${tag}: open wallpaper pixel carries blue #0ea5e9 tint (got ${JSON.stringify(openWallPx)})`)
    for (const [gapName, gx, gy] of [
      ['rightGap', vw - 3, Math.round(vh / 2)],
      ['topGap', Math.round(opened.rbPane.left + opened.rbPane.width / 2), 3],
      ['bottomGap', Math.round(opened.rbPane.left + opened.rbPane.width / 2), vh - 3],
    ]) {
      const px = png.pixel(gx, gy)
      const diff = Math.max(Math.abs(px.r - openWallPx.r), Math.abs(px.g - openWallPx.g), Math.abs(px.b - openWallPx.b))
      assert.ok(
        diff <= 16 && px.b - px.r >= 25,
        `${tag} ${gapName} (${gx},${gy}): 8px outer gap shows wallpaper hue (${JSON.stringify(openWallPx)}, plus soft floating shadow) instead of dead rgb(21,21,23) (got ${JSON.stringify(px)}, diff=${diff})`,
      )
    }
    const probePx = png.pixel(
      opened.panelBottomProbe.left + opened.panelBottomProbe.width / 2,
      opened.panelBottomProbe.top + opened.panelBottomProbe.height / 2,
    )
    assert.ok(
      probePx.g > 160 && probePx.r < 40,
      `${tag}: docked session panel bottom probe renders 100% unclipped in motion mode (got ${JSON.stringify(probePx)})`,
    )

    // Scroll to scrollTop=300 AND test still-video mode: panel stays pinned at y=66px & unclipped!
    await evalJs(`(() => {
      document.getElementById('scroller').scrollTop = 300;
      document.body.removeAttribute('data-kode-scene-motion');
      document.getElementById('conv').removeAttribute('data-kode-scene-motion');
      document.getElementById('scene-video').setAttribute('data-scene-mode', 'still');
      document.body.offsetHeight;
    })()`)
    await flush()
    const stillScrolled = await measure()
    assert.equal(Math.round(stillScrolled.panel.top), 66, `${tag} still-video @scrollTop=300: docked session panel stays cleanly at y=66px (never slides into topbar mask)`)
    assert.equal(stillScrolled.viewAreaMask, 'none', `${tag} still-video: .viewArea remains unmasked`)
    assert.match(stillScrolled.chatRootMask, /linear-gradient\(/, `${tag} still-video: .EvIC1a_root carries bottom prose mask`)
    assert.deepEqual(stillScrolled.panelHits, { top: true, mid: true, bottom: true }, `${tag} still-video @scrollTop=300: docked session panel passes hit-test top/mid/bottom`)

    // Restore motion mode for next viewport iteration
    await evalJs(`(() => {
      document.getElementById('scroller').scrollTop = 0;
      document.body.setAttribute('data-kode-scene-motion', '');
      document.getElementById('conv').setAttribute('data-kode-scene-motion', '');
      document.getElementById('scene-video').setAttribute('data-scene-mode', 'motion');
    })()`)
  }
})

test('PR 5 Rightbar shared UI primitives: GitChangesSidebar, GoalSidebar, KodeGoalStrip, AgyMcpTerminal, BrowserBody & PartnerAuthQueue contracts', async () => {
  const [uiPrimitivesSrc, uiPrimitivesCss, goalSrc, stylesJsSrc, sharedConvSrc] = await Promise.all([
    readText('../src/agent-client/ui-primitives.js'),
    readText('../src/agent-client/styles-ui-primitives.css'),
    readText('../src/agent-client/goal.js'),
    readText('../src/agent-client/styles.js'),
    readText('../src/agent-client/shared-conversation.js'),
  ])

  assert.ok(!builtAgentClient.includes('#0a84ff'), 'built agent-client.js must contain zero hardcoded #0a84ff')
  assert.ok(!stylesJsSrc.includes('#0a84ff'), 'styles.js must contain zero hardcoded #0a84ff')
  assert.ok(uiPrimitivesCss.includes('.kode-ui-tag.kode-ui-tag--xs'), 'styles-ui-primitives.css ships xs tag')
  assert.ok(browserClientBundle.includes('"$$typeof"'), 'packages/browser/client.js must preserve "$$typeof" verbatim')
  assert.ok(!browserClientBundle.includes('"$typeof"'), 'packages/browser/client.js must not corrupt "$$typeof" into "$typeof"')

  // BrowserBody toolbar Tooltips & address focus/radius tokens
  for (const label of ['t("back")', 't("forward")', 't("reload")', 't("go")', 't("external")', 't(sandboxed ? "sandbox.disable" : "sandbox.enable")']) {
    assert.ok(browserClientBundle.includes(`tip(${label}`), `packages/browser/client.js must wrap ${label} toolbar button in Tooltip`)
  }
  assert.match(browserClientBundle, /\.SB_kFW_address:focus,\.SB_kFW_address:focus-visible\{outline:var\(--dsw-focus-ring-width,2px\) solid var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary\)\)/)
  assert.match(browserClientBundle, /\.SB_kFW_tool:focus-visible\{outline:var\(--dsw-focus-ring-width,2px\) solid var\(--dsw-focus-ring-color,var\(--dsw-alias-state-business-primary\)\)/)
  assert.ok(!partnerAuthQueueSrc.includes(", '×')"), 'PartnerAuthQueue dismiss button must use icon glyph instead of raw × text')
  assert.match(partnerAuthQueueSrc, /primitives\?\.Tag/)
  assert.match(partnerAuthQueueSrc, /primitives\?\.Tooltip/)
  assert.match(partnerAuthQueueSrc, /primitives\?\.IconCloseOutlineRegular/)

  // Mirror real React elements: every vnode carries $$typeof = Symbol.for('react.element'),
  // and passing an already-created React element as `type` to h() throws just like real React.
  const REACT_ELEMENT = Symbol.for('react.element')
  const h = (type, props, ...children) => {
    if (type && typeof type === 'object' && type.$$typeof === REACT_ELEMENT) {
      throw new TypeError('Invalid React element type: received a React element instead of a component')
    }
    return {
      $$typeof: REACT_ELEMENT,
      type,
      props: props ?? {},
      children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
    }
  }
  const ReactMock = { Fragment: Symbol.for('react.fragment'), useCallback: fn => fn, useLayoutEffect: () => {} }
  const expand = node => {
    if (node == null || typeof node === 'boolean') return null
    if (typeof node === 'string' || typeof node === 'number') return node
    if (Array.isArray(node)) return node.map(expand).filter(Boolean)
    if (node.type === ReactMock.Fragment) return (node.children ?? []).map(expand).filter(Boolean)
    if (typeof node.type === 'function') {
      const ch = node.children?.length === 1 ? node.children[0] : (node.children?.length ? node.children : undefined)
      return expand(node.type({ ...(node.props ?? {}), ...(ch !== undefined ? { children: ch } : {}) }))
    }
    return {
      ...node,
      children: (node.children ?? []).flatMap(c => {
        const res = expand(c)
        return Array.isArray(res) ? res : (res != null ? [res] : [])
      }),
    }
  }
  const findAll = (node, pred, out = []) => {
    if (node == null || typeof node !== 'object') return out
    if (Array.isArray(node)) { node.forEach(c => findAll(c, pred, out)); return out }
    if (pred(node)) out.push(node)
    for (const c of node.children ?? []) findAll(c, pred, out)
    return out
  }
  const mockIcon = name => function MockIcon(props) { return h('svg', { 'data-icon': name, ...props }) }
  const DshButton = ({ variant = 'ghost', size = 'md', className, children, ...rest }) => h('button', {
    'data-dsh': 'Button', 'data-variant': variant, 'data-size': size, className, ...rest,
  }, children)
  const DshTooltip = ({ label, side, portal, disabled, children }) => h('span', {
    'data-dsh': 'Tooltip', 'data-label': label, 'data-side': side, 'data-portal': portal ? 'true' : undefined, 'data-disabled': disabled ? 'true' : undefined,
  }, children)
  const DshSegmented = ({ id, label, value, options, className, onChange }) => h('div', {
    'data-dsh': 'SegmentedControl', id, role: 'tablist', 'aria-label': label, 'data-value': value, className,
  }, ...(options ?? []).map(opt => h('button', {
    key: opt.value, type: 'button', role: 'tab', 'aria-selected': opt.value === value, onClick: () => onChange?.(opt.value),
  }, opt.label)))
  const DshInput = ({ icon, className, ...rest }) => h('span', { 'data-dsh': 'Input', className }, icon, h('input', rest))
  const KodeSearchInput = ({ size, value, placeholder, onChange }) => h('span', {
    className: `kode-search-input${size === 'sm' ? ' is-sm' : ''}`, 'data-size': size,
  }, h(DshInput, { type: 'search', value, placeholder, onChange: e => onChange?.(e.target.value) }))
  const Modal = ({ title, description, className, footer, children }) => h('div', { className, 'data-title': title, 'data-description': description }, children, footer)

  const buildUi = new Function(
    'React', 'h', 'Button', 'Tooltip', 'SegmentedControl', 'Pill', 'Tag', 'Input', 'kodeDshPrimitives', 'kodeT',
    'IconCheckCircleOutlineRegular', 'IconCheckOutlineRegular', 'IconInfoOutlineRegular', 'IconWarningOutlineRegular', 'IconLoadingOutlineRegular',
    `${uiPrimitivesSrc}\nreturn kodeSharedUiPrimitives`,
  )
  const prims = buildUi(
    ReactMock, h, DshButton, DshTooltip, DshSegmented, null, null, DshInput,
    { SegmentedControl: DshSegmented, Input: DshInput }, s => s,
    mockIcon('check-circle'), mockIcon('check'), mockIcon('info'), mockIcon('warning'), mockIcon('loading'),
  )
  const iconButtonCalls = []
  const CheckedKodeIconButton = props => {
    iconButtonCalls.push({ label: props.label, icon: props.icon })
    assert.notEqual(props.icon?.$$typeof, REACT_ELEMENT, `KodeIconButton(${props.label}) must receive a component, not a React element`)
    assert.equal(typeof props.icon, 'function', `KodeIconButton(${props.label}) icon must be a component function`)
    return prims.KodeIconButton(props)
  }

  // 1. GitChangesSidebar + GitDiffView + GitTreeSection
  const gitStates = [
    {
      git: { branch: 'feat/pr5', kind: 'worktree', ahead: 2, behind: 1 },
      staged: [{ scope: 'staged', path: 'src/a.js', status: 'M', added: 3, removed: 1 }],
      unstaged: [{ scope: 'unstaged', path: 'src/b.js', status: 'M', added: 1, removed: 0 }],
      untracked: [{ scope: 'untracked', path: 'src/c.js', status: 'U', added: 0, removed: 0 }],
      commits: [{ hash: 'abcdef123456', shortHash: 'abcdef1', subject: 'feat: unify', author: 'dev', relativeTime: '1m', parents: [], decorations: ['HEAD', 'main', 'origin/main', 'tag: v1'] }],
      hasMoreCommits: true,
    },
    false, false, '', false, 'sample error', '', 'graph', 'tree', new Set(), 'working', {}, null,
    { scope: 'staged', path: 'src/a.js' }, { loading: false, data: { diff: '@@ -1 +1 @@\n+ok', truncated: true }, error: '' }, 0,
  ]
  let gitStateIdx = 0
  let gitTreeStateIdx = 0
  const gitTreeStates = [true, '', true, 'unstaged:src/b.js']
  const buildGitAll = new Function(
    'React', 'h', 'useRef', 'useState', 'useEffect', 'useCallback', 'useMemo', 'useSyncExternalStore',
    'transport', 'fetchHost', 'parseHostJson', 'kodeT', 'Failure', 'Button', 'KodeSearchInput',
    'KodeTag', 'KodeSegmentedChoice', 'KodeInlineAlert', 'KodeInlineConfirm', 'KodeIconButton', 'KodeEmptyState',
    'IconBranchOutlineRegular', 'IconSearchOutlineRegular', 'IconChevronRightOutlineRegular', 'IconChevronDownOutlineRegular',
    'IconFolderCloseRegular', 'IconChecklistOutlineRegular', 'IconRefreshOutlineRegular', 'IconLoadingOutlineRegular',
    'IconPlusOutlineRegular', 'IconCloseOutlineRegular', 'IconTrashOutlineRegular',
    'window', 'document', 'IntersectionObserver', 'setInterval', 'clearInterval',
    `${gitChangesSrc}\nreturn { GitChangesSidebar, GitTreeSection, GitDiffView }`,
  )
  const gitKit = buildGitAll(
    ReactMock, h, init => ({ current: init }),
    init => {
      if (gitStateIdx < gitStates.length) return [gitStates[gitStateIdx++], () => {}]
      if (gitTreeStateIdx < gitTreeStates.length) return [gitTreeStates[gitTreeStateIdx++], () => {}]
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    () => {}, fn => fn, fn => fn(), (_s, g) => g(),
    { current: 'local', subscribe: () => () => {} }, async () => ({ ok: true }), async () => ({}), s => s, () => null,
    DshButton, KodeSearchInput,
    prims.KodeTag, prims.KodeSegmentedChoice, prims.KodeInlineAlert, prims.KodeInlineConfirm, CheckedKodeIconButton, prims.KodeEmptyState,
    mockIcon('branch'), mockIcon('search'), mockIcon('chevron-right'), mockIcon('chevron-down'),
    mockIcon('folder'), mockIcon('checklist'), mockIcon('refresh'), mockIcon('loading'),
    mockIcon('plus'), mockIcon('close'), mockIcon('trash'),
    { addEventListener() {}, removeEventListener() {} },
    { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    class { observe() {} disconnect() {} }, () => 1, () => {},
  )
  const gitTree = expand(h(gitKit.GitChangesSidebar, { sessionId: 's1', sessions: null }))
  assert.ok(findAll(gitTree, n => n.props?.['data-dsh'] === 'SegmentedControl' && String(n.props?.className).includes('kode-ui-segmented--sm')).length === 1, 'Git header uses KodeSegmentedChoice(size=sm)')
  assert.ok(findAll(gitTree, n => String(n.props?.className).includes('kode-search-input is-sm')).length === 1, 'Git search uses KodeSearchInput(size=sm)')
  assert.ok(findAll(gitTree, n => String(n.props?.className).includes('kode-ui-icon-btn--xs')).length >= 6, 'Git icon actions use KodeIconButton(size=xs)')
  assert.ok(findAll(gitTree, n => String(n.props?.className).includes('kode-ui-tag--xs')).length >= 8, 'Git badges unify onto KodeTag(size=xs)')
  assert.ok(findAll(gitTree, n => String(n.props?.className).includes('kode-ui-alert')).length >= 2, 'Git errors/notices use KodeInlineAlert')
  assert.ok(findAll(gitTree, n => String(n.props?.className).includes('kode-ui-confirm--compact')).length === 1, 'Git discard confirm uses KodeInlineConfirm(compact)')
  const rawGlyphBtns = findAll(gitTree, n => n.type === 'button' && ['↻', '×', '树', '列', '↩'].includes((n.children ?? []).join('').trim()))
  assert.equal(rawGlyphBtns.length, 0, 'Git sidebar must not render raw character buttons ↻/×/树/列/↩')

  // Also render GitChangesSidebar with loading=true to verify refresh loading icon is a component function (never a React element)
  gitStateIdx = 0
  gitStates[1] = true
  gitTreeStateIdx = 0
  const gitLoadingTree = expand(h(gitKit.GitChangesSidebar, { sessionId: 's1', sessions: null }))
  assert.ok(findAll(gitLoadingTree, n => n.props?.['data-icon'] === 'loading').length >= 1, 'Git refresh loading icon renders cleanly via component function')

  // 2. GoalSidebar & KodeGoalStrip
  const buildGoal = new Function(
    'React', 'h', 'useState', 'useEffect', 'useCallback', 'useMemo', 'useSyncExternalStore',
    'transport', 'hubCall', 'Button', 'Failure',
    'KodeTag', 'KodeEmptyState', 'KodeInlineAlert', 'KodeIconButton',
    'IconGoalOutlineRegular', 'IconPauseOutlineRegular', 'IconPlayOutlineRegular', 'IconCloseOutlineRegular', 'IconEditOutlineRegular',
    `${goalSrc}\nreturn { GoalSidebar, KodeGoalStrip }`,
  )
  let mockGoal = null
  const goalKit = buildGoal(
    ReactMock, h, init => [init, () => {}], () => {}, fn => fn, fn => fn(), (_s, g) => g(),
    { current: 'local' }, async () => ({}), DshButton, () => null,
    prims.KodeTag, prims.KodeEmptyState, prims.KodeInlineAlert, CheckedKodeIconButton,
    mockIcon('goal'), mockIcon('pause'), mockIcon('play'), mockIcon('close'), mockIcon('edit'),
  )
  const sessionsMock = { binding: () => ({ session: { projections: { faceOf: () => ({ subscribe: () => () => {}, getSnapshot: () => mockGoal }) } } }) }
  const emptyGoalTree = expand(h(goalKit.GoalSidebar, { sessionId: 's1', sessions: sessionsMock }))
  assert.ok(findAll(emptyGoalTree, n => String(n.props?.className).includes('kode-ui-empty--compact')).length === 1, 'GoalSidebar empty state uses KodeEmptyState')
  mockGoal = { objective: 'Ship PR 5', status: 'active', revision: 1 }
  const activeGoalTree = expand(h(goalKit.GoalSidebar, { sessionId: 's1', sessions: sessionsMock }))
  assert.ok(findAll(activeGoalTree, n => String(n.props?.className).includes('kode-ui-tag--info')).length === 1, 'GoalSidebar status uses KodeTag')
  const stripTree = expand(h(goalKit.KodeGoalStrip, { sessionId: 's1', goal: mockGoal }))
  assert.equal(findAll(stripTree, n => n.type === 'button' && String(n.props?.className).includes('kode-ui-icon-btn')).length, 3, 'KodeGoalStrip actions use KodeIconButton')

  // 2b. ConversationDirectoryPreview parent button passes a component function to KodeIconButton (never a React element)
  const dirSlice = sharedConvSrc.slice(
    sharedConvSrc.indexOf('  function ConversationDirectoryPreview('),
    sharedConvSrc.indexOf('  function ConversationFilePreview('),
  )
  const dirStates = [false, { atRoot: false, entries: [{ name: 'a.js', kind: 'file', size: 12 }] }, false]
  let dirStateIdx = 0
  const buildDirPreview = new Function(
    'React', 'h', 'useState', 'useEffect', 'fetchHost', 'workspaceFileUrl', 'openConversationPreview',
    'previewReferenceAction', 'downloadWorkspaceFile', 'previewMediaTrigger', 'IconFolderCloseRegular',
    'formatPreviewSize', 'Failure', 'Button', 'Checkbox', 'KodeIconButton', 'KodeInlineAlert', 'KodeEmptyState',
    'navigator', 'window', 'kodeT',
    `${dirSlice}\nreturn ConversationDirectoryPreview`,
  )
  const DirPreview = buildDirPreview(
    ReactMock, h, init => [dirStateIdx < dirStates.length ? dirStates[dirStateIdx++] : init, () => {}], () => {},
    () => new Promise(() => {}), () => '/api/kode/fs/list', () => {}, () => () => {}, () => {}, () => ({}),
    mockIcon('folder'), s => `${s} B`, () => null, DshButton, null, CheckedKodeIconButton, prims.KodeInlineAlert, prims.KodeEmptyState,
    { clipboard: { writeText: async () => {} } }, {}, s => s,
  )
  const dirTree = expand(h(DirPreview, { file: { path: '/workspace/sub', sessionId: 's1', host: 'local', trail: ['/workspace'] } }))
  assert.ok(findAll(dirTree, n => n.type === 'button' && String(n.props?.className).includes('kode-preview-up')).length === 1, 'ConversationDirectoryPreview renders parent KodeIconButton cleanly without React element crash')
  assert.ok(iconButtonCalls.some(c => c.label === '上一级'), 'CheckedKodeIconButton verified parent button icon is a component function')

  // 3. AgyMcpTerminal
  const buildAgy = new Function(
    'h', 'useRef', 'useState', 'useEffect', 'Modal', 'Button', 'LoadingStatus', 'Failure',
    'KodeTag', 'KodeInlineAlert', 'transport', 'hubCall', 'document', 'window', 'getComputedStyle',
    `${agyMcpTerminalSrc}\nreturn AgyMcpTerminal`,
  )
  const AgyTerm = buildAgy(
    h, init => ({ current: init }), init => [init, () => {}], () => {}, Modal, DshButton, () => null, () => null,
    prims.KodeTag, prims.KodeInlineAlert, null, async () => ({}), { body: {} }, {}, () => null,
  )
  const agyTree = expand(h(AgyTerm, { target: { id: 't1', host: 'local', plugin: 'team', name: 'mcp', hostName: 'local' }, onClose() {} }))
  assert.equal(findAll(agyTree, n => String(n.props?.className).includes('kode-ui-tag--xs')).length, 2, 'AgyMcpTerminal renders status & target as KodeTag(size=xs)')
  assert.ok(findAll(agyTree, n => String(n.props?.className).includes('kode-ui-alert--info')).length === 1, 'AgyMcpTerminal tip uses KodeInlineAlert(info)')
})

test('Headless Chrome: PR 5 Rightbar light/dark dual theme regression (KodeTag, Preview 28px Button/token, Goal focus, Browser focus & PartnerAuthQueue)', { skip: !CHROME_PATH }, async t => {
  const [uiPrimitivesCss, stylesJsSrc] = await Promise.all([
    readText('../src/agent-client/styles-ui-primitives.css'),
    readText('../src/agent-client/styles.js'),
  ])
  const authQueueCss = extractPartnerAuthQueueCss()
  const browserCssMatch = /const css = ("[^"]+SB_kFW_root[^"]+");/.exec(browserClientBundle)
  assert.ok(browserCssMatch, 'Browser.module.css must be present in packages/browser/client.js')
  const browserCss = JSON.parse(browserCssMatch[1])
  const marker = 'style.textContent = `'
  const cssStart = stylesJsSrc.indexOf(marker) + marker.length
  const previewGoalCss = stylesJsSrc.slice(cssStart, stylesJsSrc.indexOf('`', cssStart))

  const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root, body {
    --dsw-focus-ring-width: 2px;
    --dsw-focus-ring-color: rgb(37, 99, 235);
    --dsw-radius-xs: 4px;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 8px;
    --dsw-alias-bg-base: rgb(255, 255, 255);
    --dsw-alias-bg-layer-1: rgb(245, 247, 251);
    --dsw-alias-bg-layer-2: rgb(235, 239, 246);
    --dsw-alias-bg-module-platform: rgb(245, 246, 247);
    --dsw-alias-label-primary: rgb(15, 17, 21);
    --dsw-alias-label-secondary: rgb(71, 85, 105);
    --dsw-alias-label-tertiary: rgb(100, 116, 139);
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.14);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.08);
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.06);
    --dsw-alias-state-business-primary: rgb(37, 99, 235);
    --dsw-alias-state-warn-primary: rgb(161, 98, 7);
    --dsw-alias-state-warn-tertiary: rgba(217, 119, 6, 0.14);
    --dsw-alias-state-error-primary: rgb(180, 35, 24);
    --dsw-font-xxs-12: 400 12px/16px system-ui, sans-serif;
    --dsw-font-xxxs-11: 400 11px/15px system-ui, sans-serif;
    --kode-l2-surface: rgba(255, 255, 255, 0.52);
    background: var(--dsw-alias-bg-base);
    color: var(--dsw-alias-label-primary);
    font-family: system-ui, sans-serif;
  }
  body[data-ds-dark-theme] {
    --kode-l2-surface: rgba(16, 20, 32, 0.52);
    --dsw-focus-ring-color: rgb(96, 165, 250);
    --dsw-alias-bg-base: rgb(21, 21, 23);
    --dsw-alias-bg-layer-1: rgb(29, 30, 34);
    --dsw-alias-bg-layer-2: rgb(35, 36, 40);
    --dsw-alias-bg-module-platform: rgb(43, 44, 49);
    --dsw-alias-label-primary: rgb(248, 250, 255);
    --dsw-alias-label-secondary: rgb(203, 213, 225);
    --dsw-alias-label-tertiary: rgb(148, 163, 184);
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.16);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.08);
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    --dsw-alias-state-business-primary: rgb(96, 165, 250);
    --dsw-alias-state-warn-primary: rgb(251, 191, 36);
    --dsw-alias-state-error-primary: rgb(252, 165, 165);
  }
</style>
<style>${uiPrimitivesCss}</style>
<style>${previewGoalCss}</style>
<style>${browserCss}</style>
<style>${authQueueCss}</style>
</head>
<body>
  <div id="tags">
    <span id="tag-info" class="kode-ui-tag kode-ui-tag--info kode-ui-tag--xs">HEAD</span>
    <span id="tag-success" class="kode-ui-tag kode-ui-tag--success kode-ui-tag--xs">main</span>
    <span id="tag-warning" class="kode-ui-tag kode-ui-tag--warning kode-ui-tag--xs">M</span>
    <span id="tag-danger" class="kode-ui-tag kode-ui-tag--danger kode-ui-tag--xs">D</span>
    <span id="tag-neutral" class="kode-ui-tag kode-ui-tag--neutral kode-ui-tag--xs">worktree</span>
  </div>
  <section class="kode-preview kode-dir-preview" style="height:auto">
    <header id="prev-plain-header" class="kode-preview-header">Directory header</header>
  </section>
  <section class="kode-preview kode-file-preview kode-preview-tab" style="height:120px">
    <header id="prev-glass-header" class="kode-preview-header kode-preview-glass">
      <div class="kode-preview-actions">
        <a id="prev-link" class="kode-preview-action" href="#">下载原文件</a>
        <button id="prev-js" class="kode-preview-action" type="button" aria-pressed="true">JS 已开启</button>
      </div>
    </header>
  </section>
  <section class="kode-goal-sidebar" style="height:auto">
    <textarea id="goal-ta">Goal text</textarea>
  </section>
  <div class="SB_kFW_root" style="height:auto">
    <form class="SB_kFW_toolbar">
      <div class="SB_kFW_addressBox"><input id="br-addr" class="SB_kFW_address" value="https://example.com" /></div>
    </form>
    <section id="paq" class="kode-browser-auth-queue">
      <div class="kode-browser-auth-item">
        <div class="kode-browser-auth-row">
          <span class="kode-browser-auth-title">Subsession</span>
          <span id="paq-badge" class="kode-browser-auth-badge" data-tone="warning">需登录授权</span>
          <button id="paq-dismiss" class="kode-browser-auth-dismiss" type="button" aria-label="忽略">x</button>
        </div>
      </div>
    </section>
  </div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ executable: CHROME_PATH, prefix: 'kode-pr5-rightbar-themes-' })
  t.after(() => chrome.close())
  const targets = await (await fetch(`http://127.0.0.1:${chrome.port}/json/list`)).json()
  const pageTarget = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl)
  assert.ok(pageTarget)
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  t.after(() => ws.close())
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
  const evalJs = async expr => {
    const out = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    return out.result?.value
  }
  await send('Page.enable')
  await send('Emulation.setFocusEmulationEnabled', { enabled: true })
  await send('Page.setDocumentContent', { frameId: pageTarget.id, html })

  for (const mode of ['light', 'dark']) {
    await evalJs(mode === 'dark'
      ? "document.body.setAttribute('data-ds-dark-theme', '')"
      : "document.body.removeAttribute('data-ds-dark-theme')")
    await evalJs("document.getElementById('br-addr').focus()")
    const res = await evalJs(`(() => {
      const cs = (id, pseudo) => getComputedStyle(document.getElementById(id), pseudo)
      const bodyBg = getComputedStyle(document.body).backgroundColor
      const tags = ['tag-info', 'tag-success', 'tag-warning', 'tag-danger', 'tag-neutral'].map(id => ({
        id, color: cs(id).color, bg: cs(id).backgroundColor,
      }))
      const linkH = document.getElementById('prev-link').getBoundingClientRect().height
      const btnH = document.getElementById('prev-js').getBoundingClientRect().height
      const jsDotBg = cs('prev-js', '::before').backgroundColor
      const addrCs = cs('br-addr')
      const badgeCs = cs('paq-badge')
      const paqCs = cs('paq')
      return {
        bodyBg, tags, linkH, btnH, jsDotBg,
        addrOutlineW: addrCs.outlineWidth,
        addrOutlineColor: addrCs.outlineColor,
        addrRadius: addrCs.borderRadius,
        badgeColor: badgeCs.color,
        badgeBg: badgeCs.backgroundColor,
        paqBlur: paqCs.backdropFilter,
      }
    })()`)

    const ground = parseColor(res.bodyBg)
    for (const tag of res.tags) {
      const bg = compositeOver(parseColor(tag.bg), ground)
      const ratio = contrastRatio(parseColor(tag.color), bg)
      const minRatio = mode === 'dark' ? 4.5 : 4.0
      assert.ok(ratio >= minRatio, `${mode} ${tag.id}: contrast ${ratio.toFixed(2)} must be >= ${minRatio}`)
    }
    assert.equal(res.linkH, 28, `${mode}: preview download link height is 28px`)
    assert.equal(res.btnH, 28, `${mode}: preview JS toggle button height is 28px`)
    assert.notEqual(res.jsDotBg, 'rgb(10, 132, 255)', `${mode}: preview JS dot must not be hardcoded #0a84ff`)
    assert.equal(res.jsDotBg, mode === 'dark' ? 'rgb(96, 165, 250)' : 'rgb(37, 99, 235)', `${mode}: preview JS dot uses --dsw-alias-state-business-primary`)
    assert.equal(res.addrOutlineW, '2px', `${mode}: browser address bar uses --dsw-focus-ring-width`)
    assert.equal(res.addrOutlineColor, mode === 'dark' ? 'rgb(96, 165, 250)' : 'rgb(37, 99, 235)', `${mode}: browser address bar uses --dsw-focus-ring-color`)
    assert.equal(res.addrRadius, '6px', `${mode}: browser address bar uses --dsw-radius-sm`)
    assert.equal(res.paqBlur, 'none', `${mode}: PartnerAuthQueue maintains zero backdrop-filter`)
    const badgeBg = compositeOver(parseColor(res.badgeBg), ground)
    const badgeRatio = contrastRatio(parseColor(res.badgeColor), badgeBg)
    assert.ok(badgeRatio >= 4.5, `${mode} PartnerAuthQueue badge contrast ${badgeRatio.toFixed(2)} must be >= 4.5`)
  }

  // P2: Both plain .kode-preview-header and .kode-preview-glass fall back to 100% solid under reduced-transparency and high-contrast
  for (const feature of [
    { name: 'prefers-reduced-transparency', value: 'reduce' },
    { name: 'prefers-contrast', value: 'more' },
  ]) {
    await send('Emulation.setEmulatedMedia', { features: [feature] })
    for (const mode of ['light', 'dark']) {
      await evalJs(mode === 'dark'
        ? "document.body.setAttribute('data-ds-dark-theme', '')"
        : "document.body.removeAttribute('data-ds-dark-theme')")
      const fb = await evalJs(`(() => {
        const pick = id => {
          const s = getComputedStyle(document.getElementById(id))
          return { bg: s.backgroundColor, blur: s.backdropFilter, borderW: s.borderTopWidth }
        }
        return { plain: pick('prev-plain-header'), glass: pick('prev-glass-header') }
      })()`)
      assert.equal(parseColor(fb.plain.bg).a, 1, `${mode} ${feature.name}: plain .kode-preview-header must be 100% solid (got ${fb.plain.bg})`)
      assert.equal(fb.plain.blur, 'none', `${mode} ${feature.name}: plain .kode-preview-header blur must be none`)
      assert.equal(parseColor(fb.glass.bg).a, 1, `${mode} ${feature.name}: .kode-preview-glass must be 100% solid (got ${fb.glass.bg})`)
      assert.equal(fb.glass.blur, 'none', `${mode} ${feature.name}: .kode-preview-glass blur must be none`)
      if (feature.name === 'prefers-contrast') {
        assert.equal(fb.plain.borderW, '1px', `${mode} prefers-contrast: plain .kode-preview-header must keep 1px border`)
        assert.equal(fb.glass.borderW, '1px', `${mode} prefers-contrast: .kode-preview-glass must keep 1px border`)
      }
    }
  }
})
