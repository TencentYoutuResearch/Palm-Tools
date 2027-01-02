import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()

const UPSTREAM_REASONING_REL = '../node_modules/@deepseek-ai/dsh-client-ui-chat/src/client/chat/ReasoningRow.module.css'
const UPSTREAM_DISCLOSURE_REL = '../node_modules/@deepseek-ai/dsh-client-ui-primitives/src/client/DisclosureRow.module.css'
const UPSTREAM_THEME_REL = '../node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/design-platform.css'
const UPSTREAM_BASE_REL = '../node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles/base.css'

const FALLBACK_REASONING_CSS = `
.root { display: flex; flex-direction: column; }
.root:not([data-expanded]) { contain: size layout; height: calc(24px + var(--dsh-content-font-delta, 0px)); }
.row { overflow: hidden; }
.root[data-expanded] [data-open] [data-disclosure-header] {
  position: sticky;
  top: 0;
  z-index: 1;
  background: var(--dsw-alias-bg-base);
}
.leading { flex-shrink: 0; }
.title { font-weight: 400; }
.separator { flex: none; width: 2px; height: 2px; margin: 0 8px; border-radius: 1px; background: var(--dsw-alias-label-caption); }
.summary { min-width: 0; overflow: hidden; flex: 1 1 auto; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); white-space: nowrap; }
.summaryText { display: block; overflow: hidden; text-overflow: ellipsis; }
.root:not([data-preview]) .separator, .root:not([data-preview]) .summary { display: none; }
.thinkBody { padding: 4px 0 4px calc(22px + var(--dsh-content-font-delta, 0px)); min-width: 0; }
`

const FALLBACK_DISCLOSURE_CSS = `
.root { display: flex; flex-direction: column; width: 100%; min-width: 0; }
.header { display: flex; align-items: center; min-width: 0; }
.row { flex: 1 1 auto; position: relative; overflow: hidden; display: flex; align-items: center; height: calc(24px + var(--dsh-content-font-delta, 0px)); min-width: 0; color: var(--dsw-alias-label-tertiary); }
.leading { position: relative; flex: none; width: 16px; height: 16px; display: inline-flex; align-items: center; justify-content: center; margin-right: 6px; padding: 0; border: none; background: none; color: inherit; }
.title { flex: none; font-size: var(--dsh-content-font-size-secondary, 13px); line-height: calc(24px + var(--dsh-content-font-delta, 0px)); color: inherit; }
`

const FALLBACK_THEME_CSS = `
body {
  --dsw-static-neutral-bluish-00: rgb(255, 255, 255);
  --dsw-static-neutral-bluish-950: rgb(21, 21, 23);
  --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-00);
  --dsw-alias-label-primary: rgb(15, 17, 21);
  --dsw-alias-label-secondary: rgb(97, 102, 107);
  --dsw-alias-label-tertiary: rgb(129, 133, 140);
  --dsw-alias-label-caption: rgb(152, 162, 179);
  background-color: var(--dsw-alias-bg-base);
}
body[data-ds-dark-theme] {
  --dsw-alias-bg-base: var(--dsw-static-neutral-bluish-950);
  --dsw-alias-label-primary: rgb(249, 250, 251);
  --dsw-alias-label-secondary: rgb(207, 211, 214);
  --dsw-alias-label-tertiary: rgb(173, 178, 184);
  --dsw-alias-label-caption: rgb(125, 132, 144);
}
`

function readUpstreamOr(relPath, fallback) {
  const url = new URL(relPath, import.meta.url)
  if (existsSync(url)) return readFileSync(url, 'utf8')
  return fallback
}

function prefixCssModules(raw, hashPrefix) {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g, `.${hashPrefix}_$1`)
}

function extractTemplateLiteralAt(source, uniqueCssToken) {
  const tokenIdx = source.indexOf(uniqueCssToken)
  assert.ok(tokenIdx >= 0, `missing unique CSS token: ${uniqueCssToken}`)
  const open = source.lastIndexOf('`', tokenIdx)
  assert.ok(open >= 0, `missing opening backtick before: ${uniqueCssToken}`)
  let pos = open + 1
  while (pos < source.length) {
    if (source[pos] === '\\') { pos += 2; continue }
    if (source[pos] === '`') {
      return source
        .slice(open + 1, pos)
        .replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => (name.includes('Size') ? '16' : ''))
        .replace(/\\`/g, '`')
        .replace(/\\\$/g, '$')
        .replace(/\\\\/g, '\\')
    }
    pos += 1
  }
  throw new Error(`unterminated template literal for: ${uniqueCssToken}`)
}

