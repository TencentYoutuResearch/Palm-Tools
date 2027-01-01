import { readSection } from '../scripts/client-section.js'
/**
 * V-Final P0 Polish Headless Chrome regression suite:
 * - Static wallpaper center reading corridor scrim (0.80 -> 0.96 -> 0.96 -> 0.80)
 * - Motion video degradation for composer + topbar specular convergence (200ms ease)
 * - Zero unnecessary backdrop-filter & de-boxed solid surfaces (keeping floating [data-session-panel] absolute)
 * - Typography (14/24 prose, 12/19 code, >=36px settings controls)
 * - Radical subtraction badges with >=4.5:1 WCAG AA contrast (light & dark)
 * - Partner Settings underline 9-tab nav + flat delegation editor + isolated danger zone
 * - Global Settings 824px solid modal with 3-group rail
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const CHROME_PATH = resolveChrome()
const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const stylesSource = readSection('styles.js')
const activityStylesSource = read('../src/agent-client/activity-center-styles.js')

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
    const raw = source.slice(start, pos + 1).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => name.includes('Size') ? '16' : '')
    blocks.push(new Function(`return ${raw}`)())
    idx = pos + 1
  }
  return blocks.join('\n')
}

test('compiled agent-client bundle contains V-Final P0 corridor scrim, motion composer solid lift, and underline partner tabs', async () => {
  const built = await readAgentClientSource()
  assert.match(built, /--kode-scene-corridor-edge:color-mix\(in srgb,var\(--kode-scene-base,var\(--dsw-alias-bg-base\)\),transparent var\(--kode-scene-opacity,24%\)\)/)
  assert.match(built, /--kode-scene-corridor-center:color-mix\(in srgb,var\(--kode-scene-base,var\(--dsw-alias-bg-base\)\) 96%,transparent\)/)
  assert.match(built, /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\] \[data-composer-seat\] \[data-composer-card\]/)
  assert.match(built, /transition:background-color 200ms ease,border-color 200ms ease,box-shadow 200ms ease/)
  assert.match(built, /\.kode-settings-page \.kode-settings-nav\.kode-bot-settings-nav>button\[aria-current=page\]\{[^}]*border-bottom-color:/)
  assert.match(built, /aside\[data-session-panel\],[\s\S]*?\[data-chat-aside\] \[data-session-panel\]\{[^}]*backdrop-filter:var\(--kode-float-card-blur/)
  assert.match(built, /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\] :is\(aside\[data-session-panel\],\[data-chat-aside\] \[data-session-panel\]\)\{[^}]*backdrop-filter:none/)
  assert.match(built, /\[data-conversation-content\] \[data-markdown-variant\]:not\(\[data-markdown-variant="compact"\]\)/)
  assert.match(built, /font-size:var\(--dsh-code-font-size,12px\);line-height:calc\(19px \+ var\(--dsh-code-font-delta,0px\)\)/)
})

test('headless Chrome: V-Final P0 corridor, motion composer/topbar degradation, typography, de-boxed surfaces, WCAG AA badges, and settings polish across light & dark', { skip: !CHROME_PATH, timeout: 60000 }, async () => {
  const fullCss = `${extractTemplateBlocks(stylesSource)}\n${extractTemplateBlocks(activityStylesSource)}`
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-vfinal-p0-' })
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
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-bg-layer-2: #ffffff;
    --dsw-alias-bg-module-platform: #f4f5f7;
    --dsw-alias-settings-card-fill: #ffffff;
    --dsw-alias-settings-card-stroke: rgba(15, 23, 42, 0.10);
    --dsw-specific-input-major: #ffffff;
    --dsw-specific-bubble: #eff0f5;
    --dsw-specific-sidebar-fill: #f4f5f7;
    --dsw-specific-sidebar-nav-item-active: rgba(15, 23, 42, 0.08);
    --dsw-alias-interactive-bg-hover: rgba(15, 23, 42, 0.05);
    --dsw-alias-label-primary: #111216;
    --dsw-alias-label-secondary: #4a4d57;
    --dsw-alias-label-tertiary: #5a5e6b;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.08);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.14);
    --dsw-alias-border-l4: rgba(15, 23, 42, 0.16);
    --dsw-alias-state-business-primary: #4353d8;
    --dsw-alias-state-success-primary: #1a7f37;
    --dsw-alias-state-warn-primary: #d97706;
    --dsw-alias-state-warning-primary: #d97706;
    --dsw-alias-state-error-primary: #cf222e;
    --dsw-radius-sm: 7px;
    --dsw-radius-md: 8px;
    --dsw-radius-lg: 10px;
    --dsw-radius-xl: 12px;
    --dsw-radius-panel: 16px;
    margin: 0;
    background: var(--dsw-alias-bg-base);
    color: var(--dsw-alias-label-primary);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #09090b;
    --dsw-alias-bg-layer-1: #121216;
    --dsw-alias-bg-layer-2: #15151a;
    --dsw-alias-bg-module-platform: #101014;
    --dsw-alias-settings-card-fill: #15151a;
    --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.08);
    --dsw-specific-input-major: #141419;
    --dsw-specific-bubble: #1a1b22;
    --dsw-specific-sidebar-fill: #0e0e11;
    --dsw-specific-sidebar-nav-item-active: rgba(255, 255, 255, 0.09);
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.055);
    --dsw-alias-label-primary: #f4f4f6;
    --dsw-alias-label-secondary: #b8b8c4;
    --dsw-alias-label-tertiary: #9696a6;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.065);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.11);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.15);
    --dsw-alias-border-l4: rgba(255, 255, 255, 0.18);
    --dsw-alias-state-business-primary: #5562cc;
    --dsw-alias-state-success-primary: #3fb950;
    --dsw-alias-state-warn-primary: #f59e0b;
    --dsw-alias-state-warning-primary: #f59e0b;
    --dsw-alias-state-error-primary: #f85149;
  }
  [data-session-panel] { position: absolute; top: 66px; right: 8px; width: 300px; max-height: calc(var(--dsh-conversation-viewport-height, 620px) - var(--dsh-composer-height, 152px) - 78px); overflow-y: auto; z-index: 15; padding: 6px 8px; border-radius: 16px; }
  [data-composer-card] { padding: 12px; border-radius: 12px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-specific-input-major); }
  [data-markdown-variant="compact"] { font-size: 13px; line-height: 20px; }
  .sidebar-mock { background: var(--dsw-specific-sidebar-fill); padding: 12px; display: flex; gap: 10px; align-items: center; }
  ${fullCss}
</style>
</head>
<body>
  <div class="sidebar-mock">
    <span id="sb-pending" class="kode-pending-badge">待确认</span>
    <span id="sb-bot-count" class="kode-bot-badge">4</span>
    <span id="sb-activity-count" class="kode-bot-badge kode-activity-badge is-warning">3</span>
  </div>

  <div id="phase" data-phase="active" data-kode-topbar="partner" style="position:relative;width:1200px;height:680px">
    <header data-window-drag>
      <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
        <div id="pg-left" class="kode-pg-island kode-pg-left">
          <span class="kode-pg-name">小研 · 架构搭档</span>
          <span id="pg-status" class="kode-pg-status" data-tone="awaiting">待确认</span>
        </div>
        <div class="kode-pg-drag-spacer"></div>
        <div class="kode-pg-right-wrap">
          <div id="pg-tools" class="kode-pg-island kode-pg-tools"></div>
        </div>
      </div>
    </header>
    <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora" style="--dsh-conversation-viewport-height:620px;--dsh-composer-height:152px;--kode-scene-image:url('data:image/svg+xml,%3Csvg xmlns=%22http://www.w3.org/2000/svg%22/%3E');height:620px;position:relative">
      <aside id="floating-panel" data-session-panel="docked">
        <section class="kode-session-identity" data-kode-session-identity="">
          <div class="kode-environment-identity">
            <span class="kode-identity-lines"><span class="kode-identity-name"><strong>小研 · 架构搭档</strong></span><span class="kode-identity-type">Claude Code · sonnet-4.6</span></span>
          </div>
        </section>
        <section data-session-panel-section="environment"><h2>环境</h2><div style="height:120px">feat-dsh-vfinal-p0 → main · kode</div></section>
        <section data-session-panel-section="kode-bot-board"><h2>伙伴看板</h2><div style="height:160px">待处理 1 · 进行中 2 · 计划 1</div></section>
        <section data-session-panel-section="kode-bot-sessions"><h2>子任务与会话</h2><div style="height:180px">MR-Review · 样式回归审查</div></section>
      </aside>
      <div id="prose" data-markdown-variant="assistant">正文阅读规格验证</div>
      <div id="prose-compact" data-markdown-variant="compact">推理/紧缩 Markdown 保持 13/20</div>
      <pre id="code-pre"><code id="code-el">const x = 1</code></pre>
      <pre id="file-code" class="kode-file-code">code block</pre>
      <div id="user-bubble" data-kode-user-bubble="">用户消息气泡</div>
      <div id="dr-card" class="kode-dr-card">
        <div class="kode-dr-head">
          <span id="dr-badge" class="kode-dr-badge is-warn">待确认</span>
        </div>
        <div class="kode-dr-body">
          <div id="dr-item" class="kode-dr-item is-add">
            <span id="dr-op" class="kode-dr-op-pill is-add">+ 新增</span>
            <span id="dr-tag" class="kode-dr-tag">模型直连</span>
          </div>
          <div id="dr-spec" class="kode-dr-spec-cell">spec</div>
        </div>
      </div>
      <div id="composer-seat" data-composer-seat="">
        <div id="composer-card" data-composer-card="">输入区</div>
      </div>
    </div>
  </div>

  <div class="kode-settings-main kode-bot-settings-view">
    <div class="kode-settings-page kode-agent-settings kode-bot-settings">
      <nav id="partner-tabs" class="kode-settings-nav kode-bot-settings-nav">
        <button id="ptab-active" type="button" aria-current="page">委派 <span class="kode-bot-nav-count">3</span></button>
        <button id="ptab-idle" type="button">身份</button>
      </nav>
      <div id="settings-card" class="kode-settings-card">
        <div class="kode-integration-row">
          <input id="bot-input" class="kode-bot-input" value="小研" />
          <button id="notch-trigger" class="kode-notch-cli-trigger" type="button">CL</button>
        </div>
      </div>
      <div id="del-editor" class="kode-del-editor">
        <div class="kode-del-field"><select id="del-select"><option>claude-sonnet-4.6</option></select></div>
        <button id="del-trigger" class="kode-del-select-trigger" type="button">Agent</button>
      </div>
      <div id="danger-card" class="kode-settings-card kode-bot-danger-card">
        <strong class="kode-bot-danger-title">危险操作</strong>
      </div>
    </div>
  </div>

  <div class="kode-settings-overlay" style="position:relative;height:400px">
    <div id="global-panel" class="kode-settings-panel" role="dialog" style="height:360px">
      <div id="global-title" class="kode-settings-nav-title">设置</div>
      <nav id="global-rail" class="kode-settings-rail">
        <button id="global-rail-active" class="kode-settings-rail-cell is-active" type="button">Agent 与模型</button>
      </nav>
      <div id="global-header" class="kode-settings-shell-header"></div>
      <div class="kode-settings-shell-options"></div>
    </div>
  </div>
</body>
</html>`

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1400, deviceScaleFactor: 2, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })

    for (const theme of ['light', 'dark']) {
      for (const motion of [false, true]) {
        const snap = await evalJson(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          document.body.toggleAttribute('data-kode-scene-motion', ${motion})
          const conv = document.getElementById('conv')
          conv.toggleAttribute('data-kode-scene-motion', ${motion})
          document.body.offsetHeight
          for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }

          const parseRgba = str => {
            const s = /color\\(srgb\\s+([\\d.]+)\\s+([\\d.]+)\\s+([\\d.]+)(?:\\s*\\/\\s*([\\d.]+))?\\)/.exec(str || '')
            if (s) return { r: +s[1] * 255, g: +s[2] * 255, b: +s[3] * 255, a: s[4] === undefined ? 1 : +s[4] }
            const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
            if (!m) return null
            const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
            return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
          }
          const lum = c => {
            const f = v => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) }
            return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
          }
          const ratio = (fg, bg) => {
            const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg))
            return +((l1 + 0.05) / (l2 + 0.05)).toFixed(2)
          }
          const effBg = el => {
            const layers = []
            for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
              const c = parseRgba(getComputedStyle(cur).backgroundColor)
              if (c && c.a > 0) layers.push(c)
              if (c && c.a >= 0.99) break
            }
            let out = { r: 255, g: 255, b: 255 }
            for (let i = layers.length - 1; i >= 0; i--) {
              const l = layers[i]
              out = { r: l.r * l.a + out.r * (1 - l.a), g: l.g * l.a + out.g * (1 - l.a), b: l.b * l.a + out.b * (1 - l.a) }
            }
            return out
          }
          const cs = id => getComputedStyle(document.getElementById(id))
          const info = id => {
            const el = document.getElementById(id), s = getComputedStyle(el)
            const bg = parseRgba(s.backgroundColor), fg = parseRgba(s.color)
            return {
              bg: s.backgroundColor,
              bgAlpha: bg ? bg.a : 0,
              backdrop: s.backdropFilter,
              contrast: fg ? ratio(fg, effBg(el)) : 0,
              height: Math.round(el.getBoundingClientRect().height),
              width: Math.round(el.getBoundingClientRect().width),
              borderTopWidth: parseFloat(s.borderTopWidth) || 0,
              borderBottomWidth: parseFloat(s.borderBottomWidth) || 0,
              borderLeftWidth: parseFloat(s.borderLeftWidth) || 0,
              borderRightWidth: parseFloat(s.borderRightWidth) || 0,
              boxShadow: s.boxShadow,
              position: s.position,
              fontSize: s.fontSize,
              lineHeight: s.lineHeight,
              transition: s.transitionProperty,
            }
          }
          const convBg = cs('conv').backgroundImage
          const pgToolsBefore = getComputedStyle(document.getElementById('pg-tools'), '::before')
          const composerBefore = getComputedStyle(document.getElementById('composer-card'), '::before')
          return {
            convBg,
            pgLeft: info('pg-left'),
            pgToolsBefore: {
              backdrop: pgToolsBefore.backdropFilter,
              bgAlpha: parseRgba(pgToolsBefore.backgroundColor)?.a ?? 0,
              boxShadow: pgToolsBefore.boxShadow,
              transition: pgToolsBefore.transitionProperty,
            },
            pgStatus: info('pg-status'),
            sbPending: info('sb-pending'),
            sbBotCount: info('sb-bot-count'),
            sbActivityCount: info('sb-activity-count'),
            floatingPanel: {
              ...info('floating-panel'),
              overflowY: cs('floating-panel').overflowY,
              maxHeight: cs('floating-panel').maxHeight,
              scrollHeight: document.getElementById('floating-panel').scrollHeight,
              clientHeight: document.getElementById('floating-panel').clientHeight,
              scrollWidth: document.getElementById('floating-panel').scrollWidth,
              clientWidth: document.getElementById('floating-panel').clientWidth,
              hitSelf: (() => {
                const r = document.getElementById('floating-panel').getBoundingClientRect()
                const hit = document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(40, r.height / 2))
                return Boolean(hit && document.getElementById('floating-panel').contains(hit))
              })(),
            },
            prose: info('prose'),
            proseCompact: info('prose-compact'),
            codeEl: info('code-el'),
            fileCode: info('file-code'),
            userBubble: info('user-bubble'),
            drCard: info('dr-card'),
            drBadge: info('dr-badge'),
            drOp: info('dr-op'),
            drTag: info('dr-tag'),
            drSpec: info('dr-spec'),
            composerCard: info('composer-card'),
            composerCardBefore: {
              backdrop: composerBefore.backdropFilter,
              bgAlpha: parseRgba(composerBefore.backgroundColor)?.a ?? 0,
            },
            partnerTabs: {
              flexDir: cs('partner-tabs').flexDirection,
              borderBottomWidth: parseFloat(cs('partner-tabs').borderBottomWidth) || 0,
              activeBottomWidth: parseFloat(cs('ptab-active').borderBottomWidth) || 0,
              activeBgAlpha: parseRgba(cs('ptab-active').backgroundColor)?.a ?? 0,
            },
            botInput: info('bot-input'),
            notchTrigger: info('notch-trigger'),
            delSelect: info('del-select'),
            delTrigger: info('del-trigger'),
            delEditor: info('del-editor'),
            settingsCard: info('settings-card'),
            dangerCard: info('danger-card'),
            globalPanel: info('global-panel'),
            globalRail: info('global-rail'),
            globalRailActive: info('global-rail-active'),
            globalHeader: info('global-header'),
          }
        })()`)

        const tag = `${theme}${motion ? '+motion' : '+static'}`

        // 1. Reading corridor scrim in static mode (outer edge bound to --kode-scene-opacity, center 20%..80% holds 96%)
        if (!motion) {
          assert.match(snap.convBg, /linear-gradient\(90deg,/, `${tag}: static wallpaper uses 90deg reading corridor`)
          assert.match(snap.convBg, /8%,/, `${tag}: corridor preserves outer edge to 8% for side-framed artwork`)
          assert.match(snap.convBg, /\/ 0\.96\) 20%/, `${tag}: corridor reaches 0.96 opacity at 20%`)
          assert.match(snap.convBg, /\/ 0\.96\) 80%/, `${tag}: corridor holds 0.96 opacity to 80%`)
          assert.match(snap.convBg, /92%,/, `${tag}: corridor returns to --kode-scene-opacity outer edge at 92%`)
          assert.match(snap.pgLeft.backdrop, /blur\(26px\)/, `${tag}: topbar left island keeps U1 Liquid Glass blur`)
          assert.match(snap.pgToolsBefore.backdrop, /blur\(26px\)/, `${tag}: topbar tools island keeps U1 Liquid Glass blur`)
          assert.match(snap.floatingPanel.backdrop, /blur\(28px\)/, `${tag}: floating session panel uses Bug #3 unified frosted glass in static mode`)
          assert.equal(snap.composerCard.backdrop, 'none', `${tag}: composer card host avoids Backdrop Root for upward menus`)
          assert.match(snap.composerCardBefore.backdrop, /blur\(28px\)/, `${tag}: composer card ::before uses frosted glass over static wallpaper`)
        } else {
          // Motion degradation: composer ::before uses 90%/92% and session panel uses 93%/95% frosted tint with zero blur; topbar disables blur & drops white inset specular
          assert.equal(snap.composerCard.backdrop, 'none', `${tag}: composer host disables backdrop-filter in motion mode`)
          assert.equal(snap.composerCardBefore.backdrop, 'none', `${tag}: composer ::before disables backdrop-filter in motion mode`)
          const expectedComposerAlpha = theme === 'dark' ? 0.90 : 0.92
          const expectedPanelAlpha = theme === 'dark' ? 0.93 : 0.95
          assert.ok(Math.abs(snap.composerCardBefore.bgAlpha - expectedComposerAlpha) <= 0.02, `${tag}: composer ::before uses ${expectedComposerAlpha} translucent tint in motion mode (got ${snap.composerCardBefore.bgAlpha})`)
          assert.equal(snap.floatingPanel.backdrop, 'none', `${tag}: floating session panel disables blur in motion mode`)
          assert.ok(Math.abs(snap.floatingPanel.bgAlpha - expectedPanelAlpha) <= 0.02, `${tag}: floating session panel uses ${expectedPanelAlpha} translucent tint in motion mode (got ${snap.floatingPanel.bgAlpha})`)
          assert.equal(snap.pgLeft.backdrop, 'none', `${tag}: topbar left island disables blur in motion mode`)
          assert.equal(snap.pgToolsBefore.backdrop, 'none', `${tag}: topbar tools island disables blur in motion mode`)
          assert.doesNotMatch(snap.pgLeft.boxShadow, /inset/, `${tag}: topbar left island converges specular inset highlight in motion mode`)
          assert.doesNotMatch(snap.pgToolsBefore.boxShadow, /inset/, `${tag}: topbar tools island converges specular inset highlight in motion mode`)
        }
        assert.match(snap.pgLeft.transition, /background/, `${tag}: topbar left island transitions background smoothly`)
        assert.match(snap.pgLeft.transition, /border-color/, `${tag}: topbar left island transitions border-color smoothly`)
        assert.match(snap.pgToolsBefore.transition, /border-color/, `${tag}: topbar tools island transitions border-color smoothly`)

        // 2. Zero unnecessary backdrop-filter on content surfaces & floating session panel remains position: absolute
        for (const key of ['fileCode', 'drCard', 'settingsCard']) {
          assert.equal(snap[key].backdrop, 'none', `${tag}: ${key} has zero unnecessary backdrop-filter`)
        }
        assert.equal(snap.floatingPanel.position, 'absolute', `${tag}: floating session panel remains position:absolute overlay`)
        if (!motion) {
          const expectedStaticAlpha = theme === 'dark' ? 0.68 : 0.74
          assert.ok(Math.abs(snap.floatingPanel.bgAlpha - expectedStaticAlpha) <= 0.02, `${tag}: floating session panel uses Bug #3 unified glass opacity ${expectedStaticAlpha} (got ${snap.floatingPanel.bgAlpha})`)
          assert.match(snap.globalPanel.backdrop, /blur\(28px\)/, `${tag}: settings modal uses 4-tier glass panel blur in static mode`)
          const expectedModalAlpha = theme === 'dark' ? 0.80 : 0.84
          assert.ok(Math.abs(snap.globalPanel.bgAlpha - expectedModalAlpha) <= 0.02, `${tag}: settings modal uses 4-tier glass alpha ${expectedModalAlpha} (got ${snap.globalPanel.bgAlpha})`)
        } else {
          assert.equal(snap.globalPanel.backdrop, 'none', `${tag}: settings modal disables live blur in motion mode`)
          const expectedModalMotionAlpha = theme === 'dark' ? 0.92 : 0.94
          assert.ok(Math.abs(snap.globalPanel.bgAlpha - expectedModalMotionAlpha) <= 0.02, `${tag}: settings modal uses motion fallback alpha ${expectedModalMotionAlpha} (got ${snap.globalPanel.bgAlpha})`)
        }
        assert.equal(snap.floatingPanel.overflowY, 'auto', `${tag}: floating session panel keeps overflow-y: auto scroll constraint`)
        assert.notEqual(snap.floatingPanel.maxHeight, 'none', `${tag}: floating session panel keeps bounded max-height`)
        assert.ok(snap.floatingPanel.scrollHeight > snap.floatingPanel.clientHeight, `${tag}: tall floating panel scrolls inside max-height instead of overflowing`)
        assert.ok(snap.floatingPanel.scrollWidth <= snap.floatingPanel.clientWidth + 1, `${tag}: floating panel has zero horizontal overflow`)
        assert.equal(snap.floatingPanel.hitSelf, true, `${tag}: floating panel hit-test resolves to panel itself`)
        assert.equal(snap.globalPanel.width, 824, `${tag}: global settings modal retains 824px width`)
        assert.equal(snap.globalRail.width, 220, `${tag}: global settings rail retains 220px width`)
        assert.equal(snap.globalRail.borderRightWidth, 1, `${tag}: global settings rail has crisp right hairline`)
        assert.equal(snap.globalHeader.borderBottomWidth, 1, `${tag}: global settings header has crisp bottom hairline`)
        assert.match(snap.globalRailActive.boxShadow, /inset/, `${tag}: active rail item shows left accent bar`)

        // 3. Typography (14/24 standard prose, compact excluded, 12/19 code default) & 36px form controls
        assert.equal(snap.prose.fontSize, '14px', `${tag}: body prose is 14px`)
        assert.equal(snap.prose.lineHeight, '24px', `${tag}: body prose line-height is 24px`)
        assert.equal(snap.proseCompact.fontSize, '13px', `${tag}: compact markdown keeps upstream 13px font-size`)
        assert.equal(snap.proseCompact.lineHeight, '20px', `${tag}: compact markdown keeps upstream 20px line-height`)
        assert.equal(snap.codeEl.fontSize, '12px', `${tag}: code block defaults to 12px`)
        assert.equal(snap.codeEl.lineHeight, '19px', `${tag}: code block defaults to 19px line-height`)
        assert.equal(snap.fileCode.lineHeight, '19px', `${tag}: file code defaults to 19px line-height`)
        for (const ctrl of ['botInput', 'notchTrigger', 'delSelect', 'delTrigger']) {
          assert.ok(snap[ctrl].height >= 36, `${tag}: ${ctrl} height >= 36px (got ${snap[ctrl].height}px)`)
        }

        // 4. Radical subtraction + WCAG AA >= 4.5:1
        for (const badge of ['pgStatus', 'sbPending', 'sbBotCount', 'sbActivityCount']) {
          assert.equal(snap[badge].bgAlpha, 0, `${tag}: ${badge} drops loud filled pill background`)
          assert.ok(snap[badge].contrast >= 4.5, `${tag}: ${badge} contrast >= 4.5:1 (got ${snap[badge].contrast}:1)`)
        }
        for (const drEl of ['drBadge', 'drOp', 'drTag']) {
          assert.equal(snap[drEl].borderTopWidth, 0, `${tag}: ${drEl} drops noisy inner pill border`)
          assert.ok(snap[drEl].contrast >= 4.5, `${tag}: ${drEl} contrast >= 4.5:1 (got ${snap[drEl].contrast}:1)`)
        }

        // 5. Partner Settings underline 9-tab + de-boxed delegation editor + isolated danger card
        assert.equal(snap.partnerTabs.flexDir, 'row', `${tag}: partner tabs stay horizontal`)
        assert.equal(snap.partnerTabs.borderBottomWidth, 1, `${tag}: partner tab bar has 1px bottom rule`)
        assert.equal(snap.partnerTabs.activeBottomWidth, 2, `${tag}: active partner tab has 2px underline`)
        assert.equal(snap.partnerTabs.activeBgAlpha, 0, `${tag}: active partner tab drops boxed fill`)
        assert.equal(snap.delEditor.borderLeftWidth, 3, `${tag}: delegation editor has 3px left accent strip`)
        assert.equal(snap.delEditor.borderTopWidth, 0, `${tag}: delegation editor removes outer box-in-box top border`)
        assert.equal(snap.dangerCard.borderTopWidth, 1, `${tag}: danger zone card has explicit 1px isolation border`)
      }
    }

    // 6. Custom code font variables (--dsh-code-font-size / --dsh-code-font-delta) override defaults cleanly
    const customCode = await evalJson(`(() => {
      const conv = document.getElementById('conv')
      conv.style.setProperty('--dsh-code-font-size', '14px')
      conv.style.setProperty('--dsh-code-font-delta', '2px')
      const s = getComputedStyle(document.getElementById('code-el'))
      const fc = getComputedStyle(document.getElementById('file-code'))
      const out = { codeSize: s.fontSize, codeLine: s.lineHeight, fileLine: fc.lineHeight }
      conv.style.removeProperty('--dsh-code-font-size')
      conv.style.removeProperty('--dsh-code-font-delta')
      return out
    })()`)
    assert.equal(customCode.codeSize, '14px', 'custom --dsh-code-font-size takes effect on code blocks')
    assert.equal(customCode.codeLine, '21px', 'custom --dsh-code-font-delta adjusts code line-height')
    assert.equal(customCode.fileLine, '21px', 'custom --dsh-code-font-delta adjusts file-code line-height')

    // 7. Accessibility fallback combinations: prefers-reduced-transparency: reduce & prefers-contrast: more
    for (const [featureName, featureValue] of [['prefers-reduced-transparency', 'reduce'], ['prefers-contrast', 'more']]) {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: featureName, value: featureValue }] })
      const a11y = await evalJson(`(() => {
        document.body.setAttribute('data-ds-dark-theme', '')
        document.getElementById('conv').removeAttribute('data-kode-scene-motion')
        document.body.offsetHeight
        for (const anim of document.getAnimations()) { if ('transitionProperty' in anim) anim.finish() }
        const pg = getComputedStyle(document.getElementById('pg-left'))
        const panel = getComputedStyle(document.getElementById('floating-panel'))
        const composer = getComputedStyle(document.getElementById('composer-card'))
        return {
          pgBackdrop: pg.backdropFilter,
          pgBg: pg.backgroundColor,
          panelBg: panel.backgroundColor,
          panelBorderWidth: parseFloat(panel.borderTopWidth) || 0,
          composerBg: composer.backgroundColor,
          composerBorderWidth: parseFloat(composer.borderTopWidth) || 0,
        }
      })()`)
      assert.equal(a11y.pgBackdrop, 'none', `${featureName}:${featureValue} disables topbar island backdrop-filter`)
      assert.doesNotMatch(a11y.pgBg, /rgba\([^,]+,[^,]+,[^,]+,\s*0\./, `${featureName}:${featureValue} lifts topbar island to solid fill`)
      assert.doesNotMatch(a11y.panelBg, /rgba\([^,]+,[^,]+,[^,]+,\s*0\./, `${featureName}:${featureValue} keeps floating panel solid`)
      assert.doesNotMatch(a11y.composerBg, /rgba\([^,]+,[^,]+,[^,]+,\s*0\./, `${featureName}:${featureValue} keeps composer solid`)
      if (featureName === 'prefers-contrast') {
        assert.ok(a11y.panelBorderWidth >= 1, 'prefers-contrast:more keeps >=1px border on floating panel')
        assert.ok(a11y.composerBorderWidth >= 1, 'prefers-contrast:more keeps >=1px border on composer card')
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
