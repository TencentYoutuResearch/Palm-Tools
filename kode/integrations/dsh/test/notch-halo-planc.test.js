import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installInterfacePreferences } from '../packages/transport/interface.js'
import { SessionAppearance } from '../src/session-appearance.js'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'

const source = await readWorkbenchUi()
const css = await readFile(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8')

function createFetchResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

test('quotaRings preferences validate, canonicalize agy->antigravity, and round-trip through client and server appearance', async () => {
  let remoteDoc = { version: 1, presentation: { interface: { tokenIsland: true, tokenPeriod: 'today' } } }, revision = 0
  const serverAppearance = new SessionAppearance({
    async call(_requestPath, body) {
      if (body) {
        remoteDoc = structuredClone(body.value)
        revision++
      }
      return { value: structuredClone(remoteDoc), revision }
    },
  }, { list: () => [], sharedState: {} })

  const storageMap = new Map()
  const updated = await serverAppearance.setInterfacePreferences({
    quotaRings: {
      agy: { outer: 'Gemini:week', inner: 'Claude:short' },
      cursor: { outer: 'Cursor:other:0', inner: null },
    },
  })
  assert.deepEqual(updated.quotaRings, {
    antigravity: { outer: 'Gemini:week', inner: 'Claude:short' },
    cursor: { outer: 'Cursor:other:0', inner: null },
  })

  const env = {
    localStorage: {
      getItem: k => storageMap.get(k) ?? null,
      setItem: (k, v) => storageMap.set(k, String(v)),
    },
    window: { addEventListener() {}, removeEventListener() {}, kodeHost: { request() {} } },
    fetch: async (url, init) => {
      if (url === '/api/kode/interface-preferences' && init?.method === 'PUT') {
        const body = JSON.parse(init.body)
        return createFetchResponse(200, await serverAppearance.setInterfacePreferences({ quotaRings: body.quotaRings }))
      }
      return createFetchResponse(200, await serverAppearance.getInterfacePreferences())
    },
  }
  const listeners = []
  const ctx = { effect: fn => listeners.push(fn), provide() {} }
  const svc = installInterfacePreferences(ctx, env)
  await new Promise(r => setTimeout(r, 15))
  assert.deepEqual(svc.getSnapshot().quotaRings, {
    antigravity: { outer: 'Gemini:week', inner: 'Claude:short' },
    cursor: { outer: 'Cursor:other:0', inner: null },
  })

  for (const bad of [
    [], 'bad', { '': { outer: 'x' } }, { codex: [] }, { codex: { outer: '' } },
    { codex: { outer: 'x', extra: 1 } },
  ]) {
    assert.throws(() => svc.update({ quotaRings: bad }), /无效/)
  }

  svc.update({ quotaRings: { codex: { outer: 'Codex:week', inner: null } } })
  assert.deepEqual(svc.getSnapshot().quotaRings, { codex: { outer: 'Codex:week', inner: null } })
})

test('non-camera hoists tabs to notch strip while physical camera preserves black top bar, and Plan C edits only active Agent rings', async () => {
  const quotaPayload = {
    fetched_at_ms: Date.now(),
    backends: [
      {
        backend: 'antigravity',
        windows: [
          { group: 'Gemini', label: '5h', window_minutes: 300, remaining_percent: 95 },
          { group: 'Gemini', label: 'Weekly', window_minutes: 10080, remaining_percent: 87 },
          { group: 'Claude / GPT', label: '5h', window_minutes: 300, remaining_percent: 60 },
          { group: 'Claude / GPT', label: 'Weekly', window_minutes: 10080, remaining_percent: 40 },
        ],
      },
      {
        backend: 'codex',
        windows: [
          { group: 'Codex', label: '5h', window_minutes: 300, remaining_percent: 76 },
          { group: 'Codex', label: 'Weekly', window_minutes: 10080, remaining_percent: 52 },
        ],
      },
    ],
  }
  const usagePayload = {
    totals: { input_tokens: 1000, output_tokens: 200, cached_tokens: 300, total_tokens: 1500, requests: 10, cost_usd: 1.25 },
    rows: [],
    timeline: [],
    devices: [],
  }

  const runHarness = async (hasCamera) => {
    const state = []
    let idx = 0, prefs = { tokenIsland: true, tokenPeriod: 'today', quotaMode: 'auto' }
    const prefListeners = new Set()
    const effects = []
    const rootDoc = {
      hidden: false,
      addEventListener() {},
      removeEventListener() {},
      documentElement: {
        dataset: { kodeMenuCamera: hasCamera ? 'true' : 'false' },
        getAttribute: k => (k === 'data-kode-menu-camera' ? (hasCamera ? 'true' : 'false') : null),
      },
    }
    const sandbox = {
      Intl,
      Date,
      Math,
      JSON,
      AbortController,
      setTimeout,
      clearTimeout,
      setInterval: () => 1,
      clearInterval() {},
      document: rootDoc,
      fetch: async url => {
        if (url.startsWith('/api/kode/model-quota')) return createFetchResponse(200, quotaPayload)
        if (url.startsWith('/api/kode/model-usage')) return createFetchResponse(200, usagePayload)
        return createFetchResponse(404, {})
      },
    }
    const react = {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== false && c !== null && c !== undefined) }),
      useId: () => 'island-1',
      useRef: initial => {
        if (idx >= state.length) state.push({ current: initial })
        return state[idx++]
      },
      useState: initial => {
        const slot = idx++
        if (slot >= state.length) state.push(typeof initial === 'function' ? initial() : initial)
        return [state[slot], next => { state[slot] = typeof next === 'function' ? next(state[slot]) : next }]
      },
      useEffect: (fn) => { effects.push(fn) },
      useLayoutEffect: (fn) => { effects.push(fn) },
      useSyncExternalStore: (sub, snap) => {
        const slot = idx++
        if (slot >= state.length) state.push(snap())
        state[slot] = snap()
        return state[slot]
      },
    }
    const fn = vm.runInNewContext(source + '\nrenderUsageIsland', sandbox)
    const render = () => {
      idx = 0
      const tree = fn(react, {}, {}, {
        appearance: {
          subscribe: l => { prefListeners.add(l); return () => prefListeners.delete(l) },
          getSnapshot: () => prefs,
          update: patch => { prefs = { ...prefs, ...patch }; prefListeners.forEach(l => l()) },
        },
      })
      while (effects.length) {
        const ef = effects.shift()
        ef?.()
      }
      return tree
    }
    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return undefined
      if (pred(node)) return node
      for (const ch of (node.children ?? [])) {
        const hit = find(ch, pred)
        if (hit) return hit
      }
      return undefined
    }
    const findAll = (node, pred, acc = []) => {
      if (!node || typeof node !== 'object') return acc
      if (pred(node)) acc.push(node)
      for (const ch of (node.children ?? [])) findAll(ch, pred, acc)
      return acc
    }
    let tree = render()
    await new Promise(r => setTimeout(r, 20))
    tree = render()
    return { render, find, findAll, getPrefs: () => prefs, initialTree: tree }
  }

  // 1. Non-camera mode: hoisted top strip, Plan C popover, center locked, 4->2->1 ring update
  const nonCam = await runHarness(false)
  nonCam.find(nonCam.initialTree, n => n.props?.className === 'kode-token-notch').props.onClick()
  nonCam.render()
  let tree = nonCam.render()
  assert.ok(nonCam.find(tree, n => n.props?.className === 'kode-n1-top-strip'), 'non-camera hoists tabs to .kode-n1-top-strip')
  const quotaSec = nonCam.find(tree, n => n.props?.className === 'kode-quota kode-quota-n1')
  assert.equal(nonCam.find(quotaSec, n => n.props?.className === 'kode-n1-tabs'), undefined, 'duplicate tabs row is removed from quota card when hoisted')
  assert.equal(nonCam.find(quotaSec, n => n.props?.className === 'kode-n1-ring-popover'), undefined, 'Plan C editor is hidden by default')
  assert.equal(nonCam.find(quotaSec, n => n.props?.className === 'kode-c2-svg'), undefined, 'zero C2 ring SVGs in quota section by default')

  const editBtn = nonCam.find(quotaSec, n => n.props?.className === 'kode-n1-ring-edit-btn')
  assert.ok(editBtn, 'compact linear pencil edit button sits beside 筛选用量')
  assert.ok(nonCam.find(editBtn, n => n.type === 'svg' && n.props?.['data-icon'] === 'pencil' && n.props?.viewBox === '0 0 16 16' && n.props?.strokeWidth === 1.5), 'edit button renders 16x16 stroke-width 1.5 linear pencil SVG')
  assert.equal(JSON.stringify(editBtn).includes('✎'), false, 'edit button drops Unicode ✎')
  editBtn.props.onClick()
  tree = nonCam.render()
  const popover = nonCam.find(tree, n => n.props?.className === 'kode-n1-ring-popover')
  assert.ok(popover, 'clicking edit opens Plan C zoomed anatomy popover')
  assert.ok(nonCam.find(popover, n => n.props?.className === 'kode-n1-cli-done' && nonCam.find(n, s => s.type === 'svg' && s.props?.['data-icon'] === 'check')), 'ring popover done button uses unified check SVG')
  assert.ok(nonCam.find(popover, n => n.props?.className === 'kode-n1-ring-zoom'), 'shows zoomed 68px ring diagram')
  assert.ok(nonCam.find(popover, n => n.props?.className === 'kode-c2-svg' && n.props.width === 68), 'zoomed SVG width is 68px')
  const locked = nonCam.find(popover, n => n.props?.className === 'kode-n1-ring-locked')
  assert.ok(JSON.stringify(locked).includes('已锁定不可改'), 'center icon is locked and non-editable')

  const outerSel = nonCam.find(popover, n => n.type === 'select' && n.props['aria-label'] === '外圈')
  const innerSel = nonCam.find(popover, n => n.type === 'select' && n.props['aria-label'] === '内圈')
  const outerOpts = nonCam.findAll(outerSel, n => n.type === 'option')
  const innerOpts = nonCam.findAll(innerSel, n => n.type === 'option')
  assert.equal(outerOpts.length, 4, 'Antigravity outer select lists strictly its own 4 percentage options')
  assert.equal(innerOpts.length, 5, 'Antigravity inner select lists (none) + its own 4 percentage options')
  assert.equal(outerOpts.some(o => String(o.children).includes('Codex')), false, 'never mixes other Agent metrics')

  // Switch inner ring to 'none' (single coarse ring!)
  innerSel.props.onChange({ target: { value: 'none' } })
  tree = nonCam.render()
  assert.deepEqual(JSON.parse(JSON.stringify(nonCam.getPrefs().quotaRings.antigravity)), { outer: 'Gemini:short', inner: null })
  const updatedHalo = nonCam.find(tree, n => n.props?.className === 'kode-n1-top-strip')
  const agyHalo = nonCam.find(updatedHalo, n => n.props?.className === 'kode-c2-halo' && n.props['data-backend'] === 'antigravity')
  assert.equal(nonCam.find(agyHalo, n => n.props?.className === 'kode-cli-avatar').props.style['--kode-av-size'], '14px', 'single-ring custom selection expands inner avatar from 12px to 14px')

  // Switch to Codex tab -> Plan C options switch to Codex's own 2 options
  const codexTab = nonCam.find(updatedHalo, n => n.props?.role === 'tab' && n.props['data-backend'] === 'codex')
  codexTab.props.onClick()
  tree = nonCam.render()
  // Clicking tab closes editor cleanly; reopen for Codex
  nonCam.find(tree, n => n.props?.className === 'kode-n1-ring-edit-btn').props.onClick()
  tree = nonCam.render()
  const codexPop = nonCam.find(tree, n => n.props?.className === 'kode-n1-ring-popover')
  assert.equal(nonCam.findAll(nonCam.find(codexPop, n => n.type === 'select' && n.props['aria-label'] === '外圈'), n => n.type === 'option').length, 2, 'Codex shows only its own 2 percentage options')

  // 2. Physical camera mode: upper black notch untouched, tabs stay inside quota section
  const cam = await runHarness(true)
  cam.find(cam.initialTree, n => n.props?.className === 'kode-token-notch').props.onClick()
  cam.render()
  const camTree = cam.render()
  assert.equal(cam.find(camTree, n => n.props?.className === 'kode-n1-top-strip'), undefined, 'physical camera keeps upper notch bar untouched')
  const camQuota = cam.find(camTree, n => n.props?.className === 'kode-quota kode-quota-n1')
  assert.ok(cam.find(camQuota, n => n.props?.className === 'kode-n1-tabs'), 'physical camera keeps tabs inside quota card below black cutout')
})

