import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { createBrowserPage } from '../packages/browser/page-source.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  diskAgentClient,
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
  readText('../src/agent-client/styles-scene-sidebar.css'),
  readText('../src/agent-client/styles-partner.css'),
  readText('../src/agent-client/styles-settings.css'),
  readText('../packages/browser/partner-auth-queue.js'),
  readText('../packages/browser/client.js'),
  readText('../src/agent-client/agy-mcp-terminal.js'),
  readText('../src/agent-client/desktop-panels.js'),
  readText('../src/agent-client/git-changes.js'),
])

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
    '--kode-git-warn:#9a5b00',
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
      assert.ok(Math.abs(stripColor.a - 0.52) < 0.02, `light strip alpha expected ~0.52, got ${stripColor.a}`)
      assert.ok(Math.abs(bodyColor.a - 0.84) < 0.02, `light body alpha expected ~0.84, got ${bodyColor.a}`)
    } else {
      assert.ok(Math.abs(stripColor.a - 0.48) < 0.02, `dark strip alpha expected ~0.48, got ${stripColor.a}`)
      assert.ok(Math.abs(bodyColor.a - 0.84) < 0.02, `dark body alpha expected ~0.84, got ${bodyColor.a}`)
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