/** Compute simple CSS selector specificity [a, b, c] for non-:is/:not compound attribute/class selectors. */
function selectorSpecificity(selector) {
  const ids = (selector.match(/#[a-zA-Z_-][\w-]*/g) ?? []).length
  const attrs = (selector.match(/\[[^\]]+\]/g) ?? []).length
  const stripped = selector.replace(/\[[^\]]+\]/g, ' ').replace(/#[a-zA-Z_-][\w-]*/g, ' ')
  const classes = (stripped.match(/\.[a-zA-Z_][\w-]*/g) ?? []).length
  const pseudos = (stripped.match(/:(?!:)[a-zA-Z-]+/g) ?? []).length
  const types = (stripped.replace(/\.[a-zA-Z_][\w-]*/g, ' ').replace(/:+[a-zA-Z-]+/g, ' ').match(/\b[a-zA-Z][\w-]*\b/g) ?? []).length
  return [ids, attrs + classes + pseudos, types]
}

test('scene thinking disclosure header override: (0,6,0) > (0,4,0) hash-free specificity and no conflicting partner/child bg-base rules', async () => {
  const sceneSidebarCss = readFileSync(new URL('../src/agent-client/styles-scene-sidebar.css', import.meta.url), 'utf8')
  const partnerCss = readFileSync(new URL('../src/agent-client/styles-partner.css', import.meta.url), 'utf8')
  const upstreamReasoningCss = readUpstreamOr(UPSTREAM_REASONING_REL, FALLBACK_REASONING_CSS)
  const upstreamDisclosureCss = readUpstreamOr(UPSTREAM_DISCLOSURE_REL, FALLBACK_DISCLOSURE_CSS)
  const builtAgentClient = await readAgentClientSource()

  const kodeSelector = '[data-conversation-content][data-kode-scene] [data-variant="think"][data-expanded] [data-open] [data-disclosure-header]'
  const upstreamSelector = '._r9k2m_root[data-expanded] [data-open] [data-disclosure-header]'
  assert.deepEqual(selectorSpecificity(kodeSelector), [0, 6, 0], 'Kode scene selector has exact (0,6,0) specificity with zero CSS Modules hashes')
  assert.deepEqual(selectorSpecificity(upstreamSelector), [0, 4, 0], 'upstream ReasoningRow.module.css header selector has (0,4,0) specificity')

  const rulePattern = /\[data-conversation-content\]\[data-kode-scene\]\s+\[data-variant="think"\]\[data-expanded\]\s+\[data-open\]\s+\[data-disclosure-header\]\s*\{\s*position:\s*static;\s*background:\s*transparent;\s*\}/
  assert.match(sceneSidebarCss, rulePattern, 'styles-scene-sidebar.css declares minimal scene override with position:static + background:transparent')
  assert.match(builtAgentClient, rulePattern, 'compiled agent-client bundle includes the scene thinking disclosure header override')

  assert.doesNotMatch(partnerCss, /data-disclosure-header|data-variant="think"/, 'styles-partner.css contains no rule overriding thinking disclosure headers')
  assert.match(
    upstreamReasoningCss,
    /\.root\[data-expanded\]\s+\[data-open\]\s+\[data-disclosure-header\]\s*\{[^}]*position:\s*sticky;[^}]*background:\s*var\(--dsw-alias-bg-base\);/s,
    'upstream ReasoningRow.module.css still carries the sticky bg-base disclosure header rule',
  )
  const otherBgBaseInReasoning = upstreamReasoningCss
    .replace(/\.root\[data-expanded\]\s+\[data-open\]\s+\[data-disclosure-header\]\s*\{[^}]*\}/s, '')
  assert.doesNotMatch(otherBgBaseInReasoning, /--dsw-alias-bg-base/, 'no other ReasoningRow.module.css child sets --dsw-alias-bg-base')
  assert.doesNotMatch(upstreamDisclosureCss, /--dsw-alias-bg-base/, 'DisclosureRow.module.css sets no --dsw-alias-bg-base on any child')
})

