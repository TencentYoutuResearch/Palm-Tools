import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'

const stylesSource = await readFile(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')

function runtimeCss() {
  let css = ''
  const styleNode = { textContent: '', remove() {} }
  vm.runInNewContext(stylesSource, {
    document: { createElement: () => styleNode, head: { append(node) { css = node.textContent } } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  return css
}

// The upstream chain that turns a pinned session-panel probe into the chat's
// right-hand end inset (see @deepseek-ai/dsh-client-ui-session-panel and
// @deepseek-ai/dsh-client-ui-conversation). Shipped after our stylesheet, like
// the DSH plugin style tags that follow the Kode style tag in document.head.
const upstreamCss = `
@property --dsh-chat-end-reserve{syntax:"<length>";inherits:false;initial-value:0}
@property --dsh-chat-end-inset-resolved{syntax:"<length>";inherits:false;initial-value:0}
@property --dsh-chat-end-inset{syntax:"<length>";inherits:true;initial-value:0}
[data-conversation-content]{
  --dsh-conversation-viewport-width:1072px;
  --dsh-chat-content-width-resolved:690.56px;
  --dsh-chat-content-width:var(--dsh-chat-content-width-resolved);
  --dsh-composer-side-clearance:16px;
  --dsh-chat-end-reserve-max:calc(var(--dsh-conversation-viewport-width) - var(--dsh-chat-content-width-resolved) - var(--dsh-composer-side-clearance) - 16px);
  --dsh-chat-end-inset-resolved:min(max(0px,calc((var(--dsh-chat-end-reserve-max) - var(--dsh-chat-end-reserve,0px)) * 10000000 + 1000px)),calc(2 * max(0px,var(--dsh-chat-end-reserve,0px) - (var(--dsh-conversation-viewport-width) - var(--dsh-chat-content-width-resolved)) / 2)));
  --dsh-chat-end-inset:var(--dsh-chat-end-inset-resolved);
  --panel-clear:40px;--panel-edge:8px;--panel-min-width:300px;
}
[data-conversation-content]:has(._4AvF3W_dockProbe[data-session-panel-reserve]){--dsh-chat-end-reserve:calc(var(--panel-clear) + var(--panel-edge) + var(--panel-min-width))}
.wSkVaW_scrollBody{padding-inline-end:var(--dsh-chat-end-inset);display:flex;flex-direction:column}
[data-chat-aside]{margin-inline-end:calc(-1 * var(--dsh-chat-end-inset,0px));height:0}
.EvIC1a_column{max-width:var(--dsh-chat-content-width,880px);width:100%;margin-inline:auto;height:20px}
.wSkVaW_composerSeat{--dsh-chat-end-inset:initial;display:flex}
.composerCard{max-width:calc(var(--dsh-chat-content-width) + 32px);width:100%;height:20px;margin-inline:auto}
[data-conversation-content]{width:1079px;height:600px}
`

test('unused docked-panel reserve is dropped while real panels keep the upstream layout', async () => {
  const css = runtimeCss()
  // Static contract: only the unused --dsh-chat-end-reserve changes, gated on
  // the actual panel DOM. #261's scene width axis and macOS surface stay intact.
  const rule = css.match(/html:not\(:has\(\[data-sidebar-right-panel\]\[data-sidebar-right-open\]\)\) \[data-conversation-content\]:has\(\[data-chat-aside\] \[data-session-panel-probe\]\[data-session-panel-reserve\]\):not\(:has\(\[data-chat-aside\] \[data-session-panel\]\)\)\{--dsh-chat-end-reserve:0px\}/)
  assert.ok(rule, 'found the empty-reserve override with both real-panel guards')
  assert.match(css, /--kode-scene-width:min\(max\(0px,100% - var\(--dsh-chat-end-inset,0px\)\),var\(--dsh-chat-content-width,880px\)\)/)
  assert.match(css, /background-color:\s*var\(--dsw-alias-bg-base\)/)

  const chrome = resolveChrome()
  if (!chrome) return

  const dir = await mkdtemp(join(tmpdir(), 'kode-dock-reserve-'))
  try {
    const htmlPath = join(dir, 'dock-reserve.html')
    const html = `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8">
<style>:root{--dsw-alias-bg-base:rgb(24,25,28);--dsw-alias-border-l3:rgb(50,50,50);--dsw-specific-sidebar-fill:rgb(27,27,28)}</style>
<style id="kode-css">${css}</style>
<style>${upstreamCss}</style>
</head>
<body>
  <div id="root" data-conversation-content data-kode-scene>
    <div class="wSkVaW_scrollBody">
      <div data-chat-aside><span class="_4AvF3W_dockProbe" data-session-panel-probe data-session-panel-reserve></span></div>
      <div class="EvIC1a_column"></div>
    </div>
    <div class="wSkVaW_composerSeat"><div class="composerCard"></div></div>
  </div>
  <div id="sidebar" data-sidebar-right-panel="push"></div>
  <pre id="out"></pre>
  <script>
    const root = document.getElementById('root')
    const read = () => {
      const s = getComputedStyle(root)
      const rect = el => { const r = el.getBoundingClientRect(); return { x: +r.x.toFixed(2), width: +r.width.toFixed(2) } }
      return {
        reserve: s.getPropertyValue('--dsh-chat-end-reserve'),
        inset: s.getPropertyValue('--dsh-chat-end-inset'),
        sceneWidth: s.getPropertyValue('--kode-scene-width'),
        sceneLayerWidth: getComputedStyle(root, '::before').width,
        scrollPaddingEnd: getComputedStyle(document.querySelector('.wSkVaW_scrollBody')).paddingInlineEnd,
        asideMarginEnd: getComputedStyle(document.querySelector('[data-chat-aside]')).marginInlineEnd,
        column: rect(document.querySelector('.EvIC1a_column')),
        card: rect(document.querySelector('.composerCard')),
      }
    }
    const withFix = read()
    document.getElementById('kode-css').sheet.disabled = true
    const withoutFix = read()
    document.getElementById('kode-css').sheet.disabled = false
    const panel = document.createElement('aside')
    panel.setAttribute('data-session-panel', 'docked')
    document.querySelector('[data-chat-aside]').append(panel)
    const withPanel = read()
    panel.remove()
    document.getElementById('sidebar').setAttribute('data-sidebar-right-open', '')
    const withOpenSidebar = read()
    document.getElementById('sidebar').removeAttribute('data-sidebar-right-open')
    document.getElementById('out').textContent = JSON.stringify({ withFix, withoutFix, withPanel, withOpenSidebar })
  </script>
</body>
</html>`
    await writeFile(htmlPath, html, 'utf8')
    const dumped = execFileSync(chrome, [
      ...headlessArgs,
      '--disable-gpu', '--no-sandbox',
      `--user-data-dir=${join(dir, 'chrome-profile')}`,
      '--dump-dom', `file://${htmlPath}`,
    ], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'] })
    const match = dumped.match(/<pre id="out">([\s\S]*?)<\/pre>/)
    assert.ok(match, 'headless Chrome dumped computed style JSON')
    const result = JSON.parse(match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&'))

    // Without the override the pinned probe reserves 348px and squeezes the
    // transcript/composer into the left 765px, exposing the frame fill on the right.
    assert.equal(result.withoutFix.reserve, '348px')
    assert.equal(result.withoutFix.inset, '314.56px')
    assert.equal(result.withoutFix.scrollPaddingEnd, '314.56px')
    assert.equal(result.withoutFix.asideMarginEnd, '-314.56px')

    // With the override the empty gutter collapses and the untouched column
    // width recenters; the composer card keeps its max-width geometry.
    assert.equal(result.withFix.reserve, '0px')
    assert.equal(result.withFix.inset, '0px')
    assert.equal(result.withFix.scrollPaddingEnd, '0px')
    assert.equal(result.withFix.asideMarginEnd, '0px')
    assert.ok(result.withFix.column.x > result.withoutFix.column.x + 100,
      `transcript recenters in the content root (${result.withoutFix.column.x} -> ${result.withFix.column.x})`)
    assert.equal(result.withFix.column.width, result.withoutFix.column.width, 'transcript width is unchanged')
    assert.equal(result.withFix.card.width, result.withoutFix.card.width, 'composer card width is unchanged')
    assert.match(result.withFix.sceneWidth, /^min\(max\(0px,100% - 0px\),690\.56px\)$/,
      '#261 scene width axis follows the collapsed inset')
    assert.ok(Math.abs(parseFloat(result.withFix.sceneLayerWidth) - result.withFix.column.width) < 0.1,
      `#261 scene layer stays confined to the transcript column (${result.withFix.sceneLayerWidth} vs ${result.withFix.column.width}px)`)

    // A real docked session panel or an opened right sidebar keeps the exact
    // upstream reserve/inset geometry.
    for (const name of ['withPanel', 'withOpenSidebar']) {
      const state = result[name]
      assert.equal(state.reserve, result.withoutFix.reserve, `${name} keeps the reserve`)
      assert.equal(state.inset, result.withoutFix.inset, `${name} keeps the inset`)
      assert.equal(state.column.x, result.withoutFix.column.x, `${name} keeps the transcript position`)
      assert.equal(state.card.width, result.withoutFix.card.width, `${name} keeps the composer geometry`)
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
