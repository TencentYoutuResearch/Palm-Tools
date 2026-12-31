import { readSection } from '../scripts/client-section.js'
/**
 * The macOS window drag contract of an embedded DSH view, measured in Chromium with the
 * real embed script, the real manifest drag region and the client stylesheet's own
 * app-region rules.
 *
 * Electron hands the page's `-webkit-app-region` boxes to the native window, which unions
 * the `drag` boxes and subtracts the `no-drag` boxes in DOM order, by geometry alone: it
 * ignores stacking and overflow clipping. The last box containing a point therefore
 * decides, and a control scrolled underneath the header used to subtract the header's
 * middle from the draggable area. Chromium has no native window, so this test reads the
 * computed values and applies that rule itself. The page is dsh's frame and conversation
 * header over a clipped content surface, laid out from the same selectors and sizes.
 */
import * as headlessChrome from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
// Chrome is started only through the shared launcher. A tree that does not carry it yet
// cannot run this test the supported way, so the test says so instead of passing.
const { launchHeadlessChrome, resolveChrome } = headlessChrome
const skip = !resolveChrome() ? 'headless Chrome is not installed'
  : launchHeadlessChrome ? false : 'test/headless-chrome.js does not export launchHeadlessChrome() yet'
const embed = read('../../../deploy/embed.js')
const manifest = JSON.parse(read('../kode-extension/kode-extension.json'))
const contribution = { drag_region: manifest.contributes.sessionViews.find(view => view.dragRegion).dragRegion }
// The Electron shell builds the embed config with this function; run the real one.
const viewsSource = read('../../../apps/shell-electron/views.mjs')
const viewEmbedConfig = new Function(
  `${viewsSource.slice(viewsSource.indexOf('export function viewEmbedConfig('), viewsSource.indexOf('const sameBounds')).replace(/^export\s+/, '')}\nreturn viewEmbedConfig`,
)()
const config = viewEmbedConfig('kode.new-ui', 'dsh', contribution, 'macos')
// Every rule the Kode client stylesheet declares for the property.
const clientRules = (readSection('styles.js').match(/[^{}]+\{[^{}]*-webkit-app-region:[^{}]*\}/g) ?? []).join('\n')

// dsh's frame (sidebar | centre) and the conversation header above a clipped content
// surface, with Kode's centred message column inside it.
const skeleton = `<!doctype html><html><head><style>
html, body { margin: 0; height: 100%; }
body { font: 13px/1.4 system-ui; color: #222; }
#root, [data-slot="root"] { height: 100%; }
[data-slot="root"] > [class$="_frame"] { display: grid; grid-template-columns: 240px minmax(0px, 1fr); grid-template-rows: minmax(0px, 1fr); height: 100%; overflow: hidden; }
[class$="_sidebarCol"] { overflow: hidden; background: #eee; }
[class$="_logoRow"] { display: flex; align-items: center; height: 38px; padding-left: 78px; box-sizing: border-box; }
[class$="_centerCol"] { display: flex; flex-direction: column; min-width: 0; overflow: hidden; }
[class$="_mainPanel"] { display: flex; flex-direction: column; flex: 1; min-width: 0; min-height: 0; }
[data-phase] { display: flex; flex-direction: column; flex: 1; min-height: 0; }
header[data-window-drag] { display: flex; align-items: center; gap: 8px; box-sizing: border-box; min-height: 38px; padding: 3px 20px 5px 14px; }
.header-leading { display: flex; flex: 1; min-width: 0; align-items: center; gap: 2px; }
.crumbs { flex: 1; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
[data-conversation-content] { flex: 1; min-height: 0; overflow: clip; container-type: inline-size; }
.scroller { height: 100%; overflow-y: auto; }
.column { max-width: clamp(680px, 64cqw, 880px); margin: 0 auto; }
.message { margin: 0 0 16px; }
</style><style id="client-rules"></style></head><body><div id="root"><div data-slot="root"><div class="AppFrame_frame">
  <div class="AppFrame_sidebarCol"><div class="SidebarRoot_logoRow" data-window-drag><button type="button" class="workspace">Workspace</button></div></div>
  <div class="AppFrame_centerCol"><div class="AppFrame_mainPanel"><div data-phase="conversation">
    <header data-window-drag>
      <div class="header-leading" data-conversation-header-leading>
        <span class="kode-lineage-parent"><button type="button" class="kode-parent-crumb"><span class="kode-parent-crumb-arrow">←</span><span class="kode-parent-crumb-name">Parent session</span></button><span class="kode-parent-crumb-sep">/</span></span>
        <span class="crumbs">Child session title</span>
      </div>
      <button type="button" class="header-more" aria-label="More">⋯</button>
    </header>
    <div data-conversation-content><div class="scroller"><div class="column">
      <div class="message" style="height: 220px"></div>
      <div class="message"><details open><summary id="scrolled-control">Tool call: read three files</summary><p style="height: 60px">output</p></details></div>
      <div class="message" style="height: 300px"></div>
      <div class="message"><button type="button" id="in-view-control">Copy</button><p>Message further down.</p></div>
      <div class="message" style="height: 1400px"></div>
    </div></div></div>
  </div></div></div>
</div></div></div></div></body></html>`