test('headless Chrome: dark & light × static / motion video / snapshot / plain wallpaper matrix for thinking disclosure header (expanded, collapsed, and scrolled)', { skip: !CHROME_PATH, timeout: 60000 }, async () => {
  const builtAgentClient = await readAgentClientSource()
  const compiledKodeCss = [
    extractTemplateLiteralAt(builtAgentClient, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(builtAgentClient, '@property --kode-scene-scrim-alpha{'),
  ].join('\n')

  const baseCss = readUpstreamOr(UPSTREAM_BASE_REL, '')
  const themeCss = readUpstreamOr(UPSTREAM_THEME_REL, FALLBACK_THEME_CSS)
  const disclosureCss = prefixCssModules(readUpstreamOr(UPSTREAM_DISCLOSURE_REL, FALLBACK_DISCLOSURE_CSS), '_d4p8q')
  const reasoningCss = prefixCssModules(readUpstreamOr(UPSTREAM_REASONING_REL, FALLBACK_REASONING_CSS), '_r9k2m')

  // Mount upstream ReasoningRow.module.css AFTER compiled Kode CSS to verify (0,6,0) > (0,4,0) beats late-injected chat styles.
  const html = `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8" />
<style>${baseCss}\n${themeCss}</style>
<style id="kode-compiled-css">${compiledKodeCss}</style>
<style id="upstream-chat-css">${disclosureCss}\n${reasoningCss}</style>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; }
  [data-phase] { position: relative; width: 960px; height: 420px; display: flex; flex-direction: column; overflow: hidden; }
  [data-conversation-content] { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; }
  [data-conversation-scroll] { position: relative; flex: 1; min-height: 0; overflow-y: auto; padding: 66px 24px 160px; }
  .tall-thinking-prose { height: 720px; line-height: 20px; }
</style>
</head>
<body>
  <div data-phase="active" data-kode-topbar="partner">
    <header data-window-drag="">
      <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
        <div class="kode-pg-island kode-pg-left"><span class="kode-pg-name">小奏-Kode</span></div>
      </div>
    </header>
    <div id="conv" data-conversation-content="" data-content-phase="active"
      style="--kode-scene-image:linear-gradient(135deg,#38bdf8 0%,#818cf8 100%)">
      <div id="scene-video" class="kode-scene-video" data-scene-mode="still" aria-hidden="true"></div>
      <div id="scrollport" data-conversation-scroll="">
        <!-- Expanded ReasoningRow -->
        <div id="think-expanded" class="_r9k2m_root" data-variant="think" data-state="ok" data-expanded="">
          <div id="disclosure-open" class="_d4p8q_root" data-open="">
            <div id="header-expanded" class="_d4p8q_header" data-disclosure-header="">
              <div class="_d4p8q_row _r9k2m_row" data-disclosure-row="" data-expandable="" role="button" tabindex="0" aria-expanded="true">
                <span class="_d4p8q_leading _r9k2m_leading">^</span>
                <span class="_d4p8q_title _r9k2m_title">已深度思考（用时 6 秒）</span>
              </div>
            </div>
            <div id="think-body" class="_r9k2m_thinkBody">
              <div class="tall-thinking-prose">Long reasoning body line 1...</div>
            </div>
          </div>
        </div>

        <!-- Collapsed ReasoningRow -->
        <div id="think-collapsed" class="_r9k2m_root" data-variant="think" data-state="ok" data-preview="">
          <div id="disclosure-closed" class="_d4p8q_root">
            <div id="header-collapsed" class="_d4p8q_header" data-disclosure-header="">
              <div class="_d4p8q_row _r9k2m_row" data-disclosure-row="" data-expandable="" role="button" tabindex="0" aria-expanded="false">
                <span class="_d4p8q_leading _r9k2m_leading">&gt;</span>
                <span class="_d4p8q_title _r9k2m_title">思考过程</span>
                <span class="_r9k2m_separator" aria-hidden="true"></span>
                <span class="_r9k2m_summary"><span class="_r9k2m_summaryText">摘要预览</span></span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-thinking-header-bg-' })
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
      if (!msg.id || !pending.has(msg.id)) return
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error) reject(new Error(msg.error.message))
      else resolve(msg.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate failed')
      }
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 600, deviceScaleFactor: 2, mobile: false })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const inspectScenario = ({ dark, mode }) => evaluate(`(() => {
      const conv = document.getElementById('conv');
      const video = document.getElementById('scene-video');
      const scrollport = document.getElementById('scrollport');
      document.body.toggleAttribute('data-ds-dark-theme', ${Boolean(dark)});

      if (${JSON.stringify(mode)} === 'plain') {
        conv.removeAttribute('data-kode-scene');
        conv.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-glass');
        video.style.display = 'none';
      } else if (${JSON.stringify(mode)} === 'static') {
        conv.setAttribute('data-kode-scene', 'kanade');
        conv.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-glass');
        video.style.display = 'none';
      } else if (${JSON.stringify(mode)} === 'static-snapshot') {
        conv.setAttribute('data-kode-scene', 'kanade');
        conv.removeAttribute('data-kode-scene-motion');
        document.body.removeAttribute('data-kode-scene-motion');
        document.body.setAttribute('data-kode-scene-glass', 'snapshot');
        video.style.display = 'none';
      } else if (${JSON.stringify(mode)} === 'motion') {
        conv.setAttribute('data-kode-scene', 'kanade');
        conv.setAttribute('data-kode-scene-motion', '');
        document.body.setAttribute('data-kode-scene-motion', '');
        document.body.setAttribute('data-kode-scene-glass', 'snapshot');
        video.style.display = '';
        video.setAttribute('data-scene-mode', 'motion');
      }

      scrollport.scrollTop = 0;
      document.body.offsetHeight;

      const expandedHeader = document.getElementById('header-expanded');
      const collapsedHeader = document.getElementById('header-collapsed');
      const thinkBody = document.getElementById('think-body');
      const expCs = getComputedStyle(expandedHeader);
      const colCs = getComputedStyle(collapsedHeader);
      const bodyCs = getComputedStyle(thinkBody);
      const topAtRest = expandedHeader.getBoundingClientRect().top;

      scrollport.scrollTop = 220;
      document.body.offsetHeight;
      const topAfterScroll = expandedHeader.getBoundingClientRect().top;
      scrollport.scrollTop = 0;

      return {
        expanded: {
          backgroundColor: expCs.backgroundColor,
          position: expCs.position,
          topAtRest,
          topAfterScroll,
        },
        thinkBodyBg: bodyCs.backgroundColor,
        collapsed: {
          backgroundColor: colCs.backgroundColor,
          position: colCs.position,
        },
      };
    })()`)

    for (const dark of [true, false]) {
      const themeLabel = dark ? 'dark' : 'light'
      const expectedOpaqueBg = dark ? 'rgb(21, 21, 23)' : 'rgb(255, 255, 255)'

      // 1. Wallpaper scenes: static, static+snapshot, and dynamic motion video
      for (const mode of ['static', 'static-snapshot', 'motion']) {
        const snap = await inspectScenario({ dark, mode })
        const tag = `${themeLabel}/${mode}`
        assert.equal(snap.expanded.backgroundColor, 'rgba(0, 0, 0, 0)', `${tag}: expanded thinking header background is transparent`)
        assert.equal(snap.expanded.position, 'static', `${tag}: expanded thinking header position is static (no sticky overlap)`)
        assert.equal(snap.thinkBodyBg, 'rgba(0, 0, 0, 0)', `${tag}: expanded thinking body stays transparent`)
        assert.equal(
          snap.expanded.topAfterScroll,
          snap.expanded.topAtRest - 220,
          `${tag}: expanded thinking header scrolls in-flow instead of sticking (rest=${snap.expanded.topAtRest}, scrolled=${snap.expanded.topAfterScroll})`,
        )
        assert.equal(snap.collapsed.backgroundColor, 'rgba(0, 0, 0, 0)', `${tag}: collapsed thinking header stays transparent`)
        assert.equal(snap.collapsed.position, 'static', `${tag}: collapsed thinking header stays static`)
      }

      // 2. Plain / no-wallpaper scene: 100% preserves upstream sticky + var(--dsw-alias-bg-base)
      const plain = await inspectScenario({ dark, mode: 'plain' })
      const plainTag = `${themeLabel}/plain`
      assert.equal(plain.expanded.position, 'sticky', `${plainTag}: plain non-scene expanded header retains upstream position:sticky`)
      assert.equal(plain.expanded.backgroundColor, expectedOpaqueBg, `${plainTag}: plain non-scene expanded header retains upstream opaque bg-base (${expectedOpaqueBg})`)
      assert.equal(plain.expanded.topAfterScroll, plain.expanded.topAtRest, `${plainTag}: plain non-scene expanded header stays sticky during long-thought scroll`)
      assert.equal(plain.collapsed.backgroundColor, 'rgba(0, 0, 0, 0)', `${plainTag}: collapsed thinking header stays transparent`)
      assert.equal(plain.collapsed.position, 'static', `${plainTag}: collapsed thinking header stays static`)
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
