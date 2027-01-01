import { readSection } from '../scripts/client-section.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { inflateSync } from 'node:zlib'

const stylesSource = readSection('styles.js')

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
  // the actual panel DOM. Full-bleed wallpaper and macOS surface stay intact.
  const rule = css.match(/^\[data-conversation-content\]:has\(\[data-chat-aside\] \[data-session-panel-probe\]\[data-session-panel-reserve\]\):not\(:has\(\[data-chat-aside\] \[data-session-panel\]\)\)\{--dsh-chat-end-reserve:0px\}/m)
  assert.ok(rule, 'found the empty-reserve override with the docked-panel guard')
  assert.doesNotMatch(css, /--kode-scene-width|--kode-scene-feather/)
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
        rootWidth: +root.getBoundingClientRect().width.toFixed(2),
        sceneBackgroundSize: s.backgroundSize,
        sceneBeforeContent: getComputedStyle(root, '::before').content,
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
    document.querySelector('[data-chat-aside]').append(panel)
    const withBoth = read()
    document.getElementById('sidebar').removeAttribute('data-sidebar-right-open')
    document.getElementById('out').textContent = JSON.stringify({ withFix, withoutFix, withPanel, withOpenSidebar, withBoth })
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
    assert.equal(result.withFix.sceneBackgroundSize, 'cover',
      'scene wallpaper covers 100% of [data-conversation-content]')
    assert.equal(result.withFix.sceneBeforeContent, 'none',
      'scene wallpaper is full-bleed on root rather than confined to a ::before column')
    assert.equal(result.withFix.rootWidth, 1079)

    assert.deepEqual(result.withOpenSidebar, result.withFix)
    for (const name of ['withPanel', 'withBoth']) {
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

function decodePngRgb(buf) {
  let pos = 8, width = 0, height = 0, colorType = 0
  const idat = []
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos)
    const type = buf.toString('ascii', pos + 4, pos + 8)
    const chunk = buf.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = chunk.readUInt32BE(0)
      height = chunk.readUInt32BE(4)
      colorType = chunk[9]
    } else if (type === 'IDAT') {
      idat.push(chunk)
    } else if (type === 'IEND') break
  }
  const raw = inflateSync(Buffer.concat(idat))
  const bpp = colorType === 6 ? 4 : 3
  const stride = width * bpp
  const rows = []
  let prev = new Uint8Array(stride)
  let offset = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[offset++]
    const row = new Uint8Array(raw.subarray(offset, offset + stride))
    offset += stride
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      if (filter === 1) row[i] = (row[i] + a) & 0xff
      else if (filter === 2) row[i] = (row[i] + b) & 0xff
      else if (filter === 3) row[i] = (row[i] + ((a + b) >> 1)) & 0xff
      else if (filter === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        row[i] = (row[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff
      }
    }
    rows.push(row)
    prev = row
  }
  return {
    width,
    height,
    at(x, y) {
      const row = rows[Math.min(height - 1, Math.max(0, Math.floor(y)))]
      const idx = Math.min(width - 1, Math.max(0, Math.floor(x))) * bpp
      return [row[idx], row[idx + 1], row[idx + 2]]
    },
  }
}

test('16:9 side-framed conversation wallpaper remains visible in left and right gutters when unused reserve collapses', async () => {
  const chrome = resolveChrome()
  if (!chrome) return

  const css = runtimeCss()
  const dir = await mkdtemp(join(tmpdir(), 'kode-dock-scene-px-'))
  try {
    // 16:9 (1600x900) side-framed scene matching gallery artwork composition:
    // left 0..22% warm gold window, center 22..78% quiet navy wall, right 78..100% cyan bookshelf.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="900" viewBox="0 0 1600 900">
      <rect x="0" y="0" width="352" height="900" fill="#ff9f1c"/>
      <rect x="352" y="0" width="896" height="900" fill="#1e2433"/>
      <rect x="1248" y="0" width="352" height="900" fill="#00d2ff"/>
    </svg>`
    const bgPath = join(dir, 'scene-16x9.svg')
    const htmlPath = join(dir, 'fixture.html')
    const shotPath = join(dir, 'shot.png')
    await writeFile(bgPath, svg, 'utf8')
    await writeFile(htmlPath, `<!doctype html>
<html data-kode-platform="macos">
<head>
<meta charset="utf-8">
<style>
  html, body { margin: 0; padding: 0; background: rgb(27, 27, 28); }
  :root { --dsw-alias-bg-base: rgb(24, 25, 28); --dsw-alias-border-l3: rgb(50, 50, 50); --dsw-specific-sidebar-fill: rgb(27, 27, 28); }
</style>
<style>${css}</style>
<style>${upstreamCss}
  [data-conversation-content] { width: 1080px; height: 600px; }
</style>
</head>
<body data-ds-dark-theme>
  <div id="root" data-conversation-content data-kode-scene style="--kode-scene-image: url(&quot;file://${bgPath}&quot;)">
    <div class="wSkVaW_scrollBody">
      <div data-chat-aside><span class="_4AvF3W_dockProbe" data-session-panel-probe data-session-panel-reserve></span></div>
      <div class="EvIC1a_column"></div>
    </div>
    <div class="wSkVaW_composerSeat"><div class="composerCard"></div></div>
  </div>
</body>
</html>`, 'utf8')

    execFileSync(chrome, [
      ...headlessArgs,
      '--disable-gpu', '--no-sandbox', '--force-device-scale-factor=1',
      '--window-size=1080,600',
      `--user-data-dir=${join(dir, 'chrome-profile')}`,
      `--screenshot=${shotPath}`,
      `file://${htmlPath}`,
    ], { timeout: 20000, stdio: ['ignore', 'ignore', 'ignore'] })

    const png = decodePngRgb(await readFile(shotPath))
    const left = png.at(80, 300)
    const center = png.at(540, 300)
    const right = png.at(1000, 300)

    // Left 0..22% warm gold (#ff9f1c blended at 18% under Direction B balanced 0.82 dark scrim over rgb(24,25,28) -> rgb(65,49,28))
    assert.ok(left[0] > 55 && left[0] > left[2] + 25,
      `left side-framed wallpaper artwork is visible instead of cropped out (got rgb(${left.join(',')}))`)
    // Center 22..78% quiet navy stays low-contrast behind centered messages
    assert.ok(center[0] < 40 && center[1] < 45,
      `center transcript backdrop stays quiet for readability (got rgb(${center.join(',')}))`)
    // Right 78..100% cyan (#00d2ff blended at 18% under Direction B balanced 0.82 dark scrim over rgb(24,25,28) -> rgb(20,63,69))
    assert.ok(right[2] > 55 && right[2] > right[0] + 35,
      `right side-framed wallpaper artwork is visible instead of cropped out (got rgb(${right.join(',')}))`)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
