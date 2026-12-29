import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
/** Plan A whole-notch U-contour aura + inner wash, legacy 6px dot removal, and CI-safe headless Chrome CSSOM verification. */
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readFile } from 'node:fs/promises'
import { readWorkbenchUi } from '../scripts/read-workbench-ui.js'

const source = await readWorkbenchUi()
const css = await readFile(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8')
const builtClient = await readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8')
const { nativeIslandStyle } = vm.runInNewContext(source + '\n({ nativeIslandStyle })')

function find(node, pred) {
  if (!node || typeof node !== 'object') return undefined
  if (pred(node)) return node
  for (const ch of node.children ?? []) {
    const hit = find(ch, pred)
    if (hit) return hit
  }
  return undefined
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  for (const ch of node.children ?? []) findAll(ch, pred, acc)
  return acc
}

function createFetchResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

test('Plan A removes legacy 6px status dots, mounts U-aura layers, and propagates all 5 states on notch and expanded top strip', async () => {
  const quotaPayload = {
    fetched_at_ms: Date.now(),
    backends: [
      {
        backend: 'claude',
        source: 'local',
        windows: [{ label: '5h', window_minutes: 300, remaining_percent: 82 }],
      },
      {
        backend: 'codex',
        source: 'local',
        windows: [{ label: 'Weekly', window_minutes: 10080, remaining_percent: 44 }],
      },
    ],
  }
  const usagePayload = {
    totals: { input_tokens: 1000, output_tokens: 200, cached_tokens: 300, total_tokens: 1500, requests: 10, cost_usd: 1.25 },
    rows: [],
    timeline: [],
    devices: [],
  }

  const runMode = async (hasCamera) => {
    const state = []
    let idx = 0
    let activityState = { state: 'idle', label: '全局：所有会话空闲' }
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
      Intl, Date, Math, JSON, AbortController,
      setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
      document: rootDoc,
      fetch: async url => {
        if (url.startsWith('/api/kode/model-quota')) return createFetchResponse(200, quotaPayload)
        if (url.startsWith('/api/kode/model-usage')) return createFetchResponse(200, usagePayload)
        return createFetchResponse(404, {})
      },
    }
    const react = {
      Fragment: 'Fragment',
      createElement: (type, props, ...children) => ({
        type,
        props: props ?? {},
        children: children.flat(Infinity).filter(c => c !== false && c !== null && c !== undefined),
      }),
      useId: () => 'notch-aura-panel',
      useRef: initial => {
        if (idx >= state.length) state.push({ current: initial })
        return state[idx++]
      },
      useState: initial => {
        const slot = idx++
        if (slot >= state.length) state.push(typeof initial === 'function' ? initial() : initial)
        return [state[slot], next => { state[slot] = typeof next === 'function' ? next(state[slot]) : next }]
      },
      useEffect: fn => { effects.push(fn) },
      useLayoutEffect: fn => { effects.push(fn) },
      useSyncExternalStore: (_sub, snap) => {
        const slot = idx++
        if (slot >= state.length) state.push(snap())
        state[slot] = snap()
        return state[slot]
      },
    }
    const renderUsageIsland = vm.runInNewContext(source + '\nrenderUsageIsland', sandbox)
    const render = () => {
      idx = 0
      const tree = renderUsageIsland(react, {}, {}, {
        activity: { subscribe: () => () => {}, getSnapshot: () => activityState },
        appearance: { subscribe: () => () => {}, getSnapshot: () => ({ tokenIsland: true, tokenPeriod: 'today' }) },
      })
      while (effects.length) effects.shift()?.()
      return tree
    }

    let tree = render()
    await new Promise(r => setTimeout(r, 20))
    tree = render()

    const cases = [
      { state: 'idle', label: '全局：所有会话空闲' },
      { state: 'ongoing', label: '全局：1 个会话正在运行' },
      { state: 'running', label: '全局：1 个会话运行中' },
      { state: 'delegating', label: '全局：1 个会话委派中' },
      { state: 'awaiting', label: '全局：1 个会话等待操作' },
      { state: 'done', label: '全局：1 个会话完成未读' },
    ]

    // Expand once so non-camera hoisted top strip is present alongside collapsed notch
    find(tree, n => n.props?.className === 'kode-token-notch').props.onClick()
    render()
    tree = render()

    for (const item of cases) {
      activityState = item
      tree = render()

      const notch = find(tree, n => n.props?.className === 'kode-token-notch')
      assert.ok(notch, `camera=${hasCamera} state=${item.state}: notch exists`)
      assert.equal(notch.props['data-state'], item.state)
      assert.ok(String(notch.props['aria-label']).startsWith(item.label), 'notch preserves status semantics in aria-label')
      assert.ok(find(notch, n => n.props?.className === 'kode-notch-aura-wash' && n.props['aria-hidden'] === 'true'))
      assert.ok(find(notch, n => n.props?.className === 'kode-notch-aura-rim' && n.props['aria-hidden'] === 'true'))

      const host = find(notch, n => n.props?.className === 'kode-island-host')
      assert.equal(findAll(host, n => n.type === 'i').length, 0, 'legacy 6px dot <i> is completely removed from .kode-island-host')

      const topStrip = find(tree, n => n.props?.className === 'kode-n1-top-strip')
      if (!hasCamera) {
        assert.ok(topStrip, `non-camera state=${item.state}: hoisted top strip exists`)
        assert.equal(topStrip.props['data-state'], item.state)
        assert.equal(topStrip.props['aria-label'], item.label, 'top strip preserves status semantics in aria-label')
        assert.ok(find(topStrip, n => n.props?.className === 'kode-notch-aura-wash' && n.props['aria-hidden'] === 'true'))
        assert.ok(find(topStrip, n => n.props?.className === 'kode-notch-aura-rim' && n.props['aria-hidden'] === 'true'))
        assert.equal(find(topStrip, n => n.props?.className === 'kode-n1-top-dot'), undefined, 'legacy .kode-n1-top-dot is completely removed')
      } else {
        assert.equal(topStrip, undefined, 'physical camera mode keeps upper notch without hoisted top strip')
      }
    }
  }

  await runMode(false)
  await runMode(true)

  // Static CSS + rebuilt packages/chat/client.js sync check
  assert.doesNotMatch(css, /\.kode-island-host>i\b/)
  assert.doesNotMatch(css, /\.kode-n1-top-dot\b/)
  assert.match(css, /padding:0 1\.75px 1\.75px 1\.75px/)
  assert.match(css, /mask-composite:exclude/)
  assert.match(css, /@keyframes kode-notch-aura-stream\{from\{transform:translate3d\(0,0,0\)\}to\{transform:translate3d\(260px,0,0\)\}\}/)
  assert.match(css, /@keyframes kode-notch-aura-stream-wash\{from\{transform:translate3d\(0,0,0\)\}to\{transform:translate3d\(260px,0,0\)\}\}/)
  assert.doesNotMatch(css, /@keyframes kode-notch-aura-stream[^{]*\{[^}]*background-position/, 'notch stream keyframes must use GPU translate3d instead of background-position')
  assert.doesNotMatch(css, /kode-notch-aura-stream-dual/)
  assert.match(css, /:is\(\.kode-token-notch,\.kode-n1-top-strip\)\[data-state=delegating\]>\.kode-notch-aura-rim::before\{[^}]*will-change:transform;animation:kode-notch-aura-stream 2\.1s linear infinite/)
  assert.match(css, /:is\(\.kode-token-notch,\.kode-n1-top-strip\)\[data-state=delegating\]>\.kode-notch-aura-wash::before\{[^}]*will-change:transform;animation:kode-notch-aura-stream-wash 2\.1s linear infinite/)
  assert.match(css, /@keyframes kode-notch-aura-awaiting-beacon\{/)
  assert.match(css, /@keyframes kode-notch-aura-done-breathe\{/)
  assert.ok(builtClient.includes('kode-notch-aura-rim'), 'rebuilt packages/chat/client.js includes Plan A aura layers')
  assert.ok(builtClient.includes('kode-notch-aura-awaiting-beacon'), 'rebuilt packages/chat/client.js includes Plan A awaiting beacon')
  assert.ok(!builtClient.includes('kode-notch-aura-stream-dual'), 'rebuilt packages/chat/client.js drops legacy sparse dual stream')
  assert.ok(builtClient.includes('[data-state=delegating]>.kode-notch-aura-rim::before{content:\\"\\";position:absolute;inset:0 -260px;pointer-events:none;background-image:linear-gradient(90deg,rgba(167,139,250,.24)'), 'rebuilt packages/chat/client.js aligns delegating rim with GPU-composited continuous violet stream')
  assert.ok(!builtClient.includes('@keyframes kode-notch-aura-stream{from{background-position'), 'rebuilt packages/chat/client.js drops background-position stream animation')
  assert.ok(!builtClient.includes('.kode-n1-top-dot{'), 'rebuilt packages/chat/client.js drops legacy top-dot styles')
  assert.ok(!builtClient.includes('.kode-island-host>i{'), 'rebuilt packages/chat/client.js drops legacy host-dot styles')
})

const CHROME_PATH = resolveChrome()

test('headless Chrome CSSOM: Plan A U-contour bounds, 5-state motion grammar, physical/non-camera modes, narrow cold-start width, and prefers-reduced-motion', { skip: !CHROME_PATH }, async () => {
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-notch-whole-aura-' })

  let ws
  try {
    const port = chrome.port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`).then(r => r.json())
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
    // Explicit CI guard: macos-15 headless VM may default to prefers-reduced-motion: reduce.
    await cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    })
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 320, deviceScaleFactor: 2, mobile: false })

    const { frameTree } = await cdp('Page.getFrameTree')
    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>${css}\n${nativeIslandStyle}</style>
</head>
<body>
  <div class="kode-token-rail" data-dsh="true" id="rail">
    <button type="button" class="kode-token-notch" id="notch" data-state="ongoing" aria-expanded="false" aria-label="全局：1 个会话正在运行；今日 tokens：485.6M">
      <span class="kode-notch-aura-wash" aria-hidden="true"></span>
      <span class="kode-notch-aura-rim" aria-hidden="true"></span>
      <span class="kode-token-notch-grid">
        <span class="kode-island-host">
          <span class="kode-c2-halo" data-backend="claude"></span>
          <span class="kode-c2-halo" data-backend="codex"></span>
        </span>
        <span class="kode-island-camera-gap" aria-hidden="true"></span>
        <span class="kode-island-usage">
          <span class="kode-island-token-stack"><strong>485.6M</strong><span class="kode-island-period-label">今日</span></span>
        </span>
      </span>
    </button>
    <div class="kode-n1-top-strip" id="strip" data-open="true" data-state="ongoing" aria-label="全局：1 个会话正在运行">
      <span class="kode-notch-aura-wash" aria-hidden="true"></span>
      <span class="kode-notch-aura-rim" aria-hidden="true"></span>
      <span class="kode-n1-top-left">
        <div class="kode-n1-tabs">
          <button type="button" class="kode-n1-tab" aria-selected="true"><span class="kode-c2-halo" data-backend="claude"></span><span class="kode-n1-tab-label">Claude</span></button>
        </div>
      </span>
      <button type="button" class="kode-n1-top-readout"><span class="kode-island-token-stack"><strong>485.6M</strong><span class="kode-island-period-label">今日</span></span></button>
    </div>
  </div>
</body>
</html>`
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const probeAllStates = async (cameraMode) => evalJson(`(() => {
      document.documentElement.setAttribute('data-kode-menu-camera', ${JSON.stringify(String(cameraMode))});
      const notch = document.getElementById('notch');
      const strip = document.getElementById('strip');
      const states = ['idle', 'ongoing', 'running', 'delegating', 'awaiting', 'done'];
      const results = {};
      for (const st of states) {
        notch.setAttribute('data-state', st);
        strip.setAttribute('data-state', st);
        void notch.offsetWidth;
        const nRect = notch.getBoundingClientRect();
        const nRim = notch.querySelector(':scope > .kode-notch-aura-rim');
        const nWash = notch.querySelector(':scope > .kode-notch-aura-wash');
        const sRim = strip.querySelector(':scope > .kode-notch-aura-rim');
        const sWash = strip.querySelector(':scope > .kode-notch-aura-wash');
        for (const el of [nRim, nWash, sRim, sWash]) {
          el.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish());
        }
        const rRect = nRim.getBoundingClientRect();
        const wRect = nWash.getBoundingClientRect();
        const csRim = getComputedStyle(nRim);
        const csRimBefore = getComputedStyle(nRim, '::before');
        const csWash = getComputedStyle(nWash);
        const csWashBefore = getComputedStyle(nWash, '::before');
        const sRect = strip.getBoundingClientRect();
        const sRectRim = sRim.getBoundingClientRect();
        const csStripRim = getComputedStyle(sRim);
        const csStripRimBefore = getComputedStyle(sRim, '::before');
        results[st] = {
          legacyHostDots: notch.querySelectorAll('.kode-island-host > i').length,
          legacyTopDots: strip.querySelectorAll('.kode-n1-top-dot').length,
          notchRect: { left: nRect.left, top: nRect.top, right: nRect.right, bottom: nRect.bottom, width: nRect.width, height: nRect.height },
          rimRect: { left: rRect.left, top: rRect.top, right: rRect.right, bottom: rRect.bottom },
          washRect: { left: wRect.left, top: wRect.top, right: wRect.right, bottom: wRect.bottom },
          rimPadding: [csRim.paddingTop, csRim.paddingRight, csRim.paddingBottom, csRim.paddingLeft],
          rimMaskComposite: csRim.maskComposite || csRim.webkitMaskComposite,
          rimOpacity: parseFloat(csRim.opacity),
          rimAnimationName: csRimBefore.content !== 'none' && csRimBefore.animationName !== 'none' ? csRimBefore.animationName : csRim.animationName,
          rimAnimationDuration: csRimBefore.content !== 'none' && csRimBefore.animationName !== 'none' ? csRimBefore.animationDuration : csRim.animationDuration,
          rimBackgroundSize: csRimBefore.content !== 'none' && csRimBefore.backgroundSize !== 'auto' ? csRimBefore.backgroundSize : csRim.backgroundSize,
          rimWillChange: csRimBefore.content !== 'none' ? csRimBefore.willChange : csRim.willChange,
          rimTransform: csRim.transform,
          washAnimationName: csWashBefore.content !== 'none' && csWashBefore.animationName !== 'none' ? csWashBefore.animationName : csWash.animationName,
          washAnimationDuration: csWashBefore.content !== 'none' && csWashBefore.animationName !== 'none' ? csWashBefore.animationDuration : csWash.animationDuration,
          stripRect: { left: sRect.left, top: sRect.top, right: sRect.right, bottom: sRect.bottom },
          stripRimRect: { left: sRectRim.left, top: sRectRim.top, right: sRectRim.right, bottom: sRectRim.bottom },
          stripRimAnimationName: csStripRimBefore.content !== 'none' && csStripRimBefore.animationName !== 'none' ? csStripRimBefore.animationName : csStripRim.animationName,
          stripRimAnimationDuration: csStripRimBefore.content !== 'none' && csStripRimBefore.animationName !== 'none' ? csStripRimBefore.animationDuration : csStripRim.animationDuration,
          stripRimPadding: [csStripRim.paddingTop, csStripRim.paddingRight, csStripRim.paddingBottom, csStripRim.paddingLeft],
        };
      }
      return results;
    })()`)

    const assertInside = (child, parent, label) => {
      assert.ok(child.left >= parent.left - 0.5, `${label}: left ${child.left} >= ${parent.left}`)
      assert.ok(child.top >= parent.top - 0.5, `${label}: top ${child.top} >= ${parent.top}`)
      assert.ok(child.right <= parent.right + 0.5, `${label}: right ${child.right} <= ${parent.right}`)
      assert.ok(child.bottom <= parent.bottom + 0.5, `${label}: bottom ${child.bottom} <= ${parent.bottom}`)
    }

    for (const cameraMode of [true, false]) {
      const modeTag = cameraMode ? 'camera' : 'non-camera'
      const data = await probeAllStates(cameraMode)

      if (cameraMode) {
        assert.equal(Math.round(data.ongoing.notchRect.width), 417, 'camera notch preserves 116 + 185 + 116 = 417px geometry')
      }

      for (const st of Object.keys(data)) {
        const entry = data[st]
        assert.equal(entry.legacyHostDots, 0, `${modeTag}/${st}: no .kode-island-host > i`)
        assert.equal(entry.legacyTopDots, 0, `${modeTag}/${st}: no .kode-n1-top-dot`)
        assertInside(entry.rimRect, entry.notchRect, `${modeTag}/${st} notch rim`)
        assertInside(entry.washRect, entry.notchRect, `${modeTag}/${st} notch wash`)
        assertInside(entry.stripRimRect, entry.stripRect, `${modeTag}/${st} strip rim`)
      }

      // idle: pure black, zero animation
      assert.equal(data.idle.rimOpacity, 0, `${modeTag}/idle: rim opacity is 0`)
      assert.equal(data.idle.rimAnimationName, 'none', `${modeTag}/idle: rim animation is none`)
      assert.equal(data.idle.washAnimationName, 'none', `${modeTag}/idle: wash animation is none`)
      assert.equal(data.idle.stripRimAnimationName, 'none', `${modeTag}/idle: strip rim animation is none`)

      // ongoing & running (Blue): single-strand kinetic flow, 260px wavelength, U-rim padding
      for (const st of ['ongoing', 'running']) {
        assert.deepEqual(data[st].rimPadding, ['0px', '1.75px', '1.75px', '1.75px'], `${modeTag}/${st}: U-rim padding 0 1.75px 1.75px 1.75px`)
        assert.deepEqual(data[st].stripRimPadding, ['0px', '1.75px', '1.75px', '1.75px'], `${modeTag}/${st}: strip U-rim padding`)
        assert.match(String(data[st].rimMaskComposite), /exclude|xor/, `${modeTag}/${st}: mask-composite carves hollow U-rim`)
        assert.equal(data[st].rimAnimationName, 'kode-notch-aura-stream', `${modeTag}/${st}: single-strand stream`)
        assert.equal(data[st].rimAnimationDuration, '2.1s', `${modeTag}/${st}: 2.1s stream cycle`)
        assert.equal(data[st].rimBackgroundSize, '260px 100%', `${modeTag}/${st}: 260px wavelength spans 185px camera gap`)
        assert.equal(data[st].stripRimAnimationName, 'kode-notch-aura-stream', `${modeTag}/${st}: strip reuses stream animation`)
      }

      // delegating (Purple): aligned with running blue single-strand kinetic flow, 260px wavelength, 2.1s + flowing wash
      assert.equal(data.delegating.rimAnimationName, 'kode-notch-aura-stream', `${modeTag}/delegating: continuous single-strand violet stream aligned with running`)
      assert.equal(data.delegating.rimAnimationDuration, '2.1s', `${modeTag}/delegating: 2.1s stream cycle aligned with running`)
      assert.equal(data.delegating.rimBackgroundSize, '260px 100%', `${modeTag}/delegating: single continuous 260px wavelength`)
      assert.equal(data.delegating.washAnimationName, 'kode-notch-aura-stream-wash', `${modeTag}/delegating: flowing inner wash aligned with running`)
      assert.equal(data.delegating.washAnimationDuration, '2.1s', `${modeTag}/delegating: 2.1s wash cycle`)
      assert.equal(data.delegating.stripRimAnimationName, 'kode-notch-aura-stream', `${modeTag}/delegating: strip reuses continuous stream`)

      // awaiting (Yellow): stationary 2.2s double-beat beacon, NEVER streaming/spinning
      assert.equal(data.awaiting.rimAnimationName, 'kode-notch-aura-awaiting-beacon', `${modeTag}/awaiting: stationary beacon pulse`)
      assert.equal(data.awaiting.rimAnimationDuration, '2.2s', `${modeTag}/awaiting: 2.2s double-beat cycle`)
      assert.equal(data.awaiting.washAnimationName, 'kode-notch-aura-awaiting-wash', `${modeTag}/awaiting: stationary wash pulse`)
      assert.equal(data.awaiting.rimTransform, 'none', `${modeTag}/awaiting: zero rotation/transform`)
      assert.equal(data.awaiting.stripRimAnimationName, 'kode-notch-aura-awaiting-beacon', `${modeTag}/awaiting: strip reuses beacon`)

      // done (Green): stationary 3.8s gentle breathe, NEVER streaming/spinning
      assert.equal(data.done.rimAnimationName, 'kode-notch-aura-done-breathe', `${modeTag}/done: stationary soft breathe`)
      assert.equal(data.done.rimAnimationDuration, '3.8s', `${modeTag}/done: 3.8s breathe cycle`)
      assert.equal(data.done.washAnimationName, 'kode-notch-aura-done-wash', `${modeTag}/done: stationary wash breathe`)
      assert.equal(data.done.rimTransform, 'none', `${modeTag}/done: zero rotation/transform`)
      assert.equal(data.done.stripRimAnimationName, 'kode-notch-aura-done-breathe', `${modeTag}/done: strip reuses breathe`)
    }

    // Verify streaming states strictly flow left-to-right via GPU transform translate3d (0px -> 260px), never background-position
    const streamKeyframes = await evalJson(`(() => {
      const notch = document.getElementById('notch');
      const rim = notch.querySelector(':scope > .kode-notch-aura-rim');
      const wash = notch.querySelector(':scope > .kode-notch-aura-wash');
      const inspectEl = el => el.getAnimations({ subtree: true }).map(a => ({
        name: a.animationName,
        pseudo: a.effect?.pseudoElement ?? null,
        frames: a.effect.getKeyframes().map(kf => ({
          offset: kf.computedOffset,
          transform: kf.transform ?? '',
          bgPos: kf.backgroundPositionX ?? kf.backgroundPosition ?? '',
        })),
      }));
      const out = {};
      for (const st of ['ongoing', 'running', 'delegating']) {
        notch.setAttribute('data-state', st);
        void notch.offsetWidth;
        out[st] = { rim: inspectEl(rim), wash: inspectEl(wash) };
      }
      return out;
    })()`)
    const parseTranslateX = raw => {
      const m = String(raw).match(/translate3d\(\s*(-?[\d.]+)px/)
      return m ? parseFloat(m[1]) : NaN
    }
    for (const [label, anims] of [
      ['ongoing rim', streamKeyframes.ongoing.rim],
      ['ongoing wash', streamKeyframes.ongoing.wash],
      ['running rim', streamKeyframes.running.rim],
      ['delegating rim', streamKeyframes.delegating.rim],
      ['delegating wash', streamKeyframes.delegating.wash],
    ]) {
      assert.equal(anims.length, 1, `${label}: single streaming animation`)
      assert.equal(anims[0].pseudo, '::before', `${label}: GPU transform layer lives on ::before`)
      assert.equal(anims[0].frames[0].bgPos, '', `${label}: never animates background-position`)
      const fromX = parseTranslateX(anims[0].frames[0].transform)
      const toX = parseTranslateX(anims[0].frames.at(-1).transform)
      assert.equal(fromX, 0, `${label}: starts at translate3d(0px,0,0)`)
      assert.equal(toX, 260, `${label}: ends at translate3d(260px,0,0) for seamless 260px wavelength`)
    }

    // Verify awaiting & done keyframes strictly animate opacity only (zero background-position / transform motion)
    const stationaryKeyframes = await evalJson(`(() => {
      const notch = document.getElementById('notch');
      const rim = notch.querySelector(':scope > .kode-notch-aura-rim');
      const inspect = state => {
        notch.setAttribute('data-state', state);
        void notch.offsetWidth;
        const anims = rim.getAnimations();
        return anims.map(a => ({
          name: a.animationName,
          props: [...new Set(a.effect.getKeyframes().flatMap(kf => Object.keys(kf).filter(k => !['offset', 'computedOffset', 'easing', 'composite'].includes(k))))],
        }));
      };
      return { awaiting: inspect('awaiting'), done: inspect('done') };
    })()`)
    assert.deepEqual(stationaryKeyframes.awaiting, [{ name: 'kode-notch-aura-awaiting-beacon', props: ['opacity'] }], 'awaiting animates opacity only (no flow/spin)')
    assert.deepEqual(stationaryKeyframes.done, [{ name: 'kode-notch-aura-done-breathe', props: ['opacity'] }], 'done animates opacity only (no flow/spin)')

    // Narrow 96px cold-start viewport in non-camera mode: host & usage resist flex compression
    await cdp('Emulation.setDeviceMetricsOverride', { width: 96, height: 32, deviceScaleFactor: 2, mobile: false })
    const narrowMetrics = await evalJson(`(() => {
      document.documentElement.setAttribute('data-kode-menu-camera', 'false');
      document.getElementById('strip').style.display = 'none';
      const notch = document.getElementById('notch');
      notch.setAttribute('data-state', 'ongoing');
      void notch.offsetWidth;
      const host = notch.querySelector('.kode-island-host');
      const usage = notch.querySelector('.kode-island-usage');
      return {
        hostFlexShrink: getComputedStyle(host).flexShrink,
        usageFlexShrink: getComputedStyle(usage).flexShrink,
        hostWidth: Math.max(host.getBoundingClientRect().width, host.scrollWidth),
        usageWidth: Math.max(usage.getBoundingClientRect().width, usage.scrollWidth),
      };
    })()`)
    assert.equal(narrowMetrics.hostFlexShrink, '0', 'narrow cold-start host never flex-shrinks')
    assert.equal(narrowMetrics.usageFlexShrink, '0', 'narrow cold-start usage never flex-shrinks')
    assert.ok(narrowMetrics.hostWidth >= 50, `narrow cold-start preserves full two-halo host width (${narrowMetrics.hostWidth}px)`)
    assert.ok(narrowMetrics.usageWidth >= 30, `narrow cold-start preserves full token usage width (${narrowMetrics.usageWidth}px)`)

    // Restore 640px viewport and verify prefers-reduced-motion: reduce static degradation, then restore no-preference
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 320, deviceScaleFactor: 2, mobile: false })
    await cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    })
    const reducedData = await evalJson(`(() => {
      const strip = document.getElementById('strip');
      strip.style.display = '';
      const notch = document.getElementById('notch');
      const rim = notch.querySelector(':scope > .kode-notch-aura-rim');
      const wash = notch.querySelector(':scope > .kode-notch-aura-wash');
      const out = {};
      for (const st of ['ongoing', 'running', 'delegating', 'awaiting', 'done']) {
        notch.setAttribute('data-state', st);
        void notch.offsetWidth;
        const csRim = getComputedStyle(rim);
        const csWash = getComputedStyle(wash);
        out[st] = {
          rimAnim: csRim.animationName,
          washAnim: csWash.animationName,
          rimOpacity: parseFloat(csRim.opacity),
          rimBgImage: csRim.backgroundImage,
        };
      }
      return out;
    })()`)
    for (const st of ['ongoing', 'running', 'delegating', 'awaiting', 'done']) {
      assert.equal(reducedData[st].rimAnim, 'none', `reduced-motion ${st}: rim animation disabled`)
      assert.equal(reducedData[st].washAnim, 'none', `reduced-motion ${st}: wash animation disabled`)
      assert.ok(reducedData[st].rimOpacity >= 0.75, `reduced-motion ${st}: static semantic rim stays visible (${reducedData[st].rimOpacity})`)
      assert.match(reducedData[st].rimBgImage, /linear-gradient/, `reduced-motion ${st}: preserves semantic static rim color`)
    }

    // Restore no-preference and confirm animations resume cleanly
    await cdp('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }],
    })
    const restoredAnim = await evalJson(`(() => {
      const notch = document.getElementById('notch');
      notch.setAttribute('data-state', 'ongoing');
      void notch.offsetWidth;
      return getComputedStyle(notch.querySelector(':scope > .kode-notch-aura-rim'), '::before').animationName;
    })()`)
    assert.equal(restoredAnim, 'kode-notch-aura-stream', 'restoring prefers-reduced-motion: no-preference resumes Plan A stream animation')
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