test('headless Chrome verifies constant 23px halo height, top strip CSS, and bidirectional Web Animations', async () => {
  const chrome = resolveChrome()
  assert.ok(chrome, 'Headless Chrome binary exists')
  const dir = await mkdtemp(join(tmpdir(), 'kode-notch-planc-'))
  try {
    const htmlPath = join(dir, 'index.html')
    await writeFile(htmlPath, `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
body{margin:0;background:#11141a;color:#f5f5f7;font-family:-apple-system,sans-serif}
${css}
</style></head>
<body>
<div class="kode-token-rail" data-dsh="true" data-hoisted="true">
  <button type="button" class="kode-token-notch" data-state="ongoing" aria-expanded="false">
    <span class="kode-notch-aura-wash" aria-hidden="true"></span>
    <span class="kode-notch-aura-rim" aria-hidden="true"></span>
    <span class="kode-token-notch-grid">
      <span class="kode-island-host"><span class="kode-c2-halo" data-backend="antigravity" style="width:23px;height:23px;display:inline-flex"></span></span>
      <span class="kode-island-camera-gap"></span>
      <span class="kode-island-usage"><strong>806.2M</strong><span>今日</span></span>
    </span>
  </button>
  <div class="kode-n1-top-strip" data-open="true" data-state="ongoing">
    <span class="kode-notch-aura-wash" aria-hidden="true"></span>
    <span class="kode-notch-aura-rim" aria-hidden="true"></span>
    <span class="kode-n1-top-left">
      <div class="kode-n1-tabs"><button class="kode-n1-tab" aria-selected="true"><span class="kode-c2-halo" data-backend="antigravity" style="width:23px;height:23px;display:inline-flex"></span><span class="kode-n1-tab-label">Antigravity</span></button></div>
    </span>
  </div>
  <section class="kode-token-panel" data-open="true" data-hoisted="true"><div class="kode-quota kode-quota-n1"></div></section>
</div>
<pre id="out"></pre>
<script>
const strip = document.querySelector('.kode-n1-top-strip');
const notch = document.querySelector('.kode-token-notch');
const halo = strip.querySelector('.kode-c2-halo');
const panel = document.querySelector('.kode-token-panel');
const csStrip = getComputedStyle(strip);
const csPanel = getComputedStyle(panel);
const haloRect = halo.getBoundingClientRect();

// Simulate expand WAAPI animation
strip.animate([{ width: '160px', opacity: 0.9 }, { width: '640px', opacity: 1 }], { duration: 300 });
halo.animate([{ transform: 'translate3d(120px, 0px, 0)' }, { transform: 'translate3d(0px, 0px, 0)' }], { duration: 300 });
const expandCounts = { strip: strip.getAnimations().length, halo: halo.getAnimations().length };

// Simulate collapse WAAPI animation
const notchHalo = notch.querySelector('.kode-c2-halo');
notch.animate([{ width: '640px' }, { width: '160px' }], { duration: 260 });
notchHalo.animate([{ transform: 'translate3d(-120px, 0px, 0)' }, { transform: 'translate3d(0px, 0px, 0)' }], { duration: 260 });
const collapseCounts = { notch: notch.getAnimations().length, notchHalo: notchHalo.getAnimations().length };

// Switch html to physical camera mode and verify Scheme A glass wings + obsidian #050608 camera bridge stay visible
document.documentElement.setAttribute('data-kode-menu-camera', 'true');
notch.setAttribute('aria-expanded', 'true');
const camBg = getComputedStyle(notch).backgroundColor;
const camGapBg = getComputedStyle(notch.querySelector('.kode-island-camera-gap')).backgroundColor;
const camOpacity = getComputedStyle(notch).opacity;

document.getElementById('out').textContent = JSON.stringify({
  stripHeight: csStrip.height,
  stripTop: csStrip.top,
  panelPaddingTop: csPanel.paddingTop,
  haloHeight: Math.round(haloRect.height),
  expandCounts,
  collapseCounts,
  camBg,
  camGapBg,
  camOpacity,
});
</script>
</body></html>`, 'utf8')
    const dumped = execFileSync(chrome, [...headlessArgs, '--disable-gpu', '--no-sandbox', '--dump-dom', `file://${htmlPath}`], { encoding: 'utf8', timeout: 20000 })
    const m = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(m, 'Headless Chrome emitted layout & animation telemetry')
    const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
    assert.equal(data.stripHeight, '34px')
    assert.equal(data.stripTop, '0px')
    assert.equal(data.panelPaddingTop, '40px')
    assert.equal(data.haloHeight, 23)
    assert.deepEqual(data.expandCounts, { strip: 1, halo: 1 })
    assert.deepEqual(data.collapseCounts, { notch: 1, notchHalo: 1 })
    assert.equal(data.camBg, 'rgba(18, 22, 34, 0.88)')
    assert.equal(data.camGapBg, 'rgb(5, 6, 8)')
    assert.equal(data.camOpacity, '1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('Proposal A unifies usage-island button tokens, renderIslandIcon spec, zero legacy glyphs/colors, and dark/light headless Chrome geometry', async () => {
  const islandJs = await readFile(new URL('../packages/chat/usage-island.js', import.meta.url), 'utf8')
  const historyJs = await readFile(new URL('../packages/chat/usage-island-history.js', import.meta.url), 'utf8')
  const builtClient = await readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8')

  // 1. Zero legacy Unicode glyphs and zero legacy scattered colors / #4d6bfe blue across sources & rebuilt client.js
  for (const [label, text] of [['usage-island.css', css], ['usage-island.js', islandJs], ['usage-island-history.js', historyJs], ['client.js', builtClient]]) {
    assert.doesNotMatch(text, /[✎⚙ⓘ]/, `${label} contains no legacy Unicode glyphs (✎ / ⚙ / ⓘ)`)
    assert.doesNotMatch(text, /#4d6bfe/i, `${label} replaces legacy #4d6bfe blue with unified --nb-accent`)
  }
  assert.doesNotMatch(css, /#(?:121720|131821|141a23|18202c|9aa3b2)\b/i, 'usage-island.css cleans up legacy scattered button colors')
  for (const token of ['--nb-bg:', '--nb-bg-hover:', '--nb-border:', '--nb-border-hover:', '--nb-seg-track:', '--nb-seg-active-bg:', '--nb-accent:', '--nb-accent-bg:', '--nb-accent-border:']) {
    assert.ok(css.includes(token), `usage-island.css defines semantic token ${token}`)
  }

  // 2. renderIslandIcon contract across all 10 Proposal A icons
  const { renderIslandIcon } = vm.runInNewContext(source + '\n({ renderIslandIcon })', { Intl })
  const h = (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) })
  for (const name of ['pencil', 'grid', 'gear', 'funnel', 'info', 'refresh', 'close', 'check', 'checkAll', 'group']) {
    const size = ['info', 'refresh', 'close'].includes(name) ? 13 : 12
    const svg = renderIslandIcon(h, name, size)
    assert.equal(svg.type, 'svg', `renderIslandIcon(${name}) returns <svg>`)
    assert.equal(svg.props.viewBox, '0 0 16 16')
    assert.equal(svg.props.width, size)
    assert.equal(svg.props.height, size)
    assert.equal(svg.props.fill, 'none')
    assert.equal(svg.props.stroke, 'currentColor')
    assert.equal(svg.props.strokeWidth, 1.5)
    assert.equal(svg.props.strokeLinecap, 'round')
    assert.equal(svg.props.strokeLinejoin, 'round')
    assert.equal(svg.props['aria-hidden'], 'true')
    assert.ok(svg.children.length > 0, `renderIslandIcon(${name}) renders vector geometry`)
  }
  const pencilPaths = renderIslandIcon(h, 'pencil').children.map(c => c.props.d)
  assert.ok(pencilPaths[0].includes('2.5 13.5'), 'pencil SVG points top-right to bottom-left')

  // 3. Headless Chrome layout & computed style verification in BOTH dark and light themes
  const chrome = resolveChrome()
  assert.ok(chrome, 'Headless Chrome binary exists')
  const dir = await mkdtemp(join(tmpdir(), 'kode-notch-proposal-a-'))
  try {
    const htmlPath = join(dir, 'index.html')
    const svgHtml = (name, size = 12) => {
      const cls = size === 13 ? 'kode-island-icon kode-island-icon-13' : 'kode-island-icon'
      const body = {
        pencil: '<path d="M11.6 2.4a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3 8.1-8.1Z"/><path d="M9.8 4.2l2 2"/>',
        grid: '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>',
        gear: '<circle cx="8" cy="8" r="2.2"/><path d="M8 2.2v1.6M8 12.2v1.6M2.2 8h1.6M12.2 8h1.6M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1"/>',
        funnel: '<path d="M2.5 3.5h11l-4.2 4.8v4l-2.6 1.2V8.3L2.5 3.5Z"/>',
        info: '<circle cx="8" cy="8" r="5.75"/><path d="M8 7.5v3.3"/><path d="M8 5.2h.01"/>',
        refresh: '<path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.4M13.2 2.8v2.6h-2.6"/>',
        close: '<path d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"/>',
        check: '<path d="M3 8.4l2.7 2.7 6.8-6.8"/>',
        checkAll: '<path d="M2.4 8.3l2.4 2.4 5.2-5.2"/><path d="M7.6 10.7l1.2 1.2 4.8-4.8"/>',
        group: '<path d="M2.5 4h11M2.5 8h7.5M2.5 12h5"/>',
      }[name]
      return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`
    }
    await writeFile(htmlPath, `<!doctype html>
<html>
<head><meta charset="utf-8"><style>
body{margin:0;padding:0;background:#11141a;color:#f5f5f7;font-family:-apple-system,BlinkMacSystemFont,sans-serif}
${css}
.kode-token-panel,.kode-n1-ring-popover{animation:none !important}
</style></head>
<body>
<div class="kode-token-rail" id="rail" data-dsh="true" data-hoisted="true">
  <div class="kode-n1-top-strip" data-open="true" data-state="idle">
    <span class="kode-n1-top-left">
      <div class="kode-n1-tabs">
        <button type="button" id="agent-tab" class="kode-n1-tab" aria-selected="true"><span class="kode-c2-halo"></span><span class="kode-n1-tab-label">Antigravity</span></button>
        <button type="button" id="hoisted-all" class="kode-n1-tab kode-n1-tab-all" aria-selected="false">${svgHtml('grid')}全部并排</button>
        <button type="button" id="manage-btn" class="kode-n1-manage-btn" aria-expanded="true">${svgHtml('gear')}显示项</button>
      </div>
    </span>
  </div>
  <section class="kode-token-panel" data-open="true" data-hoisted="true">
    <section class="kode-quota kode-quota-n1">
      <div class="kode-n1-tabs">
        <button type="button" id="inline-all" class="kode-n1-tab kode-n1-tab-all" aria-selected="true">${svgHtml('grid')}全部并排</button>
      </div>
      <div class="kode-n1-cli-popover">
        <button type="button" id="cli-radio" class="kode-n1-cli-radio" aria-checked="true"><span class="kode-n1-cli-radio-dot"></span><span><strong>自定义</strong></span></button>
        <button type="button" id="cli-opt" class="kode-n1-cli-option" aria-checked="true"><span class="kode-n1-cli-check">${svgHtml('check', 10)}</span><span class="kode-n1-cli-name">Codex</span></button>
        <div class="kode-n1-cli-foot"><button type="button" id="cli-done" class="kode-n1-cli-done">${svgHtml('check')}完成</button></div>
      </div>
      <div class="kode-n1-detail-bar">
        <span class="kode-n1-account-meta">Antigravity · Pro</span>
        <span class="kode-n1-detail-actions">
          <button type="button" id="ring-btn" class="kode-n1-ring-edit-btn" aria-expanded="true">${svgHtml('pencil')}收起编辑</button>
          <button type="button" id="filter-btn" class="kode-n1-filter-btn" aria-pressed="true">${svgHtml('funnel')}已筛 Antigravity</button>
        </span>
      </div>
    </section>
    <div class="kode-token-toolbar">
      <div class="kode-token-periods" id="periods">
        <button type="button" id="period-active" aria-pressed="true">今天</button>
        <button type="button" aria-pressed="false">本月</button>
      </div>
      <div class="kode-token-actions">
        <button type="button" id="info-btn" class="kode-token-info-btn" aria-label="统计说明">${svgHtml('info', 13)}</button>
        <button type="button" id="refresh-btn" class="kode-token-refresh" aria-label="刷新数据">${svgHtml('refresh', 13)}</button>
        <button type="button" id="close-btn" class="kode-token-close" aria-label="收起 token 统计">${svgHtml('close', 13)}</button>
      </div>
    </div>
    <p class="kode-token-error"><span>请求失败</span><button type="button" id="retry-btn" class="kode-token-retry-btn">${svgHtml('refresh')}重试</button></p>
    <div class="kode-dsh-filter-head">
      <div class="kode-token-dimensions">
        <div class="kode-token-dim-group" id="dim-group">
          <button type="button" id="dim-active" aria-pressed="true">Agent</button>
          <button type="button" aria-pressed="false">模型</button>
        </div>
        <button type="button" id="select-all" class="kode-token-select-all" data-all="true">${svgHtml('checkAll')}全选</button>
      </div>
      <div class="kode-token-filters">
        <button type="button" id="chip-btn" aria-pressed="true"><span>Antigravity</span><strong>64M</strong></button>
      </div>
    </div>
    <span class="kode-token-vis-switch" id="vis-switch">
      <button type="button" id="vis-active" aria-pressed="true">累积图</button>
      <button type="button" aria-pressed="false">点阵</button>
    </span>
    <button type="button" id="group-btn" class="kode-token-group-mode" aria-pressed="true">${svgHtml('group')}按 Agent 分组</button>
  </section>
</div>
<pre id="out"></pre>
<script>
function measure(id) {
  const el = document.getElementById(id);
  const r = el.getBoundingClientRect();
  const cs = getComputedStyle(el);
  const svg = el.querySelector('svg');
  const sr = svg ? svg.getBoundingClientRect() : null;
  const textNode = [...el.childNodes].find(n => n.nodeType === 3 && n.textContent.trim());
  let contentLeft = sr ? sr.left : null, contentRight = sr ? sr.right : null, textMidY = null;
  if (textNode) {
    const range = document.createRange();
    range.selectNodeContents(textNode);
    const tr = range.getBoundingClientRect();
    contentLeft = contentLeft == null ? tr.left : Math.min(contentLeft, tr.left);
    contentRight = contentRight == null ? tr.right : Math.max(contentRight, tr.right);
    textMidY = tr.top + tr.height / 2;
  }
  return {
    w: Math.round(r.width),
    h: Math.round(r.height),
    midY: r.top + r.height / 2,
    radius: cs.borderRadius,
    padL: cs.paddingLeft,
    padR: cs.paddingRight,
    bg: cs.backgroundColor,
    color: cs.color,
    border: cs.borderColor,
    svgW: sr ? Math.round(sr.width) : null,
    svgH: sr ? Math.round(sr.height) : null,
    leftGap: contentLeft != null ? contentLeft - r.left : null,
    rightGap: contentRight != null ? r.right - contentRight : null,
    iconTextYDiff: (sr && textMidY != null) ? Math.abs((sr.top + sr.height / 2) - textMidY) : null,
  };
}
function snapshotTheme() {
  const railCs = getComputedStyle(document.getElementById('rail'));
  return {
    accent: railCs.getPropertyValue('--nb-accent').trim(),
    agentTab: measure('agent-tab'),
    hoistedAll: measure('hoisted-all'),
    inlineAll: measure('inline-all'),
    manageBtn: measure('manage-btn'),
    ringBtn: measure('ring-btn'),
    filterBtn: measure('filter-btn'),
    periods: measure('periods'),
    periodActive: measure('period-active'),
    infoBtn: measure('info-btn'),
    refreshBtn: measure('refresh-btn'),
    closeBtn: measure('close-btn'),
    dimGroup: measure('dim-group'),
    dimActive: measure('dim-active'),
    selectAll: measure('select-all'),
    chipBtn: measure('chip-btn'),
    visSwitch: measure('vis-switch'),
    visActive: measure('vis-active'),
    cliCheckBg: getComputedStyle(document.querySelector('#cli-opt .kode-n1-cli-check')).backgroundColor,
    cliDone: measure('cli-done'),
    retryBtn: measure('retry-btn'),
    groupBtn: measure('group-btn'),
  };
}
const dark = snapshotTheme();
document.documentElement.setAttribute('data-theme', 'light');
const light = snapshotTheme();
document.getElementById('out').textContent = JSON.stringify({ dark, light });
</script>
</body></html>`, 'utf8')
    const dumped = execFileSync(chrome, [...headlessArgs, '--disable-gpu', '--no-sandbox', '--dump-dom', `file://${htmlPath}`], { encoding: 'utf8', timeout: 20000 })
    const m = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(m, 'Headless Chrome emitted Proposal A geometry telemetry')
    const { dark, light } = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))

    assert.equal(dark.accent, '#a5ccff')
    assert.equal(light.accent, '#1d4ed8')

    for (const [themeName, d] of [['dark', dark], ['light', light]]) {
      // Strict 2-tier heights: 26px top/primary/chips, 24px secondary/popovers
      assert.equal(d.agentTab.h, 26, `${themeName}: agent tab height is 26px`)
      assert.equal(d.hoistedAll.h, 26, `${themeName}: hoisted 全部并排 height is 26px`)
      assert.equal(d.inlineAll.h, 26, `${themeName}: inline 全部并排 height is 26px`)
      assert.equal(d.manageBtn.h, 26, `${themeName}: 显示项 height is 26px`)
      assert.equal(d.periods.h, 26, `${themeName}: periods segmented track height is 26px`)
      assert.equal(d.dimGroup.h, 26, `${themeName}: dimensions segmented track height is 26px`)
      assert.equal(d.chipBtn.h, 26, `${themeName}: filter chip height is 26px`)
      for (const key of ['infoBtn', 'refreshBtn', 'closeBtn']) {
        assert.equal(d[key].w, 26, `${themeName}: ${key} width is 26px`)
        assert.equal(d[key].h, 26, `${themeName}: ${key} height is 26px`)
        assert.equal(d[key].radius, '999px', `${themeName}: ${key} radius is 999px pill`)
        assert.equal(d[key].svgW, 13, `${themeName}: ${key} icon is 13px`)
      }
      for (const key of ['ringBtn', 'filterBtn', 'selectAll', 'cliDone', 'retryBtn', 'groupBtn', 'visSwitch']) {
        assert.equal(d[key].h, 24, `${themeName}: ${key} height is 24px`)
      }

      // Unified Scheme A 999px pill radii across tabs, action/icon/chip buttons, and segmented controls
      assert.equal(d.agentTab.radius, '999px', `${themeName}: agent tab uses 999px pill radius`)
      assert.equal(d.hoistedAll.radius, '999px', `${themeName}: hoisted 全部并排 uses 999px pill radius`)
      assert.equal(d.manageBtn.radius, '999px', `${themeName}: 显示项 uses 999px pill radius`)
      assert.equal(d.ringBtn.radius, '999px', `${themeName}: 编辑圆环 uses 999px pill radius`)
      assert.equal(d.filterBtn.radius, '999px', `${themeName}: 筛选用量 uses 999px pill radius`)
      assert.equal(d.selectAll.radius, '999px', `${themeName}: 全选 uses 999px pill radius`)
      assert.equal(d.chipBtn.radius, '999px', `${themeName}: filter chip uses 999px pill radius`)
      assert.equal(d.cliDone.radius, '999px', `${themeName}: 完成 uses 999px pill radius`)
      assert.equal(d.retryBtn.radius, '999px', `${themeName}: 重试 uses 999px pill radius`)
      assert.equal(d.groupBtn.radius, '999px', `${themeName}: 按 Agent 分组 uses 999px pill radius`)
      assert.equal(d.periods.radius, '999px', `${themeName}: periods track uses 999px pill radius`)
      assert.equal(d.periodActive.radius, '999px', `${themeName}: periods active thumb uses 999px pill radius`)
      assert.equal(d.dimGroup.radius, '999px', `${themeName}: dim track uses 999px pill radius`)
      assert.equal(d.dimActive.radius, '999px', `${themeName}: dim active thumb uses 999px pill radius`)
      assert.equal(d.visSwitch.radius, '999px', `${themeName}: vis switch track uses 999px pill radius`)
      assert.equal(d.visActive.radius, '999px', `${themeName}: vis switch active thumb uses 999px pill radius`)

      // 全部并排 symmetric padding & vertical alignment with siblings
      assert.equal(d.hoistedAll.padL, '9px', `${themeName}: hoisted 全部并排 left padding is 9px`)
      assert.equal(d.hoistedAll.padR, '9px', `${themeName}: hoisted 全部并排 right padding is 9px`)
      assert.ok(Math.abs(d.hoistedAll.leftGap - d.hoistedAll.rightGap) <= 1.5, `${themeName}: hoisted 全部并排 horizontal padding is symmetric (${d.hoistedAll.leftGap} vs ${d.hoistedAll.rightGap})`)
      assert.ok(Math.abs(d.hoistedAll.midY - d.manageBtn.midY) <= 1, `${themeName}: hoisted 全部并排 aligns vertically with 显示项`)
      assert.ok(Math.abs(d.ringBtn.midY - d.filterBtn.midY) <= 1, `${themeName}: 编辑圆环 aligns vertically with 筛选用量`)
      assert.ok(d.ringBtn.iconTextYDiff <= 1.5, `${themeName}: 编辑圆环 pencil SVG vertically aligns with text`)
      assert.ok(d.filterBtn.iconTextYDiff <= 1.5, `${themeName}: 筛选用量 funnel SVG vertically aligns with text`)

      // Semantic color verification: CLI picker uses Cobalt brand blue (never #4d6bfe or legacy mint), active segmented thumbs stay neutral
      assert.notEqual(d.cliCheckBg, 'rgb(77, 107, 254)', `${themeName}: CLI picker checkbox no longer uses #4d6bfe blue`)
      assert.equal(d.manageBtn.color, d.ringBtn.color, `${themeName}: expanded 显示项 and 编辑圆环 share identical Cobalt accent`)
      assert.equal(d.ringBtn.color, d.filterBtn.color, `${themeName}: 编辑圆环 and 筛选用量 share identical Cobalt accent`)
      assert.equal(d.periodActive.bg, d.dimActive.bg, `${themeName}: periods and dimensions share identical neutral elevated thumb`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('usage island hover opens, leave collapses with debounce, internal click pins, and a single outside click/blur/IPC dismisses cleanly', async () => {
  const quotaPayload = {
    fetched_at_ms: Date.now(),
    backends: [
      { backend: 'codex', windows: [{ group: 'Codex', label: '5h', window_minutes: 300, remaining_percent: 80 }] },
    ],
  }
  const usagePayload = {
    totals: { input_tokens: 100, output_tokens: 20, cached_tokens: 10, total_tokens: 130, requests: 2, cost_usd: 0.1 },
    rows: [], timeline: [], devices: [],
  }

  const createEnv = ({ native = false } = {}) => {
    const state = []
    let idx = 0
    const effects = []
    const cleanups = new Map()
    const docListeners = new Map()
    const popupDocListeners = new Map()
    const popupDocElListeners = new Map()
    const popupWinListeners = new Map()
    let desktopDismissHandler = null
    let nextTimerId = 1
    const timers = new Map()
    const fakeSetTimeout = (fn, ms = 0) => {
      const id = nextTimerId++
      timers.set(id, { fn, ms })
      return id
    }
    const fakeClearTimeout = id => { timers.delete(id) }
    const flushTimers = (minMs = 0) => {
      for (const [id, entry] of [...timers.entries()]) {
        if (entry.ms >= minMs) {
          timers.delete(id)
          entry.fn()
        }
      }
    }
    let nowMs = 1_000_000
    class FakeDate extends Date {
      constructor(...args) { super(...(args.length ? args : [nowMs])) }
      static now() { return nowMs }
    }
    const addMap = (map, type, fn) => {
      if (!map.has(type)) map.set(type, new Set())
      map.get(type).add(fn)
    }
    const removeMap = (map, type, fn) => { map.get(type)?.delete(fn) }
    const popup = native ? {
      closed: false,
      close() { this.closed = true },
      screen: { availHeight: 900 },
      addEventListener: (type, fn) => addMap(popupWinListeners, type, fn),
      removeEventListener: (type, fn) => removeMap(popupWinListeners, type, fn),
      document: {
        title: '',
        hidden: false,
        body: {},
        documentElement: {
          dataset: { kodeMenuCamera: 'false' },
          getAttribute: k => (k === 'data-kode-menu-camera' ? 'false' : null),
          addEventListener: (type, fn) => addMap(popupDocElListeners, type, fn),
          removeEventListener: (type, fn) => removeMap(popupDocElListeners, type, fn),
        },
        addEventListener: (type, fn) => addMap(popupDocListeners, type, fn),
        removeEventListener: (type, fn) => removeMap(popupDocListeners, type, fn),
      },
    } : null
    const rootDoc = {
      hidden: false,
      querySelector: () => null,
      addEventListener: (type, fn) => addMap(docListeners, type, fn),
      removeEventListener: (type, fn) => removeMap(docListeners, type, fn),
      documentElement: {
        dataset: { kodeMenuCamera: 'false' },
        getAttribute: k => (k === 'data-kode-menu-camera' ? 'false' : null),
      },
    }
    const sandbox = {
      Intl,
      Date: FakeDate,
      Math,
      JSON,
      AbortController,
      setTimeout: fakeSetTimeout,
      clearTimeout: fakeClearTimeout,
      setInterval: () => 1,
      clearInterval() {},
      document: rootDoc,
      window: native ? { open: () => popup } : {},
      kodeDesktop: native ? {
        island: true,
        resizeIsland() {},
        onIslandDismiss: cb => {
          desktopDismissHandler = cb
          return () => { if (desktopDismissHandler === cb) desktopDismissHandler = null }
        },
      } : undefined,
      fetch: async url => {
        if (url.startsWith('/api/kode/model-quota')) return createFetchResponse(200, quotaPayload)
        if (url.startsWith('/api/kode/model-usage')) return createFetchResponse(200, usagePayload)
        return createFetchResponse(404, {})
      },
    }
    const react = {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity).filter(c => c !== false && c !== null && c !== undefined) }),
      useId: () => 'island-hover-test',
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
      useEffect: (fn, deps) => {
        const slot = idx++
        const prev = state[slot]
        const changed = !prev || !deps || deps.length !== prev.deps?.length || deps.some((d, i) => !Object.is(d, prev.deps[i]))
        if (changed) {
          state[slot] = { deps }
          effects.push(() => {
            cleanups.get(slot)?.()
            const c = fn?.()
            if (typeof c === 'function') cleanups.set(slot, c); else cleanups.delete(slot)
          })
        }
      },
      useLayoutEffect: () => {},
      useSyncExternalStore: (_sub, snap) => {
        const slot = idx++
        if (slot >= state.length) state.push(snap())
        state[slot] = snap()
        return state[slot]
      },
    }
    const fn = vm.runInNewContext(source + '\nrenderUsageIsland', sandbox)
    const render = () => {
      idx = 0
      const tree = fn(react, { createPortal: node => node }, {}, {
        appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }) },
      })
      while (effects.length) effects.shift()?.()
      return tree
    }
    const find = (node, pred) => {
      if (!node || typeof node !== 'object') return undefined
      if (pred(node)) return node
      for (const ch of (node.children ?? [])) {
        const hit = find(ch, pred)
        if (hit) return hit
      }
      return undefined
    }
    return {
      render, find, flushTimers, timers,
      advance: ms => { nowMs += ms },
      docListeners, popupDocListeners, popupDocElListeners, popupWinListeners,
      emitDesktopDismiss: payload => desktopDismissHandler?.(payload),
    }
  }

  // 1. Same-document mode: hover open, debounced leave collapse, internal click pin, single outside pointerdown dismiss, close cooldown
  const web = createEnv({ native: false })
  let tree = web.render()
  await new Promise(r => setImmediate(r))
  tree = web.render()
  const rail = () => web.find(tree, n => n.props?.className === 'kode-token-rail')
  const notch = () => web.find(tree, n => n.props?.className === 'kode-token-notch')
  const attachRoot = () => { rail().props.ref.current = { contains: target => Boolean(target?.inside) } }
  attachRoot()

  assert.equal(notch().props['aria-expanded'], false)
  // Hover opens immediately (unpinned)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true, 'hovering collapsed notch opens island immediately')

  // Moving out briefly then re-entering before debounce cancels collapse
  rail().props.onPointerLeave()
  rail().props.onPointerEnter()
  web.flushTimers()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true, 're-entering before leave debounce keeps island open')

  // Leaving completely while unpinned collapses after debounce
  rail().props.onPointerLeave()
  web.flushTimers()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false, 'leaving unpinned island collapses it')

  // Hover reopen after cooldown -> click inside panel pins it -> leaving no longer collapses
  web.advance(200)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true)
  rail().props.onPointerDownCapture({ target: { closest: sel => sel.includes('.kode-token-panel') ? {} : null } })
  rail().props.onPointerLeave()
  web.flushTimers()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true, 'clicking inside panel pins island against pointerleave')

  // Single outside pointerdown immediately collapses and unpins
  for (const fn of web.docListeners.get('pointerdown') ?? []) fn({ target: { inside: false } })
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false, 'single outside pointerdown dismisses pinned island')

  // Explicit close button suppresses immediate hover re-open during cooldown
  web.advance(200)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true)
  web.find(tree, n => n.props?.className === 'kode-token-close').props.onClick()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false, 'close button cooldown suppresses immediate hover reopen')
  web.advance(400)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true, 'hover reopens normally after cooldown')

  // Top-strip collapse button suppresses hover until pointer leaves
  const topCollapse = web.find(tree, n => n.props?.className === 'kode-n1-top-readout')
  topCollapse.props.onClick()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false)
  web.advance(500)
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], false, 'top-strip collapse suppresses hover until pointer leaves')
  rail().props.onPointerLeave()
  notch().props.onPointerEnter()
  tree = web.render()
  assert.equal(notch().props['aria-expanded'], true, 'hover reopens after pointer leaves and re-enters')

  // 2. Electron nativeWindow mode: blur, IPC dismiss, popup outside pointerdown, and datetime-local picker guard
  const elec = createEnv({ native: true })
  tree = elec.render()
  await new Promise(r => setImmediate(r))
  tree = elec.render()
  const eRail = () => elec.find(tree, n => n.props?.className === 'kode-token-rail')
  const eNotch = () => elec.find(tree, n => n.props?.className === 'kode-token-notch')
  eRail().props.ref.current = { contains: target => Boolean(target?.inside) }

  // Click notch -> open & pinned
  eNotch().props.onClick()
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], true)

  // Clicking a native datetime-local input guards against immediate transient blur
  eRail().props.onPointerDownCapture({ target: { closest: sel => sel.includes('datetime-local') || sel.includes('.kode-token-panel') ? {} : null } })
  for (const fn of elec.popupWinListeners.get('blur') ?? []) fn()
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], true, 'transient blur right after clicking datetime-local does not collapse island')

  // Explicit owner-focus IPC from native-desktop.mjs ALWAYS dismisses even inside picker guard
  elec.emitDesktopDismiss({ reason: 'owner-focus' })
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], false, 'owner-focus dismisses immediately on first click in main window')

  // Reopen & pin, then after picker guard expires, single nativeWindow blur dismisses immediately
  elec.advance(600)
  eNotch().props.onClick()
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], true)
  for (const fn of elec.popupWinListeners.get('blur') ?? []) fn()
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], false, 'single nativeWindow blur dismisses pinned Electron panel')

  // Reopen & pin, then single pointerdown on transparent margin of nativeWindow dismisses immediately
  elec.advance(200)
  eNotch().props.onClick()
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], true)
  for (const fn of elec.popupDocListeners.get('pointerdown') ?? []) fn({ target: { inside: false } })
  tree = elec.render()
  assert.equal(eNotch().props['aria-expanded'], false, 'single pointerdown outside rail in nativeWindow dismisses immediately')
})

