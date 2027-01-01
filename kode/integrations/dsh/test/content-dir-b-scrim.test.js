import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const stylesSource = readSection('styles.js')
const paStylesSource = read('../src/agent-client/pa-styles.js')
const appearanceSource = read('../src/agent-client/session-appearance.js')
const partnerCss = read('../src/agent-client/styles-partner.css')
const messagesTable = JSON.parse(read('../locale/table/messages.json'))

function extractTemplateBlocks(source) {
  const blocks = []
  let idx = 0
  while (true) {
    const start = source.indexOf('`', idx)
    if (start < 0) break
    let pos = start + 1
    while (pos < source.length) {
      if (source[pos] === '\\') { pos += 2; continue }
      if (source[pos] === '`') break
      pos += 1
    }
    const raw = source.slice(start, pos + 1).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => (name.includes('Size') ? '16' : ''))
    blocks.push(new Function(`return ${raw}`)())
    idx = pos + 1
  }
  return blocks.join('\n')
}

function evalSlice(code, globals, exports) {
  const keys = Object.keys(globals)
  const fn = new Function(...keys, `${code}\nreturn { ${exports.join(', ')} };`)
  return fn(...keys.map(k => globals[k]))
}

test('Direction B contract: uniform scrim tokens, zero 90deg corridor, 8-language i18n, and PR #454 P3 duplicate badge cleanup', async () => {
  const built = await readAgentClientSource()

  assert.match(built, /@property --kode-scene-scrim-alpha\{syntax:"<number>";inherits:true;initial-value:0\.84\}/)
  assert.match(built, /:root\{--kode-reading-mask-alpha:0\.84\}/)
  assert.match(built, /body\[data-ds-dark-theme\]\{--kode-reading-mask-alpha:0\.82\}/)
  assert.match(built, /:root\[data-kode-reading-mask="airy"\][^{]*\{--kode-reading-mask-alpha:0\.56\}/)
  assert.match(built, /:root\[data-kode-reading-mask="comfort"\][^{]*\{--kode-reading-mask-alpha:0\.90\}/)
  assert.match(built, /\[data-conversation-content\]\[data-content-phase="hero"\]\[data-kode-scene\]\{[^}]*--kode-scene-scrim-alpha:0/)
  assert.match(built, /transition:--kode-scene-scrim-alpha 320ms cubic-bezier\(\.22,1,\.36,1\)/)
  assert.doesNotMatch(built, /--kode-scene-corridor-edge|--kode-scene-corridor-center/, 'legacy 90deg reading corridor variables removed')
  assert.doesNotMatch(built, /\[data-conversation-content\]\[data-content-phase="hero"\][^{]*\{[^}]*radial-gradient\(/, 'Hero drops radial-gradient vignette for 0% full-open wallpaper')
  assert.doesNotMatch(built, /\.kode-scene-video(?:\[data-scene-mode="motion"\])?::after\{[^}]*linear-gradient\(90deg,/, 'motion video ::after drops 90deg corridor')

  // PR #454 P3 cleanup: duplicate .kode-account-icon-badge rule removed from @media(prefers-contrast:more)
  const contrastBlock = partnerCss.slice(partnerCss.indexOf('@media(prefers-contrast:more){'))
  const badgeRulesInContrast = contrastBlock.match(/\.kode-account-icon-badge,body\[data-ds-dark-theme\] \.kode-account-icon-badge\{/g) || []
  assert.equal(badgeRulesInContrast.length, 1, 'prefers-contrast:more keeps exactly one .kode-account-icon-badge rule (PR #454 P3 duplicate removed)')

  // All 8 languages present for new Reading Mask UI copy
  const newKeys = [
    '阅读遮罩浓度',
    '控制对话内容区微雾底罩的透明度（仅启用壁纸时生效）',
    '通透',
    '平衡',
    '护眼',
    '通透（56%）',
    '平衡（默认 · 暗 82% / 亮 84%）',
    '护眼（90%）',
  ]
  for (const key of newKeys) {
    const row = messagesTable.messages[key]
    assert.ok(row, `messages.json defines "${key}"`)
    for (const lang of ['en', 'ja', 'es', 'fr', 'de', 'ru', 'pt']) {
      assert.equal(typeof row[lang], 'string', `"${key}" provides ${lang} translation`)
      assert.ok(row[lang].trim().length > 0, `"${key}" ${lang} translation is non-empty`)
    }
  }
})

test('reading mask 3-tier preference: localStorage persistence, DOM/theme sync, SSR safety, and ReadingMaskControl gating', () => {
  const start = appearanceSource.indexOf('  const READING_MASK_STORAGE_KEY =')
  const end = appearanceSource.indexOf('  const emptyAvatarStatuses =', start)
  assert.ok(start >= 0 && end > start, 'located reading mask implementation slice in session-appearance.js')
  const slice = appearanceSource.slice(start, end)

  // 1. SSR / no-DOM / failing localStorage safety
  const ssrEnv = evalSlice(slice, {
    kodeInterfaceService: () => undefined,
    localStorage: { getItem() { throw new Error('denied') }, setItem() { throw new Error('denied') } },
    document: undefined,
    window: undefined,
    MutationObserver: undefined,
    kodeT: s => s,
    h: (tag, props, ...children) => ({ tag, props, children }),
    useSyncExternalStore: (_, get) => get(),
    useEffect: () => {},
    useCallback: fn => fn,
    useRef: v => ({ current: v }),
    useBackgroundPreference: () => ['still', () => {}],
  }, ['readingMaskPreference', 'setReadingMaskPreference', 'syncReadingMaskDom', 'installReadingMaskSync', 'ReadingMaskControl'])

  assert.equal(ssrEnv.readingMaskPreference(), 'balanced')
  assert.deepEqual(ssrEnv.syncReadingMaskDom('airy'), { mode: 'airy', alpha: 0.56 })
  assert.equal(ssrEnv.setReadingMaskPreference('comfort'), 'comfort')
  assert.doesNotThrow(() => ssrEnv.installReadingMaskSync({ effect(fn) { fn() } }))

  // 2. Full DOM + localStorage persistence + dark/light MutationObserver sync + ReadingMaskControl disabled when off
  const makeTarget = (attrs = {}) => {
    const attrMap = new Map(Object.entries(attrs))
    const styleMap = new Map()
    return {
      getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => { attrMap.set(k, String(v)) },
      removeAttribute: k => { attrMap.delete(k) },
      hasAttribute: k => attrMap.has(k),
      style: {
        setProperty: (k, v) => { styleMap.set(k, String(v)) },
        getPropertyValue: k => styleMap.get(k) ?? '',
      },
    }
  }
  const storage = new Map()
  const listeners = new Map()
  let observerCb = null
  let observerDisconnected = false
  const fakeDoc = {
    documentElement: makeTarget(),
    body: makeTarget(),
    defaultView: {
      addEventListener: (ev, fn) => { (listeners.get(ev) ?? listeners.set(ev, new Set()).get(ev)).add(fn) },
      removeEventListener: (ev, fn) => { listeners.get(ev)?.delete(fn) },
      dispatchEvent: ev => { for (const fn of listeners.get(ev.type) ?? []) fn(ev) },
    },
  }
  const env = evalSlice(slice, {
    kodeInterfaceService: () => undefined,
    localStorage: {
      getItem: k => (storage.has(k) ? storage.get(k) : null),
      setItem: (k, v) => { storage.set(k, String(v)) },
    },
    document: fakeDoc,
    window: fakeDoc.defaultView,
    Event: class { constructor(type) { this.type = type } },
    MutationObserver: class {
      constructor(cb) { observerCb = cb }
      observe() {}
      disconnect() { observerDisconnected = true }
    },
    kodeT: s => s,
    h: (tag, props, ...children) => ({ tag, props, children: children.flat() }),
    useSyncExternalStore: (_, get) => get(),
    useEffect: fn => { fn() },
    useCallback: fn => fn,
    useRef: v => ({ current: v }),
    useBackgroundPreference: () => ['still', () => {}],
  }, ['readingMaskPreference', 'setReadingMaskPreference', 'syncReadingMaskDom', 'installReadingMaskSync', 'ReadingMaskControl'])

  let cleanup
  env.installReadingMaskSync({ effect(fn) { cleanup = fn() } }, fakeDoc)
  // Default balanced light -> 0.84
  assert.equal(fakeDoc.documentElement.getAttribute('data-kode-reading-mask'), 'balanced')
  assert.equal(fakeDoc.body.getAttribute('data-kode-reading-mask'), 'balanced')
  assert.equal(fakeDoc.documentElement.style.getPropertyValue('--kode-reading-mask-alpha'), '0.84')
  assert.equal(fakeDoc.body.style.getPropertyValue('--kode-reading-mask-alpha'), '0.84')

  // Switching body to dark theme automatically updates balanced alpha 0.84 -> 0.82
  fakeDoc.body.setAttribute('data-ds-dark-theme', '')
  observerCb?.()
  assert.equal(fakeDoc.documentElement.style.getPropertyValue('--kode-reading-mask-alpha'), '0.82')
  assert.equal(fakeDoc.body.style.getPropertyValue('--kode-reading-mask-alpha'), '0.82')

  // Switching to airy (0.56) persists to localStorage and syncs DOM immediately
  env.setReadingMaskPreference('airy', fakeDoc)
  assert.equal(storage.get('kode.reading-mask'), 'airy')
  assert.equal(fakeDoc.documentElement.getAttribute('data-kode-reading-mask'), 'airy')
  assert.equal(fakeDoc.body.getAttribute('data-kode-reading-mask'), 'airy')
  assert.equal(fakeDoc.documentElement.style.getPropertyValue('--kode-reading-mask-alpha'), '0.56')
  assert.equal(fakeDoc.body.style.getPropertyValue('--kode-reading-mask-alpha'), '0.56')

  // Switching to comfort (0.90) persists to localStorage and survives simulated reload
  env.setReadingMaskPreference('comfort', fakeDoc)
  assert.equal(storage.get('kode.reading-mask'), 'comfort')
  assert.equal(env.readingMaskPreference(), 'comfort')
  assert.equal(fakeDoc.body.style.getPropertyValue('--kode-reading-mask-alpha'), '0.9')

  // ReadingMaskControl disables all 3 buttons when wallpaper is off, enables when still/motion
  const offTree = env.ReadingMaskControl({ backgroundMode: 'off' })
  assert.equal(offTree.props['data-disabled'], 'true')
  const offButtons = offTree.children[1].children
  assert.equal(offButtons.length, 3)
  assert.ok(offButtons.every(b => b.props.disabled === true), 'all 3 reading mask options disabled when wallpaper is off')

  const stillTree = env.ReadingMaskControl({ backgroundMode: 'still' })
  assert.equal(stillTree.props['data-disabled'], undefined)
  const stillButtons = stillTree.children[1].children
  assert.ok(stillButtons.every(b => b.props.disabled === false), 'all 3 reading mask options enabled when wallpaper is still')
  assert.equal(stillButtons[2].props['aria-pressed'], true, 'comfort option marked aria-pressed=true')
  stillButtons[1].props.onClick()
  assert.equal(storage.get('kode.reading-mask'), 'balanced')
  assert.equal(fakeDoc.body.style.getPropertyValue('--kode-reading-mask-alpha'), '0.82')

  cleanup?.()
  assert.equal(observerDisconnected, true, 'MutationObserver disconnects cleanly on dispose')
})

test('headless Chrome: Direction B Hero 0% -> Active uniform mist, 3-tier alpha, L2 bubbles & changed-files/Deliverables WCAG AA, L3 <pre>, and a11y fallbacks', { skip: !CHROME_PATH, timeout: 60000 }, async () => {
  const fullCss = `${extractTemplateBlocks(stylesSource)}\n${extractTemplateBlocks(paStylesSource)}`
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-dir-b-scrim-' })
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
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text)
      return res.result.value
    }

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  *, *::before, *::after { box-sizing: border-box; }
  :root, body {
    --dsw-alias-bg-base: rgb(255, 255, 255);
    --dsw-alias-bg-layer-1: rgb(255, 255, 255);
    --dsw-alias-bg-layer-2: rgb(255, 255, 255);
    --dsw-alias-bg-module-platform: rgb(244, 245, 247);
    --dsw-alias-card-fill: rgb(245, 247, 250);
    --dsw-alias-card-fill-hover: rgb(235, 238, 242);
    --dsw-specific-bubble: rgb(238, 243, 252);
    --dsw-alias-label-primary: rgb(19, 24, 35);
    --dsw-alias-label-secondary: rgb(81, 92, 112);
    --dsw-alias-label-tertiary: rgb(115, 127, 148);
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.16);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.10);
    --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
    --dsw-radius-lg: 12px;
    --dsw-radius-xl: 18px;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: rgb(18, 21, 31);
    --dsw-alias-bg-layer-1: rgb(28, 32, 44);
    --dsw-alias-bg-layer-2: rgb(35, 39, 52);
    --dsw-alias-bg-module-platform: rgb(40, 44, 58);
    --dsw-alias-card-fill: rgb(32, 36, 48);
    --dsw-alias-card-fill-hover: rgb(42, 46, 60);
    --dsw-specific-bubble: rgb(44, 44, 46);
    --dsw-alias-label-primary: rgb(237, 241, 247);
    --dsw-alias-label-secondary: rgb(165, 176, 194);
    --dsw-alias-label-tertiary: rgb(125, 136, 156);
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.20);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
    --dsw-alias-appearance-selected-border: rgb(148, 163, 184);
  }
  /* Simulate upstream ChangedFiles & Deliverables base solid fills */
  [data-changed-files] { background: var(--dsw-alias-bg-layer-1); border: 0.5px solid var(--dsw-alias-border-l2); }
  [data-presented-file] { background: var(--deliverable-fill, var(--dsw-alias-card-fill)); border: 0.5px solid var(--dsw-alias-border-l1); }
  [data-presented-file]:hover { background: var(--deliverable-hover, var(--dsw-alias-card-fill-hover)); }
  .ve6bba_bubble { background: var(--dsw-specific-bubble); padding: 10px 16px; border-radius: 18px; color: var(--dsw-alias-label-primary); }
  ${fullCss}
</style>
</head>
<body>
  <div id="conv" data-conversation-content="" data-content-phase="hero" data-kode-scene="aurora"
    style="position:relative;width:1200px;height:700px;--kode-scene-image:linear-gradient(135deg,#ffffff 0%,#000000 100%);">
    <div id="scene-video" class="kode-scene-video" data-scene-mode="motion" aria-hidden="true"></div>
    <div class="HeroShell_headline" id="hero-headline">Good afternoon</div>
    <button class="HeroShell_workspace" id="hero-workspace" type="button">kode</button>
    <div id="bubble-normal" class="ve6bba_bubble" data-message-bubble="">Normal user bubble</div>
    <div id="bubble-remote" class="kode-remote-user-bubble" data-kode-user-bubble="true">Remote user bubble</div>
    <div id="bubble-class" class="UserMessageBubble_bubble" style="color:var(--dsw-alias-label-primary)">Class user bubble</div>
    <div id="changed-card" data-changed-files="">
      <button type="button" class="ChangedFiles_header">
        <span class="ChangedFiles_tile">F</span>
        <span class="ChangedFiles_titles">
          <span class="ChangedFiles_title">已编辑 3 个文件</span>
          <span id="cf-stat" class="ChangedFiles_stat">
            <span id="cf-added" class="ChangedFiles_added">+142</span>
            <span id="cf-deleted" class="ChangedFiles_deleted">-38</span>
          </span>
        </span>
      </button>
      <ul class="ChangedFiles_list">
        <li><button type="button" id="cf-row" class="ChangedFiles_row">
          <span class="ChangedFiles_path">styles-scene-sidebar.css</span>
          <span id="cf-counts" class="ChangedFiles_counts">
            <span id="cf-row-add" class="ChangedFiles_added">+64</span>
            <span id="cf-row-del" class="ChangedFiles_deleted">-18</span>
          </span>
        </button></li>
      </ul>
      <pre id="cf-pre"><code>const scrim = '--kode-reading-mask-alpha';</code></pre>
    </div>
    <div data-presented-files-row="">
      <div id="deliverable-card" data-presented-file="">
        <span class="Deliverables_fileIcon">D</span>
        <span class="Deliverables_fileName">design-spec.md</span>
        <span id="deliverable-desc" data-presented-description="">12 KB · Updated just now</span>
      </div>
    </div>
    <div data-markdown-variant="compact">
      <pre id="md-pre"><code>export const alpha = 0.82;</code></pre>
    </div>
  </div>
  <div id="pa-page" class="kode-pa-page">
    <section id="pa-chat" class="kode-pa-chat-panel" data-empty="true" data-kode-scene="aurora"
      style="position:relative;width:800px;height:400px;--kode-scene-image:linear-gradient(135deg,#fff,#000);">
      <div class="kode-pa-turn-user">
        <div id="bubble-pa" class="ve6bba_bubble kode-pa-user-bubble">PA user bubble</div>
      </div>
    </section>
  </div>
</body>
</html>`

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1200, deviceScaleFactor: 2, mobile: false })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const readState = (theme, phase, preset, motion) => evalJson(`(() => {
      document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
      document.body.toggleAttribute('data-kode-scene-motion', ${Boolean(motion)});
      const conv = document.getElementById('conv');
      const paChat = document.getElementById('pa-chat');
      conv.setAttribute('data-content-phase', ${JSON.stringify(phase)});
      conv.toggleAttribute('data-kode-scene-motion', ${Boolean(motion)});
      paChat.setAttribute('data-empty', ${phase === 'hero' ? "'true'" : "'false'"});
      if (${JSON.stringify(preset)}) {
        document.documentElement.setAttribute('data-kode-reading-mask', ${JSON.stringify(preset)});
        document.body.setAttribute('data-kode-reading-mask', ${JSON.stringify(preset)});
      } else {
        document.documentElement.removeAttribute('data-kode-reading-mask');
        document.body.removeAttribute('data-kode-reading-mask');
      }
      document.body.offsetHeight;
      for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish(); }

      function parseColor(str) {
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
      function lum(c) {
        const f = v => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
      }
      function contrast(c1, c2) {
        const l1 = Math.max(lum(c1), lum(c2)), l2 = Math.min(lum(c1), lum(c2));
        return +(((l1 + 0.05) / (l2 + 0.05)).toFixed(2));
      }
      const convCs = getComputedStyle(conv);
      const vidAfterCs = getComputedStyle(document.getElementById('scene-video'), '::after');
      const paCs = getComputedStyle(paChat);
      const scrimBg = parseColor(convCs.backgroundImage);
      // Worst-case vivid stained-glass extreme behind the scrim: pure white in dark mode, pure black in light mode.
      const extremeWp = ${theme === 'dark'} ? { r: 255, g: 255, b: 255, a: 1 } : { r: 0, g: 0, b: 0, a: 1 };
      const effectiveScrim = blend(scrimBg, extremeWp);

      const box = id => {
        const cs = getComputedStyle(document.getElementById(id));
        const bg = parseColor(cs.backgroundColor);
        const fg = parseColor(cs.color);
        return {
          bg,
          fg,
          backdrop: cs.backdropFilter,
          borderW: parseFloat(cs.borderTopWidth) || 0,
          contrastOnCard: contrast(fg, blend(bg, effectiveScrim)),
        };
      };
      const cfCardBg = parseColor(getComputedStyle(document.getElementById('changed-card')).backgroundColor);
      const cfEffectiveBg = blend(cfCardBg, effectiveScrim);
      const textContrastOnCf = id => contrast(parseColor(getComputedStyle(document.getElementById(id)).color), cfEffectiveBg);
      const delCardBg = parseColor(getComputedStyle(document.getElementById('deliverable-card')).backgroundColor);
      const delCardHoverVar = getComputedStyle(document.getElementById('deliverable-card')).getPropertyValue('--deliverable-hover').trim();
      const delDescContrast = contrast(parseColor(getComputedStyle(document.getElementById('deliverable-desc')).color), blend(delCardBg, effectiveScrim));

      return {
        convBgImg: convCs.backgroundImage,
        convTransitionDuration: convCs.transitionDuration,
        convTransitionProp: convCs.transitionProperty,
        scrimAlpha: scrimBg.a,
        vidAfterBgImg: vidAfterCs.backgroundImage,
        vidAfterAlpha: parseColor(vidAfterCs.backgroundColor).a,
        vidAfterTransitionDuration: vidAfterCs.transitionDuration,
        paScrimAlpha: parseColor(paCs.backgroundImage).a,
        bubbleNormal: box('bubble-normal'),
        bubbleRemote: box('bubble-remote'),
        bubbleClass: box('bubble-class'),
        bubblePa: box('bubble-pa'),
        changedCard: box('changed-card'),
        deliverableCard: box('deliverable-card'),
        delCardHoverVar,
        cfPre: box('cf-pre'),
        mdPre: box('md-pre'),
        cfAddedContrast: textContrastOnCf('cf-added'),
        cfDeletedContrast: textContrastOnCf('cf-deleted'),
        cfRowContrast: textContrastOnCf('cf-row'),
        delDescContrast,
      };
    })()`)

    // 1. Hero 0% full-open wallpaper -> Active uniform mist across Light & Dark, Static & Motion
    for (const theme of ['dark', 'light']) {
      for (const motion of [false, true]) {
        const hero = await readState(theme, 'hero', null, motion)
        assert.doesNotMatch(hero.convBgImg, /radial-gradient\(/, `Hero ${theme}/${motion}: no radial vignette`)
        assert.doesNotMatch(hero.convBgImg, /linear-gradient\(90deg,/, `Hero ${theme}/${motion}: no 90deg corridor`)
        assert.equal(hero.vidAfterBgImg, 'none', `Hero ${theme}/${motion}: video::after has no gradient`)
        assert.equal(hero.vidAfterAlpha, 0, `Hero ${theme}/${motion}: video::after scrim alpha is 0`)
        if (!motion) {
          assert.equal(hero.scrimAlpha, 0, `Hero ${theme}/static: scrim alpha is 0% (full-open wallpaper)`)
          assert.equal(hero.paScrimAlpha, 0, `PA Hero ${theme}/static: scrim alpha is 0%`)
        }

        const active = await readState(theme, 'active', null, motion)
        const expectedBalanced = theme === 'dark' ? 0.82 : 0.84
        assert.doesNotMatch(active.convBgImg, /linear-gradient\(90deg,/, `Active ${theme}/${motion}: zero 90deg corridor`)
        assert.ok(Math.abs(active.scrimAlpha - expectedBalanced) < 0.02, `Active ${theme}/${motion}: balanced alpha=${expectedBalanced} (got ${active.scrimAlpha})`)
        assert.ok(Math.abs(active.vidAfterAlpha - expectedBalanced) < 0.02, `Active ${theme}/${motion}: video::after balanced alpha=${expectedBalanced} (got ${active.vidAfterAlpha})`)
        assert.ok(Math.abs(active.paScrimAlpha - expectedBalanced) < 0.02, `PA Active ${theme}/${motion}: balanced alpha=${expectedBalanced} (got ${active.paScrimAlpha})`)
        assert.equal(active.convTransitionDuration, '0.32s', `Active ${theme}/${motion}: 320ms smooth transition`)

        // User short bubbles: L2 light soft mist (dark .62 / light .66, zero GPU blur, WCAG AA >= 4.5:1)
        const expectedBubbleAlpha = theme === 'dark' ? 0.62 : 0.66
        for (const key of ['bubbleNormal', 'bubbleRemote', 'bubbleClass', 'bubblePa']) {
          const b = active[key]
          assert.equal(b.backdrop, 'none', `${theme}/${motion} ${key}: zero extra GPU blur`)
          assert.ok(Math.abs(b.bg.a - expectedBubbleAlpha) < 0.02, `${theme}/${motion} ${key}: L2 alpha=${expectedBubbleAlpha} (got ${b.bg.a})`)
          assert.ok(b.borderW >= 1, `${theme}/${motion} ${key}: crisp 1px highlight border`)
          assert.ok(b.contrastOnCard >= 4.5, `${theme}/${motion} ${key}: WCAG AA contrast >= 4.5:1 (got ${b.contrastOnCard}:1)`)
        }

        // [data-changed-files] & Deliverables: L2 soft mist, zero blur, WCAG AA >= 4.5:1 diff & secondary text, L3 <pre> solid
        const expectedCardAlpha = theme === 'dark' ? 0.78 : 0.80
        for (const key of ['changedCard', 'deliverableCard']) {
          const card = active[key]
          assert.equal(card.backdrop, 'none', `${theme}/${motion} ${key}: zero backdrop-filter`)
          assert.ok(Math.abs(card.bg.a - expectedCardAlpha) < 0.02, `${theme}/${motion} ${key}: L2 soft mist alpha=${expectedCardAlpha} (got ${card.bg.a})`)
          assert.ok(card.borderW >= 1, `${theme}/${motion} ${key}: 1px delicate border`)
        }
        assert.ok(active.cfAddedContrast >= 4.5, `${theme}/${motion}: changed-files +added WCAG AA >= 4.5:1 (got ${active.cfAddedContrast}:1)`)
        assert.ok(active.cfDeletedContrast >= 4.5, `${theme}/${motion}: changed-files -deleted WCAG AA >= 4.5:1 (got ${active.cfDeletedContrast}:1)`)
        assert.ok(active.cfRowContrast >= 4.5, `${theme}/${motion}: changed-files secondary row WCAG AA >= 4.5:1 (got ${active.cfRowContrast}:1)`)
        assert.ok(active.delDescContrast >= 4.5, `${theme}/${motion}: deliverable secondary text WCAG AA >= 4.5:1 (got ${active.delDescContrast}:1)`)
        assert.ok(active.delCardHoverVar && active.delCardHoverVar !== 'initial', `${theme}/${motion}: deliverable hover token resolves`)
        assert.equal(active.cfPre.bg.a, 1, `${theme}/${motion}: <pre> inside changed-files keeps L3 100% solid fill`)
        assert.equal(active.cfPre.backdrop, 'none', `${theme}/${motion}: <pre> inside changed-files has zero blur`)
        assert.equal(active.mdPre.bg.a, 1, `${theme}/${motion}: markdown <pre> keeps L3 100% solid fill`)
      }

      // 2. Airy (0.56) & Comfort (0.90) presets
      const airy = await readState(theme, 'active', 'airy', false)
      assert.ok(Math.abs(airy.scrimAlpha - 0.56) < 0.02, `${theme} airy scrim alpha=0.56 (got ${airy.scrimAlpha})`)
      const comfort = await readState(theme, 'active', 'comfort', false)
      assert.ok(Math.abs(comfort.scrimAlpha - 0.90) < 0.02, `${theme} comfort scrim alpha=0.90 (got ${comfort.scrimAlpha})`)
    }

    // 3. A11y fallbacks: prefers-reduced-motion, prefers-reduced-transparency, prefers-contrast: more
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const reducedMotion = await readState('dark', 'active', 'balanced', false)
    assert.equal(reducedMotion.convTransitionDuration, '0s', 'prefers-reduced-motion:reduce disables scrim transition on content')
    assert.equal(reducedMotion.vidAfterTransitionDuration, '0s', 'prefers-reduced-motion:reduce keeps zero transition on video::after')

    for (const [featureName, featureValue] of [['prefers-reduced-transparency', 'reduce'], ['prefers-contrast', 'more']]) {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: featureName, value: featureValue }] })
      for (const theme of ['dark', 'light']) {
        const snap = await readState(theme, 'active', 'airy', false)
        assert.equal(snap.scrimAlpha, 1, `${featureName}:${featureValue} (${theme}) lifts scrim to 100% solid`)
        assert.equal(snap.paScrimAlpha, 1, `${featureName}:${featureValue} (${theme}) lifts PA scrim to 100% solid`)
        for (const key of ['bubbleNormal', 'bubbleRemote', 'bubbleClass', 'bubblePa', 'changedCard', 'deliverableCard']) {
          assert.equal(snap[key].bg.a, 1, `${featureName}:${featureValue} (${theme}) ${key} lifts to solid fill`)
          if (featureName === 'prefers-contrast') {
            assert.ok(snap[key].borderW >= 1, `${featureName}:${featureValue} (${theme}) ${key} has >=1px high-contrast border`)
          }
        }
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
