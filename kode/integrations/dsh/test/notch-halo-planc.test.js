import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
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
  assert.equal(nonCam.find(quotaSec, n => n.type === 'svg'), undefined, 'zero SVGs in quota section by default')

  const editBtn = nonCam.find(quotaSec, n => n.props?.className === 'kode-n1-ring-edit-btn')
  assert.ok(editBtn, 'compact ✎ edit button sits beside 筛选用量')
  editBtn.props.onClick()
  tree = nonCam.render()
  const popover = nonCam.find(tree, n => n.props?.className === 'kode-n1-ring-popover')
  assert.ok(popover, 'clicking edit opens Plan C zoomed anatomy popover')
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
  const chrome = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', process.env.CHROME_PATH].find(p => p && existsSync(p))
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

// Switch html to physical camera mode and verify DSH dark notch (#050608) stays visible/untouched
document.documentElement.setAttribute('data-kode-menu-camera', 'true');
notch.setAttribute('aria-expanded', 'true');
const camBg = getComputedStyle(notch).backgroundColor;
const camOpacity = getComputedStyle(notch).opacity;

document.getElementById('out').textContent = JSON.stringify({
  stripHeight: csStrip.height,
  stripTop: csStrip.top,
  panelPaddingTop: csPanel.paddingTop,
  haloHeight: Math.round(haloRect.height),
  expandCounts,
  collapseCounts,
  camBg,
  camOpacity,
});
</script>
</body></html>`, 'utf8')
    const dumped = execFileSync(chrome, ['--headless=new', '--disable-gpu', '--no-sandbox', '--dump-dom', `file://${htmlPath}`], { encoding: 'utf8', timeout: 20000 })
    const m = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(m, 'Headless Chrome emitted layout & animation telemetry')
    const data = JSON.parse(m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))
    assert.equal(data.stripHeight, '34px')
    assert.equal(data.stripTop, '0px')
    assert.equal(data.panelPaddingTop, '40px')
    assert.equal(data.haloHeight, 23)
    assert.deepEqual(data.expandCounts, { strip: 1, halo: 1 })
    assert.deepEqual(data.collapseCounts, { notch: 1, notchHalo: 1 })
    assert.equal(data.camBg, 'rgb(5, 6, 8)')
    assert.equal(data.camOpacity, '1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