// Electron's region for one point: boxes in DOM order, `drag` adds and `no-drag` removes.
const helpers = `window.regionAt = (x, y) => {
  let region = 'none'
  for (const element of document.querySelectorAll('body, body *')) {
    const value = getComputedStyle(element).getPropertyValue('-webkit-app-region')
    if (value !== 'drag' && value !== 'no-drag') continue
    for (const rect of element.getClientRects())
      if (x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom) region = value
  }
  return region
}
window.regionOf = element => getComputedStyle(element).getPropertyValue('-webkit-app-region')
window.rectOf = element => { const { left, right, top, bottom, width, height } = element.getBoundingClientRect(); return { left, right, top, bottom, width, height } }
// Samples at one height from x = from up to x = to, and across a rect's whole width in
// the header's band.
window.along = (from, to, y = 19) => { const points = []; for (let x = Math.ceil(from); x < to; x += 16) points.push([x, y, regionAt(x, y)]); return points }
window.across = rect => [6, 19, 32].flatMap(y => window.along(rect.left, rect.right, y))
// Resolves after the given number of frames, or sooner if the page is not drawing.
window.frames = count => new Promise(resolve => {
  const done = () => { clearTimeout(deadline); resolve() }, deadline = setTimeout(done, 2000)
  const step = index => index === 0 ? done() : requestAnimationFrame(() => step(index - 1))
  step(count)
})
// Every change of the recall mark on <body>, in order.
window.markLog = []
new MutationObserver(records => {
  for (const record of records) if (record.attributeName === 'data-window-drag-recall')
    window.markLog.push(document.body.hasAttribute('data-window-drag-recall') ? 'set' : 'cleared')
}).observe(document.body, { attributes: true, attributeFilter: ['data-window-drag-recall'] })
true`

const HEADER = '[data-phase] header[data-window-drag]'

