import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { headlessArgs, resolveChrome } from './headless-chrome.js'

const source = await readAgentClientSource()
const viewer = readFileSync(new URL('../src/agent-client/image-lightbox.js', import.meta.url), 'utf8')
const styles = readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8')
const shared = readFileSync(new URL('../src/agent-client/shared-conversation.js', import.meta.url), 'utf8')
const attachments = readFileSync(new URL('../src/agent-client/attachment-previews.js', import.meta.url), 'utf8')
const sessionImages = readFileSync(new URL('../src/agent-client/session-images-view.js', import.meta.url), 'utf8')

test('image viewer mounts a top-level full-window overlay and intercepts every session image preview button', () => {
  assert.match(source, /installKodeImageZoom\(ctx\)/)
  assert.match(viewer, /ctx\.slots\.register\(\{\s*name: 'shell\.overlay',\s*id: 'kode-image-viewer'/)
  assert.match(viewer, /createPortal\(h\(KodeImageLightbox[\s\S]*document\.body\)/)
  assert.match(viewer, /globalThis\.window\?\.addEventListener\?\.\('click', onClick, true\)/)
  assert.match(viewer, /button\[data-variant\], \.kode-attachment-image, \.kode-file-media-button/)
  assert.match(viewer, /data-slot="conversation\.chat\.flow"/)
  assert.match(viewer, /image\.loading === 'lazy' && image\.decoding === 'async'/)
  assert.match(viewer, /event\.preventDefault\(\)[\s\S]*event\.stopPropagation\(\)[\s\S]*openKodeImageViewer/)
})

test('image viewer supports full-window zoom, trackpad pinch, drag, double click and keyboard reset', () => {
  assert.match(viewer, /event\.ctrlKey \|\| event\.metaKey/)
  assert.match(viewer, /'gesturestart'/)
  assert.match(viewer, /'gesturechange'/)
  assert.match(viewer, /'gestureend'/)
  assert.match(viewer, /onDoubleClick/)
  assert.match(viewer, /onPointerMove/)
  assert.match(viewer, /event\.key === 'Escape'/)
  assert.match(viewer, /event\.key === '0'/)
  assert.match(styles, /\.kode-image-viewer\{position:fixed;inset:0;z-index:10000;[^}]*background:#0a0c0b/)
  assert.match(styles, /\.kode-image-viewer-stage\{[^}]*pointer-events:none/)
  assert.match(styles, /\.kode-image-viewer-image\{[^}]*pointer-events:auto/)
})

test('session message images and sidebar previews open the shared viewer directly', () => {
  assert.match(shared, /className: 'kode-file-media-button'/)
  assert.match(shared, /onClick: \(\) => openKodeImageViewer\(/)
  assert.match(attachments, /item\.kind === 'image'[\s\S]*openKodeImageViewer/)
  assert.match(attachments, /className: 'kode-attachment-image'[\s\S]*openKodeImageViewer\(\{ src: item\.src/)
  assert.match(sessionImages, /onClick: \(\) => openKodeImageViewer\(\{ src: url/)
  assert.doesNotMatch(sessionImages, /document\.createElement\('dialog'\)/)
})

test('conversation and markdown image buttons open the shared viewer while avatars and drags are ignored', () => {
  class Element {}
  const listeners = new Map()
  const window = {
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    removeEventListener(type, fn) {
      listeners.set(type, (listeners.get(type) ?? []).filter(candidate => candidate !== fn))
    },
  }
  const document = {
    body: { style: {} },
  }
  const cleanups = []
  const ctx = {
    slots: { inject(_name, fn) { fn(); return () => {} }, register() { return () => {} } },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  }
  const api = runInNewContext(viewer + '\n;({ installKodeImageZoom, kodeImageViewerSnapshot, closeKodeImageViewer, kodeImagePreviewButton })', {
    Element,
    document,
    window,
    h: (type, props, ...children) => ({ type, props, children }),
    createPortal: value => value,
    IconCloseOutlineRegular: () => null,
    IconPlusOutlineRegular: () => null,
    IconRefreshOutlineRegular: () => null,
    kodeT: value => value,
    useRef: value => ({ current: value }),
    useState: value => [value, () => {}],
    useMemo: fn => fn(),
    useEffect() {},
    useCallback: fn => fn,
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  })
  api.installKodeImageZoom(ctx)
  const dispatch = (type, event) => {
    for (const listener of listeners.get(type) ?? []) listener(event)
  }
  const clickEvent = (target, detail = 1) => ({
    button: 0,
    detail,
    target,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
  })
  const makeImage = () => {
    const image = new Element()
    image.tagName = 'IMG'
    image.src = 'https://example.test/screenshot.png'
    image.currentSrc = image.src
    image.alt = 'screenshot'
    image.loading = 'lazy'
    image.decoding = 'async'
    return image
  }
  const markdownButton = image => {
    const flow = new Element()
    const button = new Element()
    button.tagName = 'BUTTON'
    button.textContent = ''
    button.attributes = { title: '查看大图', 'aria-label': '查看大图: screenshot' }
    button.hasAttribute = name => name in button.attributes
    button.matches = () => false
    button.querySelectorAll = selector => selector === 'img' ? [image] : []
    button.closest = selector => selector === 'button' ? button
      : selector.includes('conversation.chat.flow') ? flow
        : selector.includes('avatar') || selector === '.kode-image-viewer' ? null : null
    image.closest = selector => selector === 'button' ? button : null
    return button
  }

  const markdownImage = makeImage()
  const markdown = markdownButton(markdownImage)
  dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 })
  const markdownClick = clickEvent(markdownImage)
  dispatch('click', markdownClick)
  assert.equal(markdownClick.defaultPrevented, true)
  assert.equal(markdownClick.stopped, true)
  assert.equal(api.kodeImageViewerSnapshot().src, markdownImage.src)
  assert.equal(api.kodeImageViewerSnapshot().alt, 'screenshot')
  api.closeKodeImageViewer()

  dispatch('pointerdown', { button: 0, clientX: 10, clientY: 10 })
  dispatch('pointermove', { clientX: 30, clientY: 10 })
  const draggedClick = clickEvent(markdownImage)
  dispatch('click', draggedClick)
  assert.equal(draggedClick.defaultPrevented, false)
  assert.equal(api.kodeImageViewerSnapshot(), null)

  const official = makeImage()
  const officialButton = markdownButton(official)
  officialButton.matches = selector => selector.includes('button[data-variant]')
  assert.equal(api.kodeImagePreviewButton(official), official)
  const avatar = markdownButton(makeImage())
  avatar.closest = selector => selector.includes('avatar') ? new Element() : selector === 'button' ? avatar : null
  assert.equal(api.kodeImagePreviewButton(avatar), null)

  for (const dispose of cleanups) dispose()
  assert.equal((listeners.get('click') ?? []).length, 0)
})

test('headless Chromium: the image viewer covers the whole window and centers its toolbar at wide and narrow sizes', t => {
  const chrome = resolveChrome()
  if (!chrome) return t.skip('headless Chrome is not installed')
  const style = {}
  runInNewContext(readFileSync(new URL('../src/agent-client/styles.js', import.meta.url), 'utf8'), {
    document: { createElement: () => style, head: { append() {} } },
    ctx: { effect() {} },
    sidebarIconSize: 16,
    automationMask: '',
    pluginMask: '',
  })
  const dir = mkdtempSync(join(tmpdir(), 'kode-image-viewer-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const page = join(dir, 'viewer.html')
  writeFileSync(page, `<!doctype html><meta charset="utf-8">
    <style>html,body{margin:0;width:100%;height:100%}body{--dsh-frame-chrome-top:0px;overflow:hidden}</style>
    <style>${style.textContent}</style>
    <div style="position:fixed;inset:0;background:red"></div>
    <div class="kode-image-viewer" id="viewer">
      <div class="kode-image-viewer-mask" id="mask"></div>
      <div class="kode-image-viewer-stage" id="stage">
        <img class="kode-image-viewer-image" id="image" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='1600' height='900'/%3E">
      </div>
      <button class="kode-image-viewer-close" type="button">×</button>
      <div class="kode-image-viewer-toolbar" id="toolbar">
        <button type="button">−</button><button class="kode-image-viewer-percent" type="button">100%</button>
        <button type="button">+</button><button class="kode-image-viewer-fit" type="button">适应窗口</button>
      </div>
    </div>
    <pre id="result"></pre>
    <script>
      const rect = id => { const r = document.getElementById(id).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height } }
      const viewer = document.getElementById('viewer')
      const mask = getComputedStyle(document.getElementById('mask'))
      const stage = getComputedStyle(document.getElementById('stage'))
      const image = getComputedStyle(document.getElementById('image'))
      const viewerStyle = getComputedStyle(viewer)
      document.getElementById('result').textContent = JSON.stringify({
        viewport: { width: innerWidth, height: innerHeight },
        rect: rect('viewer'), mask: rect('mask'), stage: rect('stage'), toolbar: rect('toolbar'),
        zIndex: viewerStyle.zIndex, background: viewerStyle.backgroundColor, maskBackground: mask.backgroundColor,
        stagePointerEvents: stage.pointerEvents, imagePointerEvents: image.pointerEvents,
        covered: Boolean(document.elementFromPoint(innerWidth - 8, innerHeight / 2)?.closest('.kode-image-viewer')),
      })
    </script>`)
  for (const [width, height] of [[1280, 800], [520, 800]]) {
    const profile = join(dir, `profile-${width}`)
    mkdirSync(profile)
    const html = execFileSync(chrome, [
      ...headlessArgs,
      '--force-prefers-reduced-motion',
      `--window-size=${width},${height}`,
      `--user-data-dir=${profile}`,
      '--dump-dom',
      `file://${page}`,
    ], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'] })
    const metrics = JSON.parse(html.match(/<pre id="result">(.*?)<\/pre>/s)[1])
    assert.equal(metrics.viewport.width, width)
    assert.ok(metrics.viewport.height >= 600)
    const viewport = {
      left: 0,
      top: 0,
      right: metrics.viewport.width,
      bottom: metrics.viewport.height,
      width: metrics.viewport.width,
      height: metrics.viewport.height,
    }
    assert.deepEqual(metrics.rect, viewport)
    assert.deepEqual(metrics.mask, viewport)
    assert.deepEqual(metrics.stage, viewport)
    assert.equal(metrics.zIndex, '10000')
    assert.equal(metrics.background, 'rgb(10, 12, 11)')
    assert.equal(metrics.maskBackground, 'rgb(10, 12, 11)')
    assert.equal(metrics.stagePointerEvents, 'none')
    assert.equal(metrics.imagePointerEvents, 'auto')
    assert.equal(metrics.covered, true)
    assert.ok(metrics.toolbar.left >= 0 && metrics.toolbar.right <= width, JSON.stringify(metrics.toolbar))
    assert.ok(Math.abs((metrics.toolbar.left + metrics.toolbar.right) / 2 - width / 2) <= 1.5)
  }
})
