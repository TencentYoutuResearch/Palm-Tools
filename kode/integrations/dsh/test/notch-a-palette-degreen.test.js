/**
 * Regression suite for Notch / Token Island Scheme A Airy Liquid Glass (0.58 / 0.62)
 * + Recommended 1 De-Green Palette (Cobalt Brand Blue + Neutral Cool Slate).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { nativeIslandStyle, usageView } from '../packages/chat/usage-island.js'

const [css, js, builtClient] = await Promise.all([
  readFile(new URL('../packages/chat/usage-island.css', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/usage-island.js', import.meta.url), 'utf8'),
  readFile(new URL('../packages/chat/client.js', import.meta.url), 'utf8'),
])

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
})

const CHROME_PATH = resolveChrome()

test('headless Chrome: Scheme A 0.58/0.62 glass, Cobalt de-green palette, dark/light WCAG AA >= 4.5:1, motion zero-blur, and a11y solid fallbacks', { skip: !CHROME_PATH }, async () => {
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

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
body { margin: 0; padding: 16px; background: #101624; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
${css}
.kode-token-panel, .kode-n1-ring-popover { animation: none !important; }
</style>
</head>
<body>
  <div id="rail" class="kode-token-rail" data-dsh="true" style="position:relative;left:0;transform:none;height:auto;pointer-events:auto">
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

    const setMode = (theme, { camera = false, motion = false } = {}) => evalJson(`(() => {
      document.documentElement.setAttribute('data-theme', ${JSON.stringify(theme)});
      if (${camera}) document.documentElement.setAttribute('data-kode-menu-camera', 'true');
      else document.documentElement.removeAttribute('data-kode-menu-camera');
      if (${motion}) document.documentElement.setAttribute('data-kode-scene-motion', '');
      else document.documentElement.removeAttribute('data-kode-scene-motion');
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
      function compositeSurface(el, backdrop) {
        const chain = [];
        let cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
          const bg = parseRgba(getComputedStyle(cur).backgroundColor);
          if (bg.a > 0) chain.unshift(bg);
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
        return {
          bg: cs.backgroundColor,
          bgAlpha: bg.a,
          color: cs.color,
          radius: cs.borderRadius,
          backdropFilter: cs.backdropFilter,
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

    // 1. Standard mode (Dark & Light): Scheme A 0.58/0.62 glass, Cobalt palette, 0 double blur, WCAG AA >= 4.5:1
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    for (const theme of ['dark', 'light']) {
      await setMode(theme, { camera: false, motion: false })
      const s = await inspect()
      const expectedInk = theme === 'dark' ? 'rgb(243, 246, 252)' : 'rgb(15, 23, 42)'
      const expectedAccent = theme === 'dark' ? 'rgb(165, 204, 255)' : 'rgb(29, 78, 216)'
      const expectedOk = theme === 'dark' ? 'rgb(78, 209, 126)' : 'rgb(22, 163, 74)'

      // Scheme A L1 airy opacity & blur + geometry
      assert.ok(Math.abs(s.notch.bgAlpha - 0.58) <= 0.01, `${theme}: notch uses Scheme A 0.58 alpha (got ${s.notch.bgAlpha})`)
      assert.ok(Math.abs(s.panel.bgAlpha - 0.62) <= 0.01, `${theme}: panel uses Scheme A 0.62 alpha (got ${s.panel.bgAlpha})`)
      assert.ok(s.hud.bgAlpha >= 0.67 && s.hud.bgAlpha <= 0.71, `${theme}: HUD uses Scheme A 0.68/0.70 alpha (got ${s.hud.bgAlpha})`)
      assert.match(s.notch.backdropFilter, /blur\(24px\)/, `${theme}: notch applies 24px L1 blur`)
      assert.match(s.panel.backdropFilter, /blur\(26px\)/, `${theme}: panel applies 26px card blur`)
      assert.match(s.hud.backdropFilter, /blur\(26px\)/, `${theme}: HUD applies 26px card blur`)
      assert.equal(s.notch.radius, '999px', `${theme}: non-camera notch uses 999px floating pill`)
      assert.equal(s.panel.radius, '16px', `${theme}: expanded panel uses 16px card radius`)
      assert.equal(s.hud.radius, '14px', `${theme}: Hover HUD uses 14px radius`)

      // L2 nested soft-mist cards strictly have 0 own backdrop-filter
      for (const l2Key of ['quotaCard', 'totalsCard', 'visualsCard']) {
        assert.equal(s[l2Key].backdropFilter, 'none', `${theme} ${l2Key}: L2 nested card has 0 own backdrop-filter`)
        assert.equal(s[l2Key].radius, '12px', `${theme} ${l2Key}: L2 nested card uses 12px radius`)
      }

      // De-green palette assertions: neutral hero numbers, Cobalt accent, Cobalt/Iris meters, Cobalt heatmap, ok dot only green
      assert.equal(s.capsuleNum.color, expectedInk, `${theme}: capsule number uses neutral primary ink`)
      assert.equal(s.heroTotal.color, expectedInk, `${theme}: 22px hero total uses neutral primary ink`)
      assert.equal(s.tableLastTd.color, expectedInk, `${theme}: table total column uses neutral primary ink`)
      assert.equal(s.activeTab.color, expectedAccent, `${theme}: active tab uses Cobalt accent`)
      assert.equal(s.filterActive.color, expectedAccent, `${theme}: active filter button uses Cobalt accent`)
      assert.equal(s.okDot.bg, expectedOk, `${theme}: ok semantic dot retains healthy green`)
      assert.equal(Math.round(s.okDot.width), 6, `${theme}: ok dot remains compact 6px`)
      assert.equal(s.hm1.bg, theme === 'dark' ? 'rgb(26, 45, 77)' : 'rgb(219, 234, 254)', `${theme}: heatmap level 1 uses Cobalt scale`)
      assert.equal(s.hm4.bg, theme === 'dark' ? 'rgb(122, 182, 255)' : 'rgb(29, 78, 216)', `${theme}: heatmap level 4 uses Cobalt scale`)
      assert.equal(s.meterPrimaryVal.color, theme === 'dark' ? 'rgb(91, 155, 255)' : 'rgb(37, 99, 235)', `${theme}: primary 5h meter uses Cobalt`)
      assert.equal(s.meterSecondaryVal.color, theme === 'dark' ? 'rgb(167, 139, 250)' : 'rgb(109, 77, 230)', `${theme}: secondary 7d meter uses Iris`)

      // WCAG AA >= 4.5:1 contrast across all foreground ink tokens over Scheme A glass
      for (const key of [
        'capsuleNum', 'capsulePeriod', 'hudTitle', 'hudLine', 'heroTotal', 'costPill',
        'activeTab', 'accountMeta', 'filterActive', 'meterPrimaryVal', 'meterSecondaryVal',
        'meterWarnVal', 'meterCritVal', 'tableLastTd',
      ]) {
        assert.ok(
          s[key].contrast >= 4.5,
          `${theme} ${key}: WCAG AA contrast must be >= 4.5:1, got ${s[key].contrast.toFixed(2)}:1 (fg=${s[key].color})`,
        )
      }

      // Physical camera mode keeps obsidian #050608 camera bridge + 0 0 15px 15px split-wing radius
      await setMode(theme, { camera: true, motion: false })
      const cam = await inspect()
      assert.equal(cam.notch.radius, '0px 0px 15px 15px', `${theme} camera: split-wing notch uses 0 0 15px 15px radius`)
      assert.equal(cam.camGap.bg, 'rgb(5, 6, 8)', `${theme} camera: center bridge stays obsidian #050608`)

      // Dynamic motion wallpaper mode disables real-time GPU blur and elevates tint to 0.76
      await setMode(theme, { camera: false, motion: true })
      const mot = await inspect()
      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(mot[key].backdropFilter, 'none', `${theme} motion ${key}: disables real-time GPU blur`)
        assert.ok(Math.abs(mot[key].bgAlpha - 0.76) <= 0.01, `${theme} motion ${key}: elevates to 0.76 tint (got ${mot[key].bgAlpha})`)
      }
    }

    // 2. prefers-reduced-transparency: reduce -> solid opaque surfaces + zero blur (Dark & Light)
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'reduce' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    for (const theme of ['dark', 'light']) {
      await setMode(theme, { camera: false, motion: false })
      const s = await inspect()
      for (const key of ['notch', 'topStrip', 'panel', 'hud']) {
        assert.equal(s[key].backdropFilter, 'none', `${theme} reduced-transparency ${key}: blur disabled`)
        assert.equal(s[key].bgAlpha, 1, `${theme} reduced-transparency ${key}: solid opaque background (got ${s[key].bg})`)
      }
      for (const key of ['quotaCard', 'totalsCard', 'visualsCard']) {
        assert.equal(s[key].bgAlpha, 1, `${theme} reduced-transparency ${key}: solid opaque L2 card`)
      }
    }

    // 3. prefers-contrast: more -> solid opaque + crisp 1px borders + >= 4.5:1 WCAG AA contrast (Dark & Light)
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'more' },
      ],
    })
    for (const theme of ['dark', 'light']) {
      await setMode(theme, { camera: false, motion: false })
      const s = await inspect()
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
        bgAlpha: parseAlpha(cs.backgroundColor),
        gapBg: getComputedStyle(gap).backgroundColor,
      };
    })()`)

    const matrix = [
      { name: 'standard', reduced: 'no-preference', contrast: 'no-preference', motion: false, expectBlur: true, expectAlpha: 0.58 },
      { name: 'motion', reduced: 'no-preference', contrast: 'no-preference', motion: true, expectBlur: false, expectAlpha: 0.76 },
      { name: 'reduced-transparency', reduced: 'reduce', contrast: 'no-preference', motion: false, expectBlur: false, expectAlpha: 1 },
      { name: 'high-contrast', reduced: 'no-preference', contrast: 'more', motion: false, expectBlur: false, expectAlpha: 1 },
      { name: 'motion+reduced-transparency', reduced: 'reduce', contrast: 'no-preference', motion: true, expectBlur: false, expectAlpha: 1 },
      { name: 'motion+high-contrast', reduced: 'no-preference', contrast: 'more', motion: true, expectBlur: false, expectAlpha: 1 },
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
          if (row.expectBlur) {
            assert.match(s.backdropFilter, /blur\(24px\)/, `${tag}: standard mode keeps 24px L1 blur`)
          } else {
            assert.equal(s.backdropFilter, 'none', `${tag}: backdropFilter must be none (got ${s.backdropFilter})`)
            assert.equal(s.webkitBackdropFilter, 'none', `${tag}: webkitBackdropFilter must be none (got ${s.webkitBackdropFilter})`)
          }
          assert.ok(
            Math.abs(s.bgAlpha - row.expectAlpha) <= 0.01,
            `${tag}: expected alpha ${row.expectAlpha}, got ${s.bgAlpha} (${s.bg})`,
          )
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