test('headless Chrome: the macOS conversation header stays draggable over a clipped message column, its controls stay clickable, and resizing pulses the recall mark', { skip, timeout: 90000 }, async t => {
  assert.equal(config.platform, 'macos')
  assert.ok(config.drag?.selector, 'the DSH view declares a drag region')
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-dsh-drag-chrome-' })

  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(pageTarget?.webSocketDebuggerUrl)
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', event => {
      const message = JSON.parse(String(event.data))
      if (!message.id || !pending.has(message.id)) return
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(message.error.message))
      else resolve(message.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const result = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(result.exceptionDetails, undefined, JSON.stringify(result.exceptionDetails))
      return result.result.value
    }
    // Samples the page every few frames until the predicate holds.
    const until = async (expression, predicate, label) => {
      let value
      for (let attempt = 0; attempt < 40; attempt++) {
        value = await evaluate(expression)
        if (predicate(value)) return value
        await evaluate('frames(3)')
      }
      return assert.fail(`${label}: ${JSON.stringify(value)}`)
    }
    const settled = 'window.markLog.length >= 2 && !document.body.hasAttribute("data-window-drag-recall")'

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1904, height: 900, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html: skeleton })
    await evaluate(`(() => { document.getElementById('client-rules').textContent = ${JSON.stringify(clientRules)}; return true })()`)
    // The preload marks the page and exposes the native host before the shell's script runs.
    await evaluate(`(() => {
      for (const [name, value] of Object.entries(${JSON.stringify(config.attributes)})) document.documentElement.setAttribute(name, value)
      window.kodeHost = { request: async () => {} }
      return true })()`)
    await evaluate(helpers)
    // What the shell runs on dom-ready.
    await evaluate(embed.replace('__KODE_EMBED_CONFIG__', JSON.stringify(config)))
    const marked = 'document.documentElement.getAttribute("data-kode-platform")'

    await t.test('installing the watch pulses the recall mark once', async () => {
      await until(marked, value => value === 'macos', 'the embed script marked the page')
      await until(settled, Boolean, 'the install pulse set and cleared the mark')
    })

    // Scroll the first message control up under the header, out of view.
    const geometry = await evaluate(`(() => {
      const scroller = document.querySelector('.scroller'), scrolled = document.querySelector('#scrolled-control')
      scroller.scrollTop += scrolled.getBoundingClientRect().top - 6
      const rect = selector => rectOf(document.querySelector(selector))
      return { header: rect(${JSON.stringify(HEADER)}), sidebarRow: rect('[class$="_logoRow"]'), clipped: rect('#scrolled-control'), inView: rect('#in-view-control'), column: rect('.column'),
        content: rect('[data-conversation-content]'), crumb: rect('.kode-parent-crumb'), more: rect('.header-more'), workspace: rect('.workspace') }
    })()`)
    const G = JSON.stringify(geometry)
    const band = `[...new Set(along((${G}).column.left, (${G}).column.right).map(point => point[2]))]`

    await t.test('the header stays draggable across the message column scrolled under it, and only its controls are excluded', async () => {
      // The scenario: a message control is out of view under the header, clipped by the
      // content surface but still laid out across the header's band.
      assert.ok(geometry.clipped.top >= 0 && geometry.clipped.bottom <= geometry.header.bottom, `the scrolled control lies in the header's band: ${JSON.stringify(geometry)}`)
      assert.ok(geometry.content.top >= geometry.header.bottom - 1, 'the content surface starts below the header')
      assert.ok(geometry.clipped.left > geometry.header.left + 300 && geometry.clipped.right < geometry.header.right - 300, 'the scrolled control sits in the header’s middle')
      assert.ok(geometry.inView.top > geometry.header.bottom && geometry.inView.bottom < 900, 'the other message control is in view')
      assert.ok(geometry.column.width >= 680, 'the message column is the centred wide column')

      // The header's middle drags all the way across the message column, and the whole row
      // between its controls; so does the sidebar's row around its control.
      const samples = await evaluate(`(() => { const g = ${G}
        return [...across(g.column), ...along(g.header.left + 230, g.header.right - 70), ...along(g.sidebarRow.left + 4, g.workspace.left - 4), ...along(g.workspace.right + 4, g.sidebarRow.right - 4)] })()`)
      assert.deepEqual([...new Set(samples.map(point => point[2]))], ['drag'], `the header's middle is draggable: ${JSON.stringify(samples.filter(point => point[2] !== 'drag').slice(0, 8))}`)

      // The row's own controls stay clickable, and nothing else contributes a box.
      const controls = await evaluate(`(() => {
        const g = ${G}, at = rect => regionAt((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)
        return { crumb: at(g.crumb), more: at(g.more), workspace: at(g.workspace),
          crumbValue: regionOf(document.querySelector('.kode-parent-crumb')), moreValue: regionOf(document.querySelector('.header-more')),
          headerValue: regionOf(document.querySelector(${JSON.stringify(HEADER)})), sidebarRowValue: regionOf(document.querySelector('[class$="_logoRow"]')),
          // Chromium inherits the property; only explicit owners contribute a box.
          crumbChildren: [...document.querySelector('.kode-parent-crumb').children].map(regionOf), crumbs: regionOf(document.querySelector('.crumbs')),
          // A control outside a drag row never contributes a box, scrolled under a row or not.
          scrolled: regionOf(document.querySelector('#scrolled-control')), inView: regionOf(document.querySelector('#in-view-control')),
          body: regionOf(document.body), html: regionOf(document.documentElement) }
      })()`)
      assert.deepEqual(controls, {
        crumb: 'no-drag', more: 'no-drag', workspace: 'no-drag', crumbValue: 'no-drag', moreValue: 'no-drag',
        headerValue: 'drag', sidebarRowValue: 'drag',
        crumbChildren: ['none', 'none'], crumbs: 'none', scrolled: 'none', inView: 'none', body: 'none', html: 'none',
      })
    })

    await t.test('a page-wide control rule carves the header out again, which the measurement above rejects', async () => {
      // The rule that caused the bug, added back: the measurements above cannot pass vacuously.
      await evaluate(`(() => { const style = document.createElement('style'); style.id = 'legacy'
        style.textContent = 'button, a, input, textarea, select, summary, [role="button"], [role="tab"] { -webkit-app-region: no-drag; }'; document.head.append(style); return true })()`)
      const carved = await evaluate(`(() => { const g = ${G}
        return { states: ${band}, beside: regionAt(g.column.left - 12, 19), scrolled: regionOf(document.querySelector('#scrolled-control')) } })()`)
      await evaluate(`(() => { document.getElementById('legacy').remove(); return true })()`)
      assert.deepEqual(carved, { states: ['no-drag'], beside: 'drag', scrolled: 'no-drag' }, 'a page-wide control rule subtracts the header’s middle')
      assert.deepEqual(await evaluate(band), ['drag'], 'the row is draggable again once the rule is gone')
    })

    await t.test('widening the window pulses the recall mark for one frame at a time', async () => {
      // Electron only recollects its rects when a computed app-region value changes.
      await evaluate('(() => { window.markLog.length = 0; return true })()')
      await cdp('Emulation.setDeviceMetricsOverride', { width: 2400, height: 900, deviceScaleFactor: 1, mobile: false })
      await until(settled, Boolean, 'resizing the window pulsed the recall mark')
      await evaluate('frames(12)')
      const resized = await evaluate(`({ log: window.markLog.slice(), marked: document.body.hasAttribute('data-window-drag-recall'),
        header: rectOf(document.querySelector(${JSON.stringify(HEADER)})), column: rectOf(document.querySelector('.column')), edge: regionAt(2390, 19) })`)
      assert.ok(resized.header.width > geometry.header.width + 400, 'the row followed the window')
      assert.equal(resized.edge, 'drag')
      assert.ok(resized.log.length >= 2, 'resizing pulsed the mark at least once')
      assert.deepEqual(resized.log, resized.log.map((_entry, index) => index % 2 === 0 ? 'set' : 'cleared'), 'each pulse sets the mark and the next frame clears it')
      assert.equal(resized.marked, false, 'the mark is cleared when the row is still')
    })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