test('headless Chrome verifies compact physical camera wings eliminate excess black outer padding without clipping halos or token readout', async () => {
  const chrome = resolveChrome()
  assert.ok(chrome, 'Headless Chrome binary exists')
  const { nativeIslandStyle } = vm.runInNewContext(source + '\n({ nativeIslandStyle })', { Intl })
  const dir = await mkdtemp(join(tmpdir(), 'kode-notch-wing-tight-'))
  try {
    const htmlPath = join(dir, 'index.html')
    await writeFile(htmlPath, `<!doctype html>
<html data-kode-menu-camera="true" style="--kode-camera-gap:185px;--kode-camera-center:165.5px;--kode-wing-width:73px;--kode-menu-height:32px">
<head><meta charset="utf-8"><style>
${css}
${nativeIslandStyle}
</style></head>
<body>
<div class="kode-token-rail" data-dsh="true">
  <button type="button" class="kode-token-notch" data-state="idle" aria-expanded="false">
    <span class="kode-notch-aura-wash" aria-hidden="true"></span>
    <span class="kode-notch-aura-rim" aria-hidden="true"></span>
    <span class="kode-token-notch-grid">
      <span class="kode-island-host">
        <span class="kode-c2-halo" data-backend="codex"></span>
        <span class="kode-c2-halo" data-backend="antigravity"></span>
      </span>
      <span class="kode-island-camera-gap" aria-hidden="true"></span>
      <span class="kode-island-usage">
        <span class="kode-c2-halo" data-backend="claude"></span>
        <span class="kode-island-token-stack" data-metric="tokens"><strong>66M</strong><span class="kode-island-period-label">今日</span></span>
      </span>
    </span>
  </button>
</div>
<pre id="out"></pre>
<script>
const notch = document.querySelector('.kode-token-notch');
const host = notch.querySelector('.kode-island-host');
const gap = notch.querySelector('.kode-island-camera-gap');
const usage = notch.querySelector('.kode-island-usage');
const nr = notch.getBoundingClientRect();
const gr = gap.getBoundingClientRect();
const hKids = [...host.children].map(el => el.getBoundingClientRect());
const uKids = [...usage.children].map(el => el.getBoundingClientRect());
document.getElementById('out').textContent = JSON.stringify({
  notchWidth: Math.round(nr.width),
  notchHeight: Math.round(nr.height),
  leftOuterPad: +(hKids[0].left - nr.left).toFixed(1),
  leftInnerPad: +(gr.left - hKids.at(-1).right).toFixed(1),
  rightInnerPad: +(uKids[0].left - gr.right).toFixed(1),
  rightOuterPad: +(nr.right - uKids.at(-1).right).toFixed(1),
  hostOverflow: host.scrollWidth - host.clientWidth,
  usageOverflow: usage.scrollWidth - usage.clientWidth,
});
</script>
</body></html>`, 'utf8')
    const dumped = execFileSync(chrome, [...headlessArgs, '--disable-gpu', '--no-sandbox', '--dump-dom', `file://${htmlPath}`], { encoding: 'utf8', timeout: 20000 })
    const m = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(m, 'Headless Chrome emitted compact wing telemetry')
    const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
    assert.equal(data.notchWidth, 331, '73 + 185 + 73 = 331px symmetrical notch capsule')
    assert.equal(data.notchHeight, 32)
    assert.equal(data.leftInnerPad, 9)
    assert.equal(data.rightInnerPad, 9)
    assert.ok(data.leftOuterPad >= 9 && data.leftOuterPad <= 16, `compact left outer padding (${data.leftOuterPad}px)`)
    assert.ok(data.rightOuterPad >= 9 && data.rightOuterPad <= 16, `compact right outer padding (${data.rightOuterPad}px)`)
    assert.equal(data.hostOverflow, 0, 'left wing content does not overflow or clip')
    assert.equal(data.usageOverflow, 0, 'right wing content does not overflow or clip')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
