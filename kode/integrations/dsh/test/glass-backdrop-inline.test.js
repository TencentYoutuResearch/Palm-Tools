import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { inflateSync } from 'node:zlib'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome } from './headless-chrome.js'

const stylesSource = readSection('styles.js')
const sessionAppearanceSource = readFileSync(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')

function extractFullStylesCss() {
  const start = stylesSource.indexOf('style.textContent = `')
  const end = stylesSource.lastIndexOf('\n`')
  return stylesSource
    .slice(start + 'style.textContent = `'.length, end)
    .replace(/\$\{[^}]+\}/g, '16')
}

function decodePngPixel(pngBuffer, sampleX, sampleY) {
  let offset = 8, width = 0, height = 0, bitDepth = 0, colorType = 0
  const idat = []
  while (offset + 8 <= pngBuffer.length) {
    const len = pngBuffer.readUInt32BE(offset)
    const type = pngBuffer.toString('ascii', offset + 4, offset + 8)
    const data = pngBuffer.subarray(offset + 8, offset + 8 + len)
    offset += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]
      colorType = data[9]
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  assert.equal(bitDepth, 8, '8-bit PNG')
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 0
  assert.ok(bpp > 0, `RGB/RGBA PNG (colorType=${colorType})`)
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const recon = Buffer.alloc(height * stride)
  const paeth = (a, b, c) => {
    const p = a + b - c
    const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
    return pa <= pb && pa <= pc ? a : (pb <= pc ? b : c)
  }
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const rowIn = y * (stride + 1) + 1
    const rowOut = y * stride
    for (let i = 0; i < stride; i++) {
      const x = raw[rowIn + i]
      const a = i >= bpp ? recon[rowOut + i - bpp] : 0
      const b = y > 0 ? recon[rowOut - stride + i] : 0
      const c = (y > 0 && i >= bpp) ? recon[rowOut - stride + i - bpp] : 0
      let v = x
      if (filter === 1) v = (x + a) & 0xff
      else if (filter === 2) v = (x + b) & 0xff
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff
      recon[rowOut + i] = v
    }
  }
  const idx = sampleY * stride + sampleX * bpp
  return { r: recon[idx], g: recon[idx + 1], b: recon[idx + 2], a: bpp === 4 ? recon[idx + 3] : 255 }
}

function parseCssColor(css) {
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/.exec(String(css || '').trim())
  if (!m) return null
  return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) }
}

function luminance({ r, g, b }) {
  const chan = v => {
    const s = v / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg), l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function compositeOver(fg, bg) {
  const a = fg.a ?? 1
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  }
}

function makeFakeElement(rect, attrs = {}) {
  const styleMap = new Map()
  const attrMap = new Map(Object.entries(attrs))
  return {
    getBoundingClientRect: () => ({ ...rect }),
    setAttribute: (k, v) => attrMap.set(k, String(v)),
    removeAttribute: k => attrMap.delete(k),
    getAttribute: k => attrMap.get(k) ?? null,
    hasAttribute: k => attrMap.has(k),
    style: {
      setProperty: (k, v) => styleMap.set(k, String(v)),
      getPropertyValue: k => styleMap.get(k) ?? '',
      removeProperty: k => styleMap.delete(k),
    },
    querySelector: () => null,
    closest: () => null,
    _styles: styleMap,
    _attrs: attrMap,
  }
}

test('glass-backdrop: 1/4-res sizing, ObjectURL revoke on replace/stale/dispose, CORS tainted fallback, and zero rAF/scroll loops', async () => {
  const createdUrls = []
  const revokedUrls = []
  let urlSeq = 0
  const urlApi = {
    createObjectURL: () => {
      const u = `blob:kode-glass-${++urlSeq}`
      createdUrls.push(u)
      return u
    },
    revokeObjectURL: u => revokedUrls.push(u),
  }

  let throwTainted = false
  let supportFilter = true
  const observedFilters = []
  const pendingBlobs = []
  const createCanvas = (w, h) => ({
    width: w,
    height: h,
    getContext: () => {
      let curFilter = 'none'
      const ctx = {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        drawImage: () => {
          if (supportFilter) observedFilters.push(curFilter)
        },
      }
      if (supportFilter) {
        Object.defineProperty(ctx, 'filter', {
          get() { return curFilter },
          set(v) { curFilter = v },
          enumerable: true,
          configurable: true,
        })
      }
      return ctx
    },
    toBlob: cb => {
      if (throwTainted) {
        const err = new Error('The canvas has been tainted by cross-origin data.')
        err.name = 'SecurityError'
        throw err
      }
      pendingBlobs.push(() => cb({ size: 1024 }))
    },
  })

  const helper = createGlassBackdrop({ URL: urlApi, createCanvas })
  assert.equal(helper.DEFAULT_BLUR_PX, 10, 'Option B unified blur parameter is 10px')
  assert.equal(helper.DEFAULT_SATURATE_PCT, 115, 'Option B unified saturate parameter is 115%')
  assert.equal(helper.BOOST_DARK_THRESHOLD, 0.48)
  assert.equal(helper.BOOST_LIGHT_THRESHOLD, 0.52)
  assert.equal(helper.BOOST_MAX, 0.28)

  // 0. Zoned 64-pixel metering & adaptive boost math (dark p90 <= 0.48 -> 0, light p10 >= 0.52 -> 0, linear ramp to 0.28, CORS tainted safe fallback)
  assert.deepEqual(
    helper.computeGlassBoosts({ left: { p10: 0.12, p90: 0.35 }, top: { p10: 0.10, p90: 0.48 }, bottom: { p10: 0.15, p90: 0.40 }, card: { p10: 0.14, p90: 0.42 } }, true),
    { left: 0, top: 0, bottom: 0, card: 0 },
    'dark theme normal wallpaper (p90 <= 0.48) keeps boost === 0',
  )
  assert.deepEqual(
    helper.computeGlassBoosts({ left: { p10: 0.65, p90: 0.90 }, top: { p10: 0.52, p90: 0.88 }, bottom: { p10: 0.70, p90: 0.92 }, card: { p10: 0.62, p90: 0.91 } }, false),
    { left: 0, top: 0, bottom: 0, card: 0 },
    'light theme normal wallpaper (p10 >= 0.52) keeps boost === 0',
  )
  const darkExtreme = helper.computeGlassBoosts({ left: { p10: 1, p90: 1 }, top: { p10: 0.73, p90: 0.73 }, bottom: { p10: 0.9, p90: 0.9 }, card: { p10: 1, p90: 1 } }, true)
  assert.equal(darkExtreme.left, 0.28, 'dark theme pure white (p90=1) ramps boost to 0.28 cap')
  assert.ok(Math.abs(darkExtreme.top - 0.14) <= 0.002, `dark theme mid-ramp (p90=0.73) yields ~0.14 (got ${darkExtreme.top})`)
  assert.ok(darkExtreme.bottom > 0.21 && darkExtreme.bottom < 0.28, `dark theme ramp monotonic (got ${darkExtreme.bottom})`)
  const lightExtreme = helper.computeGlassBoosts({ left: { p10: 0, p90: 0 }, top: { p10: 0.27, p90: 0.27 }, bottom: { p10: 0.1, p90: 0.1 }, card: { p10: 0, p90: 0 } }, false)
  assert.equal(lightExtreme.left, 0.28, 'light theme pure black (p10=0) ramps boost to 0.28 cap')
  assert.ok(Math.abs(lightExtreme.top - 0.14) <= 0.002, `light theme mid-ramp (p10=0.27) yields ~0.14 (got ${lightExtreme.top})`)
  assert.deepEqual(helper.computeGlassBoosts(null, true), { left: 0, top: 0, bottom: 0, card: 0 }, 'CORS tainted null zoneLuma falls back safely to 0 boosts')
  const taintedSample = helper.sampleCanvasZoneLuma({ getImageData: () => { throw new Error('SecurityError') } }, 320, 200)
  assert.equal(taintedSample, null, 'sampleCanvasZoneLuma catches CORS SecurityError cleanly')
  let readbackCalls = 0
  const syntheticSample = helper.sampleCanvasZoneLuma({
    getImageData: (_x, _y, w, h) => {
      readbackCalls += 1
      return { data: new Uint8ClampedArray(w * h * 4).fill(255) }
    },
  }, 320, 200)
  assert.equal(readbackCalls, 1, 'sampleCanvasZoneLuma uses a single getImageData readback across all 4 zones')
  assert.equal(syntheticSample.left.p90, 1)
  assert.equal(syntheticSample.top.p90, 1)
  assert.equal(syntheticSample.bottom.p10, 1)
  assert.equal(syntheticSample.card.p10, 1)
  assert.ok(
    helper.DYNAMIC_PANEL_SELECTORS.includes('[data-sidebar-right-panel="push"] [data-dockkit-host="dock"] > [data-dockkit-pane]'),
    'DYNAMIC_PANEL_SELECTORS tracks docked rightbar pane',
  )

  // 1. 1/4-resolution & longest-edge <= 900px
  assert.deepEqual(helper.computeSnapshotSize(1440, 900), { width: 360, height: 225 })
  const uhd = helper.computeSnapshotSize(4000, 2250)
  assert.ok(uhd.width <= 900 && uhd.height <= 900, `4K snapshot caps longest edge <= 900px (got ${JSON.stringify(uhd)})`)
  assert.deepEqual(helper.computeCoverCrop(1920, 1080, 360, 225), { sx: 96, sy: 0, sw: 1728, sh: 1080 })

  // 2. Dynamic panels & body viewport variables
  const body = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  const root = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  const composer = makeFakeElement({ left: 320, top: 650, width: 640, height: 130 })
  const sessionPanel = makeFakeElement({ left: 980, top: 70, width: 280, height: 420 })
  const rightTools = makeFakeElement({ left: 1120, top: 8, width: 140, height: 40 })
  const winListeners = []
  const rafCalls = []
  const qsaCalls = []
  const doc = {
    body,
    querySelector: () => null,
    querySelectorAll: sel => {
      qsaCalls.push(sel)
      const parts = String(sel).split(',').map(s => s.trim())
      const out = []
      if (parts.includes('[data-composer-seat] [data-composer-card]')) out.push(composer)
      if (parts.includes('aside[data-session-panel]')) out.push(sessionPanel)
      if (parts.includes('.kode-pg-tools')) out.push(rightTools)
      return out
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener: (type, fn) => winListeners.push(type),
    removeEventListener: () => {},
    requestAnimationFrame: fn => { rafCalls.push(fn); return rafCalls.length },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  }
  root.ownerDocument = doc

  const ctrl = helper.createController({ root, doc, win, urlApi, createCanvas })
  ctrl.installObservers(() => null)
  assert.ok(!winListeners.includes('scroll'), 'never registers a scroll event listener')
  assert.equal(rafCalls.length, 0, 'installObservers runs zero rAF polling loops')

  // First capture
  const p1 = ctrl.captureFromSource({ videoWidth: 1280, videoHeight: 720 }, { posterUrl: '/bg-a.jpg' })
  assert.equal(pendingBlobs.length, 1)
  pendingBlobs.shift()()
  const r1 = await p1
  assert.equal(r1.ok, true)
  assert.equal(ctrl.getObjectUrl(), 'blob:kode-glass-1')
  assert.equal(body._attrs.get('data-kode-scene-glass'), 'snapshot')
  assert.equal(body._styles.get('--kode-glass-blurred-poster'), 'url("blob:kode-glass-1")')
  assert.equal(body._styles.get('--kode-gp-vw'), '1280px')
  assert.equal(body._styles.get('--kode-gp-vh'), '800px')
  assert.ok(observedFilters.includes('blur(10px) saturate(115%)'), `canvas filter uses Option B blur(10px) saturate(115%) (got ${JSON.stringify(observedFilters)})`)
  assert.equal(body._styles.get('--kode-glass-boost-left'), '0', 'publishes --kode-glass-boost-left on body')
  assert.equal(body._styles.get('--kode-glass-boost-top'), '0', 'publishes --kode-glass-boost-top on body')
  assert.equal(body._styles.get('--kode-glass-boost-bottom'), '0', 'publishes --kode-glass-boost-bottom on body')
  assert.equal(body._styles.get('--kode-glass-boost-card'), '0', 'publishes --kode-glass-boost-card on body')
  // Scheme 2: BOTH fixed chrome (composer & topbar right tools) AND reading overlays (session panel) sync local --kode-gp-x/y
  assert.equal(composer._styles.get('--kode-gp-x'), '-320px')
  assert.equal(composer._styles.get('--kode-gp-y'), '-650px')
  assert.equal(rightTools._styles.get('--kode-gp-x'), '-1120px')
  assert.equal(rightTools._styles.get('--kode-gp-y'), '-8px')
  assert.equal(sessionPanel._styles.get('--kode-gp-x'), '-980px')
  assert.equal(sessionPanel._styles.get('--kode-gp-y'), '-70px')
  // extractSceneImageUrl extracts clean URL from static wallpaper CSS var
  const staticSceneNode = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  staticSceneNode.style.setProperty('--kode-scene-image', 'url("https://example.test/wall-static.webp")')
  assert.equal(helper.extractSceneImageUrl(staticSceneNode, win), 'https://example.test/wall-static.webp')

  // Second capture supersedes first -> revokes blob 1!
  // Also start a 3rd capture while 2nd is in-flight -> stale 2nd blob must be revoked immediately on arrival!
  const p2 = ctrl.captureFromSource({ videoWidth: 1280, videoHeight: 720 })
  const blob2 = pendingBlobs.shift()
  const p3 = ctrl.captureFromSource({ videoWidth: 1280, videoHeight: 720 })
  const blob3 = pendingBlobs.shift()
  blob3()
  const r3 = await p3
  assert.equal(r3.ok, true)
  assert.equal(ctrl.getObjectUrl(), 'blob:kode-glass-2')
  assert.ok(revokedUrls.includes('blob:kode-glass-1'), 'replacing snapshot revokes previous ObjectURL')

  // Now stale p2 resolves late -> its newly minted ObjectURL must be revoked immediately!
  blob2()
  const r2 = await p2
  assert.equal(r2.ok, false)
  assert.equal(r2.reason, 'stale')
  assert.ok(revokedUrls.includes('blob:kode-glass-3'), 'stale async toBlob result immediately revokes its ObjectURL')
  assert.equal(ctrl.getObjectUrl(), 'blob:kode-glass-2')

  // 3. No ctx.filter fallback (2-step downscale smooth blur)
  supportFilter = false
  const p4 = ctrl.captureFromSource({ naturalWidth: 1280, naturalHeight: 720 })
  pendingBlobs.shift()()
  const r4 = await p4
  assert.equal(r4.ok, true, 'succeeds via 2-step downscale blur when ctx.filter is unavailable')
  assert.ok(revokedUrls.includes('blob:kode-glass-2'), 'revokes prior ObjectURL after 2-step capture')

  // 4. CORS tainted canvas throws SecurityError -> clean fallback mode, revokes active ObjectURL, no throw
  throwTainted = true
  const rTainted = await ctrl.captureFromSource({ naturalWidth: 1280, naturalHeight: 720 }, { posterUrl: 'https://cdn.example/wall.jpg' })
  assert.equal(rTainted.ok, false)
  assert.equal(rTainted.tainted, true)
  assert.equal(ctrl.getMode(), 'fallback')
  assert.equal(ctrl.getObjectUrl(), null)
  assert.equal(body._attrs.get('data-kode-scene-glass'), 'fallback')
  assert.equal(body._styles.get('--kode-glass-blurred-poster'), undefined)
  assert.equal(body._styles.get('--kode-glass-boost-left'), undefined, 'fallback mode removes --kode-glass-boost-left')
  assert.equal(body._styles.get('--kode-glass-boost-card'), undefined, 'fallback mode removes --kode-glass-boost-card')
  assert.ok(revokedUrls.includes('blob:kode-glass-4'), 'tainted fallback revokes prior ObjectURL')

  // 5. Dispose revokes any active snapshot and cleans body tokens
  throwTainted = false
  const p5 = ctrl.captureFromSource({ videoWidth: 1280, videoHeight: 720 })
  pendingBlobs.shift()()
  await p5
  assert.equal(ctrl.getObjectUrl(), 'blob:kode-glass-5')

  // 5b. capture({ video, posterUrl }) falls back to posterUrl when video capture fails (e.g. tainted video frame)
  let posterImgInst = null
  class FakePosterImage {
    constructor() { posterImgInst = this }
    set src(val) { this._src = val }
  }
  let failVideoOnce = true
  const videoFallbackCanvas = (w, h) => ({
    width: w,
    height: h,
    getContext: () => ({
      filter: 'none',
      drawImage: src => {
        if (failVideoOnce && src && src.videoWidth) {
          failVideoOnce = false
          const err = new Error('video frame unreadable')
          err.name = 'SecurityError'
          throw err
        }
      },
    }),
    toBlob: cb => cb({ size: 512 }),
  })
  const fallbackHelper = createGlassBackdrop({ URL: urlApi, createCanvas: videoFallbackCanvas, Image: FakePosterImage })
  const fbCtrl = fallbackHelper.createController({ root, doc, win, urlApi, createCanvas: videoFallbackCanvas, ImageCtor: FakePosterImage })
  const fbPromise = fbCtrl.capture({ video: { readyState: 2, videoWidth: 1280, videoHeight: 720 }, posterUrl: '/poster.jpg' })
  await Promise.resolve()
  await Promise.resolve()
  assert.ok(posterImgInst, 'falls back to loading posterUrl when video capture fails')
  posterImgInst.naturalWidth = 1280
  posterImgInst.naturalHeight = 720
  posterImgInst.onload()
  const fbRes = await fbPromise
  assert.equal(fbRes.ok, true, 'poster fallback recovers snapshot mode instead of staying in fallback')
  assert.equal(fbCtrl.getMode(), 'snapshot')
  fbCtrl.dispose()

  ctrl.dispose()
  assert.ok(revokedUrls.includes('blob:kode-glass-5'), 'dispose revokes active ObjectURL')
  assert.equal(body._attrs.get('data-kode-scene-glass'), undefined)
  assert.equal(body._styles.get('--kode-glass-blurred-poster'), undefined)
  assert.equal(body._styles.get('--kode-glass-boost-left'), undefined, 'dispose removes --kode-glass-boost-* properties')
  assert.equal(body._styles.get('--kode-gp-vw'), undefined)

  // Verify session-appearance.js wires glassBackdrop without any rAF video capture loop
  assert.match(sessionAppearanceSource, /glassBackdrop\.createController/, 'session-appearance creates glassBackdrop controller')
  assert.match(sessionAppearanceSource, /stage === 'loadeddata' && glassControllerRef\.current/, 'captures once on video loadeddata')
  assert.doesNotMatch(sessionAppearanceSource, /requestAnimationFrame\s*\([^)]*capture/, 'never captures video in a rAF loop')
})

test('glass-backdrop: static-image wallpaper watcher generates unified blur(10px) saturate(115%) poster without data-kode-scene-motion and yields to explicit motion controllers', async () => {
  const revoked = []
  let urlSeq = 0
  const urlApi = {
    createObjectURL: () => `blob:static-poster-${++urlSeq}`,
    revokeObjectURL: u => revoked.push(u),
  }
  const observedFilters = []
  const createCanvas = (w, h) => ({
    width: w,
    height: h,
    getContext: () => {
      let curFilter = 'none'
      const ctx = {
        imageSmoothingEnabled: true,
        imageSmoothingQuality: 'high',
        drawImage: () => observedFilters.push(curFilter),
      }
      Object.defineProperty(ctx, 'filter', {
        get() { return curFilter },
        set(v) { curFilter = v },
        enumerable: true,
        configurable: true,
      })
      return ctx
    },
    toBlob: cb => cb({ size: 512 }),
  })

  class FakeImage {
    set src(v) {
      this._src = v
      this.naturalWidth = 1280
      this.naturalHeight = 720
      queueMicrotask(() => { if (this.onload) this.onload() })
    }
    get src() { return this._src }
  }

  const body = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  const staticRoot = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  staticRoot.setAttribute('data-conversation-content', '')
  staticRoot.setAttribute('data-kode-scene', '')
  staticRoot.style.setProperty('--kode-scene-image', 'url("https://example.test/static-wall.jpg")')
  const sidebar = makeFakeElement({ left: 8, top: 8, width: 236, height: 784 })
  const sessionPanel = makeFakeElement({ left: 960, top: 66, width: 300, height: 420 })

  let isStaticActive = true
  const doc = {
    body,
    querySelector: () => null,
    querySelectorAll: sel => {
      const s = String(sel)
      if (isStaticActive && s.includes('data-kode-scene') && s.includes(':not([data-kode-scene-motion])')) {
        return [staticRoot]
      }
      const parts = s.split(',').map(p => p.trim())
      const out = []
      if (parts.some(p => p.includes('_sidebarCol'))) out.push(sidebar)
      if (parts.includes('aside[data-session-panel]')) out.push(sessionPanel)
      return out
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    Image: FakeImage,
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: cb => { cb(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  }
  staticRoot.ownerDocument = doc

  const helper = createGlassBackdrop({ document: doc, window: win, URL: urlApi, createCanvas })
  const watcher = helper.installStaticSceneWatcher({ doc, win })
  await new Promise(r => setTimeout(r, 20))

  assert.equal(body._attrs.get('data-kode-scene-glass'), 'snapshot', 'static wallpaper activates snapshot mode without data-kode-scene-motion')
  assert.equal(body._styles.get('--kode-glass-blurred-poster'), 'url("blob:static-poster-1")', 'static wallpaper populates --kode-glass-blurred-poster')
  assert.ok(observedFilters.includes('blur(10px) saturate(115%)'), 'static wallpaper poster uses blur(10px) saturate(115%)')
  assert.equal(sidebar._styles.get('--kode-gp-x'), '-8px')
  assert.equal(sidebar._styles.get('--kode-gp-y'), '-8px')
  assert.equal(sessionPanel._styles.get('--kode-gp-x'), '-960px')
  assert.equal(sessionPanel._styles.get('--kode-gp-y'), '-66px')

  // Switching to explicit motion controller causes static watcher to yield & revoke static blob
  const motionCtrl = helper.createController({ root: staticRoot, doc, win, urlApi, createCanvas })
  assert.ok(revoked.includes('blob:static-poster-1'), 'static watcher yields and revokes blob when explicit controller mounts')

  // Disposing motion controller lets static watcher resume cleanly
  motionCtrl.dispose()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(body._attrs.get('data-kode-scene-glass'), 'snapshot', 'static watcher resumes after explicit motion controller disposes')
  assert.equal(body._styles.get('--kode-glass-blurred-poster'), 'url("blob:static-poster-2")')

  // Clearing static scene removes snapshot attributes and revokes blob
  isStaticActive = false
  watcher.refresh()
  assert.equal(body._attrs.has('data-kode-scene-glass'), false)
  assert.ok(revoked.includes('blob:static-poster-2'))
  watcher.dispose()
})

test('glass-backdrop P2-1 & P3-1: findStaticSceneRoot skips hidden zero-size root for visible root, and Plan B topbar / import dialog never receive --kode-gp-x/y', async () => {
  const loadedUrls = []
  let urlSeq = 0
  const urlApi = {
    createObjectURL: () => `blob:p2p3-${++urlSeq}`,
    revokeObjectURL: () => {},
  }
  const createCanvas = (w, h) => ({
    width: w,
    height: h,
    getContext: () => ({ filter: 'none', imageSmoothingEnabled: true, drawImage: () => {} }),
    toBlob: cb => cb({ size: 256 }),
  })
  class FakeImage {
    set src(v) {
      this._src = v
      loadedUrls.push(v)
      this.naturalWidth = 1280
      this.naturalHeight = 720
      queueMicrotask(() => { if (this.onload) this.onload() })
    }
    get src() { return this._src }
  }

  const body = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  const hiddenZeroRoot = makeFakeElement({ left: 0, top: 0, width: 0, height: 0 })
  hiddenZeroRoot.setAttribute('data-conversation-content', '')
  hiddenZeroRoot.setAttribute('data-kode-scene', '')
  hiddenZeroRoot.style.setProperty('--kode-scene-image', 'url("https://example.test/hidden-zero.jpg")')

  const visibleRoot = makeFakeElement({ left: 0, top: 0, width: 1280, height: 800 })
  visibleRoot.setAttribute('data-conversation-content', '')
  visibleRoot.setAttribute('data-kode-scene', '')
  visibleRoot.style.setProperty('--kode-scene-image', 'url("https://example.test/visible-scene.jpg")')

  // Plan B topbar inside .kode-bot-settings[data-partner-workbench="b"] and .kode-import-dialog MUST NEVER be written with --kode-gp-x/y
  const planBTopbar = makeFakeElement({ left: 260, top: 48, width: 900, height: 64 })
  planBTopbar.closest = sel => (String(sel).includes('.kode-bot-settings') ? {} : null)
  const importDialog = makeFakeElement({ left: 320, top: 120, width: 640, height: 480 })
  importDialog.closest = sel => (String(sel).includes('.kode-import-dialog') ? {} : null)
  const trackedPanel = makeFakeElement({ left: 960, top: 66, width: 300, height: 420 })
  trackedPanel.closest = () => null

  let sceneNodes = [hiddenZeroRoot, visibleRoot]
  const doc = {
    body,
    querySelector: () => null,
    querySelectorAll: sel => {
      const s = String(sel)
      if (s.includes('data-kode-scene') && s.includes(':not([data-kode-scene-motion])')) return sceneNodes
      return [planBTopbar, importDialog, trackedPanel]
    },
  }
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    Image: FakeImage,
    addEventListener: () => {},
    removeEventListener: () => {},
    requestAnimationFrame: cb => { cb(); return 1 },
    cancelAnimationFrame: () => {},
    setTimeout,
    clearTimeout,
  }
  hiddenZeroRoot.ownerDocument = doc
  visibleRoot.ownerDocument = doc

  const helper = createGlassBackdrop({ document: doc, window: win, URL: urlApi, createCanvas })
  assert.ok(
    helper.DYNAMIC_PANEL_SELECTORS.includes('.kode-bot-settings-topbar:where(:not(.kode-bot-settings *))'),
    'P3-1: DYNAMIC_PANEL_SELECTORS scopes .kode-bot-settings-topbar outside .kode-bot-settings',
  )
  assert.ok(
    helper.DYNAMIC_PANEL_SELECTORS.includes('[role="dialog"][class$="_dialog"]:not(.kode-import-dialog)'),
    'P3-1: DYNAMIC_PANEL_SELECTORS excludes .kode-import-dialog',
  )

  const watcher = helper.installStaticSceneWatcher({ doc, win })
  await new Promise(r => setTimeout(r, 20))

  // P2-1: skipped hidden zero-size root and captured visible root!
  assert.deepEqual(loadedUrls, ['https://example.test/visible-scene.jpg'], 'P2-1: skips hidden zero-size scene root and selects subsequent visible scene root')
  assert.equal(body._attrs.get('data-kode-scene-glass'), 'snapshot')

  // P3-1: Plan B topbar & import dialog never receive --kode-gp-x / --kode-gp-y, while normal tracked panels do!
  assert.equal(planBTopbar._styles.get('--kode-gp-x'), undefined, 'P3-1: Plan B .kode-bot-settings-topbar must never get --kode-gp-x')
  assert.equal(planBTopbar._styles.get('--kode-gp-y'), undefined, 'P3-1: Plan B .kode-bot-settings-topbar must never get --kode-gp-y')
  assert.equal(importDialog._styles.get('--kode-gp-x'), undefined, 'P3-1: .kode-import-dialog must never get --kode-gp-x')
  assert.equal(importDialog._styles.get('--kode-gp-y'), undefined, 'P3-1: .kode-import-dialog must never get --kode-gp-y')
  assert.equal(trackedPanel._styles.get('--kode-gp-x'), '-960px', 'non-excluded overlay still syncs --kode-gp-x')
  assert.equal(trackedPanel._styles.get('--kode-gp-y'), '-66px', 'non-excluded overlay still syncs --kode-gp-y')

  // P2-1 fallback: when ALL candidates are zero-size, still cleanly falls back to first candidate
  sceneNodes = [hiddenZeroRoot]
  watcher.refresh()
  await new Promise(r => setTimeout(r, 20))
  assert.equal(loadedUrls.at(-1), 'https://example.test/hidden-zero.jpg', 'P2-1: falls back to first candidate when all scene roots are zero-size')
  watcher.dispose()
})

const skipChrome = process.env.KODE_SKIP_CHROME_TESTS === '1'

test('Headless Chrome: A+B pre-blurred snapshot stationary sidebar drag, 0-ghosting color continuity, inline/subagents glass contrast & a11y', { skip: skipChrome, timeout: 60000 }, async () => {
  const fullCss = extractFullStylesCss()
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-glass-ab-inline-' })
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
    const ev = expression => cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }).then(res => {
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || 'evaluate error')
      return res.result?.value
    })
    const shotBuf = async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html data-kode-platform="macos" data-kode-embed=""><head><meta charset="utf-8"><style>
      :root {
        --dsw-alias-bg-base: #f5f7fb; --dsw-alias-bg-layer-1: #ffffff; --dsw-alias-bg-layer-2: #f8fafc;
        --dsw-alias-bg-module-platform: #edf0f7; --dsw-specific-input-major: #ffffff;
        --dsw-alias-border-l1: rgba(15,23,42,.14); --dsw-alias-border-l2: rgba(15,23,42,.12); --dsw-alias-border-l3: rgba(15,23,42,.08);
        --dsw-alias-label-primary: #141926; --dsw-alias-label-secondary: #4a556c; --dsw-alias-label-tertiary: #64748b;
        --dsw-alias-state-business-primary: #2563eb; --dsw-radius-lg: 12px; --dsw-radius-xl: 14px;
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: #111520; --dsw-alias-bg-layer-1: #1a2030; --dsw-alias-bg-layer-2: #22293b;
        --dsw-alias-bg-module-platform: #22293b; --dsw-specific-input-major: #1b2131;
        --dsw-alias-border-l1: rgba(255,255,255,.18); --dsw-alias-border-l2: rgba(255,255,255,.14); --dsw-alias-border-l3: rgba(255,255,255,.08);
        --dsw-alias-label-primary: #eef2fa; --dsw-alias-label-secondary: #c0cae0; --dsw-alias-label-tertiary: #8d99b5;
      }
      * { box-sizing: border-box; }
      html, body, #root, [data-slot="root"] { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font-family: -apple-system, sans-serif; }
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 236px minmax(0,1fr); grid-template-rows: minmax(0,1fr); width: 100%; height: 100%; }
      .AppFrame_centerCol { position: relative; min-width: 0; min-height: 0; height: 100%; overflow: hidden; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; }
      [data-conversation-content] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      .kode-scene-video { position: absolute; inset: 0; z-index: 0; }
      [data-conversation-scroll] { position: relative; z-index: 1; display: flex; flex: 1; flex-direction: column; min-height: 0; overflow-y: auto; --dsh-conversation-viewport-height: 800px; --dsh-composer-height: 156px; }
      .wSkVaW_viewArea { flex: 1 0 auto; min-height: auto; padding: 12px 48px 18px; }
      .chat-col { max-width: 660px; margin: 0 auto; display: flex; flex-direction: column; gap: 10px; }
      .ghost-probe { position: absolute; top: 88px; right: 28px; width: 260px; height: 220px; background: repeating-linear-gradient(0deg, #ff0000 0px, #ff0000 4px, #ffffff 4px, #ffffff 8px); z-index: 1; }
      [data-chat-aside] { position: sticky; top: 0; height: 0; z-index: 9; }
      aside[data-session-panel] { position: absolute; top: 12px; right: 16px; width: 280px; height: 260px; padding: 14px; }
      [data-composer-seat] { position: sticky; bottom: 0; margin-top: auto; z-index: 9; flex: none; padding: 0 48px 14px; display: flex; flex-direction: column; gap: 6px; }
      [data-composer-card] { width: 100%; max-width: 680px; height: 108px; margin: 0 auto; border-radius: 22px; padding: 14px 16px; }
      .perm-btn { padding: 5px 12px; border-radius: 7px; border: 0; background: #2563eb; color: #fff; font-weight: 600; }
      ${fullCss}
    </style></head><body data-ds-dark-theme="" data-kode-scene-motion="">
      <div id="root"><div data-slot="root">
        <div class="AppFrame_frame" id="frame">
          <div class="AppFrame_sidebarCol" id="sb-col"></div>
          <div class="AppFrame_centerCol">
            <div data-phase="active">
              <header data-window-drag>
                <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
                  <div class="kode-pg-island kode-pg-left" id="pg-left"><span class="kode-pg-name">绫波丽 · PA</span></div>
                  <div class="kode-pg-drag-spacer"></div>
                  <div class="kode-pg-right-wrap"><div class="kode-pg-island kode-pg-tools" id="pg-tools"><button type="button" class="kode-pg-glass-btn">⋯</button></div></div>
                </div>
              </header>
              <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="" data-kode-scene-motion="">
                <div class="kode-scene-video" data-scene-mode="motion"><canvas id="wall-src" width="1280" height="800" style="width:100%;height:100%;display:block"></canvas></div>
                <div data-conversation-scroll="">
                  <div class="wSkVaW_viewArea">
                    <div class="ghost-probe"></div>
                    <div data-chat-aside=""><aside id="sp" data-session-panel="overlay"><div>资料卡零重影</div></aside></div>
                    <div class="chat-col">
                      <details class="kode-internal-message" id="inline-msg"><summary><span class="kode-internal-title">会话通信卡</span></summary></details>
                      <div class="kode-relay" id="inline-relay">请教：评审分工</div>
                      <div class="kode-dispatch-receipt" id="inline-receipt">✓ 已派发至 薇尔莉特</div>
                      <span class="kode-attachment-chip" id="inline-chip">📎 spec.html</span>
                      <section class="kode-permission-card" id="inline-perm"><strong>命令审批</strong><pre id="inline-perm-pre">git status -sb</pre><div class="kode-permission-actions"><button type="button" class="perm-btn" id="inline-perm-btn">允许</button></div></section>
                    </div>
                  </div>
                  <div data-composer-seat="">
                    <div class="kode-subagents-dock" data-open="true">
                      <div class="kode-subagents-panel" id="sa-panel" data-agg="running" style="position:relative;left:auto;transform:none;bottom:auto;width:460px;">
                        <div class="kode-subagents-panel-head"><span class="kode-subagents-panel-title">子会话（4）</span></div>
                        <div class="kode-subagents-panel-body"><div class="kode-subagents-row"><span class="kode-subagents-title">小奏-Kode</span></div></div>
                      </div>
                      <button type="button" class="kode-subagents-pill" id="sa-pill" data-pill-state="running">
                        <span class="kode-subagents-aura-rim" id="sa-aura"></span>
                        <span class="kode-subagents-pill-content" id="sa-pill-content"><span class="kode-subagents-pill-label">4 子会话</span></span>
                      </button>
                    </div>
                    <div class="kode-goal-bar" data-goal-status="active"><div class="kode-goal-panel" id="goal-panel">目标：统一毛玻璃验收</div></div>
                    <div data-composer-card="" id="composer-card">输入消息…</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <script>
        const createGlassBackdrop = ${createGlassBackdrop.toString()};
        const wall = document.getElementById('wall-src');
        const wctx = wall.getContext('2d');
        // Left zone vivid magenta, right zone vivid cyan, bottom center vivid amber
        wctx.fillStyle = '#e11d88'; wctx.fillRect(0, 0, 420, 800);
        wctx.fillStyle = '#06b6d4'; wctx.fillRect(860, 0, 420, 800);
        wctx.fillStyle = '#f59e0b'; wctx.fillRect(420, 520, 440, 280);
        wctx.fillStyle = '#1d4ed8'; wctx.fillRect(420, 0, 440, 520);
        const gb = createGlassBackdrop();
        window.__ctrl = gb.createController({ root: document.getElementById('conv') });
        window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
        window.__capture = () => window.__ctrl.captureFromSource(wall);
      </script>
    </body></html>`

    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))
    const capRes = await ev('window.__capture()')
    assert.equal(capRes.ok, true, 'snapshot capture succeeds in real Headless Chrome')
    await new Promise(r => setTimeout(r, 80))

    // 1. Fixed Chrome (sidebar, topbar islands, composer) stays pure transparent zero-blur tint with zero blurred-poster slices;
    //    overlapping session panel keeps pre-blurred blob snapshot synced via --kode-gp-x / --kode-gp-y.
    const dragCheck = await ev(`(() => {
      const frame = document.getElementById('frame');
      const sb = document.getElementById('sb-col');
      const left = document.getElementById('pg-left');
      const read = () => ({
        sbBg: getComputedStyle(sb, '::before').backgroundColor,
        sbImg: getComputedStyle(sb, '::before').backgroundImage,
        sbBlur: getComputedStyle(sb, '::before').backdropFilter,
        leftBg: getComputedStyle(left).backgroundColor,
        leftImg: getComputedStyle(left).backgroundImage,
        leftBlur: getComputedStyle(left).backdropFilter,
        toolsBg: getComputedStyle(document.getElementById('pg-tools'), '::before').backgroundColor,
        toolsImg: getComputedStyle(document.getElementById('pg-tools'), '::before').backgroundImage,
        toolsBlur: getComputedStyle(document.getElementById('pg-tools'), '::before').backdropFilter,
        spBg: getComputedStyle(document.getElementById('sp')).backgroundColor,
        spImg: getComputedStyle(document.getElementById('sp')).backgroundImage,
        spBlur: getComputedStyle(document.getElementById('sp')).backdropFilter,
        goalImg: getComputedStyle(document.getElementById('goal-panel')).backgroundImage,
        goalBlur: getComputedStyle(document.getElementById('goal-panel')).backdropFilter,
        goalPos: getComputedStyle(document.getElementById('goal-panel')).backgroundPosition,
        cardBg: getComputedStyle(document.getElementById('composer-card'), '::before').backgroundColor,
        cardImg: getComputedStyle(document.getElementById('composer-card'), '::before').backgroundImage,
        cardBlur: getComputedStyle(document.getElementById('composer-card'), '::before').backdropFilter,
        cardHostBlur: getComputedStyle(document.getElementById('composer-card')).backdropFilter,
      });
      const at236 = read();
      frame.style.setProperty('--kode-float-sidebar-expanded-width', '340px');
      const at340 = read();
      frame.setAttribute('data-sidebar-collapsed', '');
      const collapsed = read();
      frame.removeAttribute('data-sidebar-collapsed');
      frame.style.removeProperty('--kode-float-sidebar-expanded-width');
      return { at236, at340, collapsed };
    })()`)
    assert.match(dragCheck.at236.sbImg, /blob:/, 'Option B: sidebar uses pre-blurred stationary poster slice')
    assert.match(dragCheck.at236.sbImg, /data:image\/svg\+xml/, 'Option B: large sidebar retains .018 soft-light SVG noise')
    assert.ok(dragCheck.at236.sbImg.includes('rgba(12, 16, 26, 0.48)'), `Option B: dark sidebar tint=0.48 over normal dusk/vivid backdrop (got ${dragCheck.at236.sbImg})`)
    assert.equal(dragCheck.at236.sbBlur, 'none', 'sidebar uses 0% GPU backdrop-filter')
    assert.match(dragCheck.at340.sbImg, /blob:/, 'dragging sidebar to 340px keeps stationary pre-blurred poster slice')
    assert.match(dragCheck.collapsed.sbImg, /blob:/, 'collapsing sidebar keeps stationary pre-blurred poster slice')
    assert.match(dragCheck.at236.leftImg, /blob:/, 'Option B: topbar left island uses pre-blurred stationary poster slice')
    assert.doesNotMatch(dragCheck.at236.leftImg, /data:image\/svg\+xml/, 'Option B: small topbar capsule disables SVG noise')
    assert.match(dragCheck.at236.leftImg, /rgba\(12, 16, 26, 0\.5\d*\)/, `Option B: dark topbar left island uses 0.52 + adaptive top boost (got ${dragCheck.at236.leftImg})`)
    assert.equal(dragCheck.at236.leftBlur, 'none', 'topbar left island uses 0% GPU backdrop-filter')
    assert.match(dragCheck.at236.toolsImg, /blob:/, 'Option B: topbar tools::before uses pre-blurred stationary poster slice')
    assert.doesNotMatch(dragCheck.at236.toolsImg, /data:image\/svg\+xml/, 'Option B: small tools capsule disables SVG noise')
    assert.match(dragCheck.at236.toolsImg, /rgba\(12, 16, 26, 0\.5\d*\)/, `Option B: dark topbar tools::before uses 0.52 + adaptive top boost (got ${dragCheck.at236.toolsImg})`)
    assert.equal(dragCheck.at236.toolsBlur, 'none', 'topbar tools::before uses 0% GPU backdrop-filter')
    assert.match(dragCheck.at236.spImg, /blob:/, 'Option B: session panel uses opaque pre-blurred stationary poster slice')
    assert.match(dragCheck.at236.spImg, /data:image\/svg\+xml/, 'Option B: session panel retains .018 SVG noise')
    assert.match(dragCheck.at236.spImg, /rgba\(14, 18, 30, 0\.[78]\d*\)/, `Option B: dark session panel uses 0.78 + adaptive card boost (got ${dragCheck.at236.spImg})`)
    assert.equal(dragCheck.at236.spBlur, 'none', 'session panel uses 0% GPU backdrop-filter in snapshot')
    assert.ok(Math.abs(parseCssColor(dragCheck.at236.spBg).a - 0.96) <= 0.02, `Option B: dark session panel safe base fallback=0.96 (got ${dragCheck.at236.spBg})`)
    assert.match(dragCheck.at236.goalImg, /blob:/, 'overlapping goal panel uses pre-blurred blob snapshot layer')
    assert.equal(dragCheck.at236.goalBlur, 'none', 'overlapping goal panel uses 0% GPU backdrop-filter in snapshot')
    assert.match(dragCheck.at236.goalPos, /-\d+(?:\.\d+)?px -\d+(?:\.\d+)?px/, 'goal panel syncs local --kode-gp-x / --kode-gp-y')
    assert.match(dragCheck.at236.cardImg, /blob:/, 'Option B: composer card ::before uses pre-blurred stationary poster slice')
    assert.doesNotMatch(dragCheck.at236.cardImg, /data:image\/svg\+xml/, 'Option B: typing composer card disables SVG noise')
    assert.ok(dragCheck.at236.cardImg.includes('rgba(12, 16, 26, 0.58)') || dragCheck.at236.cardImg.includes('rgba(12, 16, 26, 0.6'), `Option B: dark composer card ::before uses airy tint + optional amber bottom boost (got ${dragCheck.at236.cardImg})`)
    assert.equal(dragCheck.at236.cardBlur, 'none', 'composer card ::before uses 0% GPU backdrop-filter')
    assert.equal(dragCheck.at236.cardHostBlur, 'none', 'composer card host avoids Backdrop Root')

    // 2. Pixel check under dark & light snapshot: stationary poster carries wallpaper hue into sidebar (magenta) & session panel (cyan) with 0% underlying ghost-probe text bleed!
    for (const theme of ['dark', 'light']) {
      await ev(`document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})`)
      await new Promise(r => setTimeout(r, 60))
      const png = await shotBuf()
      const sbPx = decodePngPixel(png, 120, 400)
      const spCyanPx = decodePngPixel(png, 1080, 320)
      // Left sidebar over magenta (#e11d88) has R > G; right session panel over cyan (#06b6d4) has B > R
      assert.ok(sbPx.r > sbPx.g + 12, `${theme}: sidebar poster slice carries magenta wallpaper hue (${JSON.stringify(sbPx)})`)
      assert.ok(spCyanPx.b > spCyanPx.r + 3, `${theme}: session panel poster slice carries cyan wallpaper hue (${JSON.stringify(spCyanPx)})`)
    }

    // 2b. Scheme 2 missing-poster safe fallback guard: removing --kode-glass-blurred-poster NEVER falls back to transparent or .72/.78; every surface falls back to clean .92/.94/.96 high-opacity fill!
    for (const theme of ['dark', 'light']) {
      const missCheck = await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const prev = document.body.style.getPropertyValue('--kode-glass-blurred-poster');
        document.body.style.removeProperty('--kode-glass-blurred-poster');
        const sb = getComputedStyle(document.getElementById('sb-col'), '::before');
        const left = getComputedStyle(document.getElementById('pg-left'));
        const card = getComputedStyle(document.getElementById('composer-card'), '::before');
        const sp = getComputedStyle(document.getElementById('sp'));
        const saPanel = getComputedStyle(document.getElementById('sa-panel'));
        const saPill = getComputedStyle(document.getElementById('sa-pill'));
        const goal = getComputedStyle(document.getElementById('goal-panel'));
        const probeEl = document.createElement('div');
        probeEl.style.backgroundColor = 'var(--kode-glass-slice-tint)';
        document.body.appendChild(probeEl);
        const tint = getComputedStyle(probeEl).backgroundColor;
        probeEl.remove();
        const res = {
          tint,
          sbBg: sb.backgroundColor, sbImg: sb.backgroundImage,
          leftBg: left.backgroundColor, leftImg: left.backgroundImage,
          cardBg: card.backgroundColor, cardImg: card.backgroundImage,
          spBg: sp.backgroundColor, spImg: sp.backgroundImage,
          saBg: saPanel.backgroundColor, saImg: saPanel.backgroundImage,
          pillBg: saPill.backgroundColor, pillImg: saPill.backgroundImage,
          goalBg: goal.backgroundColor, goalImg: goal.backgroundImage,
        };
        if (prev) document.body.style.setProperty('--kode-glass-blurred-poster', prev);
        return res;
      })()`)
      assert.doesNotMatch(missCheck.goalImg, /blob:/, `${theme} poster-miss: goal panel drops blob URL`)
      assert.ok(missCheck.goalImg.includes('0.94'), `${theme} poster-miss: goal panel falls back to clean 0.94 popover fallback (got ${missCheck.goalImg})`)
      assert.ok(missCheck.sbImg.includes('0.92'), `${theme} poster-miss: sidebar falls back to clean 0.92 fallback (got ${missCheck.sbImg})`)
      assert.ok(missCheck.leftImg.includes('0.92'), `${theme} poster-miss: topbar island falls back to clean 0.92 fallback (got ${missCheck.leftImg})`)
      assert.ok(missCheck.cardImg.includes('0.94'), `${theme} poster-miss: composer falls back to clean 0.94 fallback (got ${missCheck.cardImg})`)
      assert.ok(Math.abs(parseCssColor(missCheck.spBg).a - 0.96) <= 0.02, `${theme} poster-miss: session panel base falls back to clean 0.96 (got ${missCheck.spBg})`)
      assert.ok(Math.abs(parseCssColor(missCheck.saBg).a - 0.96) <= 0.02, `${theme} poster-miss: subagents panel base falls back to clean 0.96 (got ${missCheck.saBg})`)
      assert.ok(Math.abs(parseCssColor(missCheck.pillBg).a - 0.96) <= 0.02, `${theme} poster-miss: subagents pill base falls back to clean 0.96 (got ${missCheck.pillBg})`)
      const tintParsed = parseCssColor(missCheck.tint)
      const expectedTint = theme === 'dark' ? 0.74 : 0.76
      assert.ok(tintParsed.a >= expectedTint - 0.02 && tintParsed.a <= Math.min(1, expectedTint + 0.29), `${theme}: --kode-glass-slice-tint uses Option B base ${expectedTint} + boost (got ${missCheck.tint})`)
      const fg = theme === 'dark' ? { r: 248, g: 250, b: 255, a: 1 } : { r: 15, g: 23, b: 42, a: 1 }
      const worstBack = theme === 'dark' ? { r: 255, g: 255, b: 255, a: 1 } : { r: 25, g: 30, b: 45, a: 1 }
      assert.ok(contrastRatio(fg, compositeOver(tintParsed, worstBack)) >= 4.5, `${theme}: slice tint maintains >= 4.5:1 contrast on extreme background`)
    }

    // 3. Inline cards & subagents Scheme 2 unified snapshot (identical across static & motion!) + aura-rim z-index + solid <pre> & contrast check
    for (const mode of ['motion', 'static']) {
      for (const theme of ['dark', 'light']) {
        await ev(`(() => {
          const isMotion = ${mode === 'motion'};
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
          document.body.toggleAttribute('data-kode-scene-motion', isMotion);
          document.getElementById('conv').toggleAttribute('data-kode-scene-motion', isMotion);
        })()`)
        await new Promise(r => setTimeout(r, 220))
        const st = await ev(`(() => {
          const g = id => { const cs = getComputedStyle(document.getElementById(id)); return { bg: cs.backgroundColor, bgImg: cs.backgroundImage, color: cs.color, blur: cs.backdropFilter, radius: cs.borderRadius, z: cs.zIndex }; };
          return {
            saPanel: g('sa-panel'), saPill: g('sa-pill'), saAura: g('sa-aura'), saContent: g('sa-pill-content'),
            msg: g('inline-msg'), relay: g('inline-relay'), receipt: g('inline-receipt'), chip: g('inline-chip'),
            perm: g('inline-perm'), permPre: g('inline-perm-pre'), permBtn: g('inline-perm-btn'), goal: g('goal-panel'),
          };
        })()`)
        assert.ok(Number(st.saAura.z) > Number(st.saContent.z), `${mode}/${theme}: .kode-subagents-aura-rim sits above pill content`)
        assert.equal(st.saPill.radius, '999px', `${mode}/${theme}: subagents pill is 999px capsule`)
        assert.equal(st.receipt.radius, '999px', `${mode}/${theme}: dispatch receipt is 999px capsule`)
        assert.equal(st.chip.radius, '999px', `${mode}/${theme}: attachment chip is 999px capsule`)
        assert.equal(parseCssColor(st.permPre.bg).a, 1, `${mode}/${theme}: permission <pre> stays 100% solid`)
        assert.equal(parseCssColor(st.permBtn.bg).a, 1, `${mode}/${theme}: permission CTA stays 100% solid`)
        assert.equal(st.saPanel.blur, 'none', `${mode}/${theme}: subagents panel uses Scheme 2 zero GPU backdrop-filter`)
        assert.equal(st.saPill.blur, 'none', `${mode}/${theme}: subagents pill uses Scheme 2 zero GPU backdrop-filter`)
        assert.match(st.saPanel.bgImg, /blob:/, `${mode}/${theme}: subagents panel receives unified blurred-poster slice in BOTH static & motion`)
        assert.match(st.saPill.bgImg, /blob:/, `${mode}/${theme}: subagents pill receives unified blurred-poster slice in BOTH static & motion`)
        assert.match(st.saPanel.bgImg, /data:image\/svg\+xml/, `${mode}/${theme}: subagents panel retains .018 SVG noise`)
        assert.doesNotMatch(st.saPill.bgImg, /data:image\/svg\+xml/, `${mode}/${theme}: subagents collapsed pill disables SVG noise`)
        assert.match(st.goal.bgImg, /blob:/, `${mode}/${theme}: goal panel uses unified pre-blurred snapshot slice in BOTH static & motion`)
        assert.equal(st.msg.blur, 'none', `${mode}/${theme}: internal message uses Option B zero-blur soft mist`)
        assert.equal(st.relay.blur, 'none', `${mode}/${theme}: relay card uses Option B zero-blur soft mist`)
        assert.equal(st.receipt.blur, 'none', `${mode}/${theme}: dispatch receipt uses Option B zero-blur soft mist`)
        assert.equal(st.chip.blur, 'none', `${mode}/${theme}: attachment chip uses Option B zero-blur soft mist`)
        assert.equal(st.perm.blur, 'none', `${mode}/${theme}: permission card uses Option B zero-blur soft mist`)
        assert.ok(Math.abs(parseCssColor(st.msg.bg).a - (theme === 'dark' ? 0.80 : 0.84)) <= 0.02, `${mode}/${theme}: internal message 80%/84%`)
        assert.ok(Math.abs(parseCssColor(st.receipt.bg).a - (theme === 'dark' ? 0.78 : 0.82)) <= 0.02, `${mode}/${theme}: micro receipt 78%/82%`)
        assert.ok(Math.abs(parseCssColor(st.perm.bg).a - (theme === 'dark' ? 0.84 : 0.88)) <= 0.02, `${mode}/${theme}: permission card 84%/88%`)
        // Contrast >= 4.5:1 over worst-case bright/dark wallpaper behind inline cards
        const worstBack = theme === 'dark' ? { r: 220, g: 220, b: 220, a: 1 } : { r: 25, g: 30, b: 45, a: 1 }
        const fg = parseCssColor(st.relay.color)
        const effBg = compositeOver(parseCssColor(st.relay.bg), worstBack)
        assert.ok(contrastRatio(fg, effBg) >= 4.5, `${mode}/${theme}: relay card contrast >= 4.5:1 (got ${contrastRatio(fg, effBg).toFixed(2)})`)
      }
    }

    // 4. A11y fallback: prefers-reduced-transparency & prefers-contrast: more hide snapshot layer and revert all cards to solid
    await ev(`(() => {
      document.body.setAttribute('data-ds-dark-theme', '');
      document.body.setAttribute('data-kode-scene-motion', '');
      document.getElementById('conv').setAttribute('data-kode-scene-motion', '');
    })()`)
    for (const feature of [{ name: 'prefers-reduced-transparency', value: 'reduce' }, { name: 'prefers-contrast', value: 'more' }]) {
      await cdp('Emulation.setEmulatedMedia', { features: [feature] })
      await new Promise(r => setTimeout(r, 50))
      const a11y = await ev(`(() => {
        const sb = getComputedStyle(document.getElementById('sb-col'), '::before');
        const sp = getComputedStyle(document.getElementById('sp'));
        const card = getComputedStyle(document.getElementById('composer-card'), '::before');
        const msg = getComputedStyle(document.getElementById('inline-msg'));
        const saPanel = getComputedStyle(document.getElementById('sa-panel'));
        return { sbImg: sb.backgroundImage, spImg: sp.backgroundImage, cardImg: card.backgroundImage, spA: sp.backgroundColor, msgA: msg.backgroundColor, saA: saPanel.backgroundColor, spBorderW: parseFloat(sp.borderTopWidth) };
      })()`)
      assert.equal(a11y.sbImg, 'none', `${feature.name}: hides sidebar pre-blurred snapshot layer`)
      assert.equal(a11y.spImg, 'none', `${feature.name}: hides session panel pre-blurred snapshot layer`)
      assert.equal(a11y.cardImg, 'none', `${feature.name}: hides composer pre-blurred snapshot layer`)
      assert.equal(parseCssColor(a11y.spA).a, 1, `${feature.name}: session panel falls back to solid`)
      assert.equal(parseCssColor(a11y.msgA).a, 1, `${feature.name}: inline message falls back to solid`)
      assert.equal(parseCssColor(a11y.saA).a, 1, `${feature.name}: subagents panel falls back to solid`)
      if (feature.name === 'prefers-contrast') {
        assert.ok(a11y.spBorderW >= 1, 'prefers-contrast:more enforces >= 1px solid border')
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('Perf behavioral guards: rAF sidebar sync batching, ResizeObserver tier-only setState, PanelAgentRow memo hits, and setBodySceneMotionActive abnormal unmount', async () => {
  const agentClientSrc = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
  const appearanceSrc = readFileSync(new URL('../src/agent-client/session-appearance.js', import.meta.url), 'utf8')
  const panelSrc = readFileSync(new URL('../src/agent-client/session-panel.js', import.meta.url), 'utf8')
  const topbarSrc = readFileSync(new URL('../src/agent-client/partner-topbar.js', import.meta.url), 'utf8')

  // 1. installFloatingSidebarWidthSync batches rapid MutationObserver bursts into a single rAF tick & cancels on cleanup
  const syncSlice = agentClientSrc.slice(
    agentClientSrc.indexOf('  function parseFloatingSidebarExpandedWidth('),
    agentClientSrc.indexOf("  return { inject: ['slots'"),
  )
  const rafQueue = new Map()
  let nextRafId = 1, rafCalls = 0, cancelCalls = 0, styleWrites = 0
  const frameStyle = {
    cssVars: new Map(),
    gridTemplateColumns: '304px 1fr',
    getPropertyValue(k) { return this.cssVars.get(k) ?? '' },
    setProperty(k, v) { this.cssVars.set(k, v); styleWrites++ },
  }
  const fakeFrame = {
    style: frameStyle,
    hasAttribute: () => false,
  }
  const observers = []
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb; observers.push(this) }
    observe() {}
    disconnect() { this.disconnected = true }
  }
  const fakeDoc = {
    documentElement: { hasAttribute: () => false },
    body: {},
    querySelector: sel => (sel === '[data-slot="root"]' ? { querySelector: () => fakeFrame } : (sel.includes('_frame') ? fakeFrame : null)),
  }
  let cleanupEffect = null
  const installFn = new Function(
    'document', 'MutationObserver', 'requestAnimationFrame', 'cancelAnimationFrame',
    `${syncSlice}\nreturn installFloatingSidebarWidthSync`,
  )(
    fakeDoc,
    FakeMutationObserver,
    cb => { rafCalls++; const id = nextRafId++; rafQueue.set(id, cb); return id },
    id => { if (rafQueue.delete(id)) cancelCalls++ },
  )
  installFn({ effect: fn => { cleanupEffect = fn() } })
  assert.equal(frameStyle.getPropertyValue('--kode-float-sidebar-expanded-width'), '260px')
  const frameObs = observers.at(-1)
  // 5 rapid drag mutations within one frame -> only 1 rAF scheduled, 1 style write when flushed
  styleWrites = 0
  for (const track of [314, 329, 344, 359, 376]) {
    frameStyle.gridTemplateColumns = `${track}px 1fr`
    frameObs.cb()
  }
  assert.equal(rafCalls, 1, '5 rapid mutations coalesce into a single rAF')
  assert.equal(styleWrites, 0, 'no synchronous style write before rAF fires')
  for (const cb of [...rafQueue.values()]) { rafQueue.clear(); cb() }
  assert.equal(styleWrites, 1, 'rAF flushes exactly 1 style write with final drag width')
  assert.equal(frameStyle.getPropertyValue('--kode-float-sidebar-expanded-width'), '332px')
  // Schedule another rAF and immediately tear down -> cancels pending rAF
  frameStyle.gridTemplateColumns = '394px 1fr'
  frameObs.cb()
  cleanupEffect()
  assert.equal(cancelCalls, 1, 'effect cleanup cancels pending rAF')

  // 2. partner-topbar ResizeObserver only calls setTier when crossing widthTier boundaries
  const { createPartnerTopbarLayout } = await import('../src/partner-topbar-layout.js')
  const layout = createPartnerTopbarLayout()
  const roMatch = topbarSrc.match(/const tierRef = useRef\('full'\)[\s\S]*?observer\.observe\(row, \{ box: 'border-box' \}\)\s*return \(\) => observer\.disconnect\(\)\s*\}, \[layout\]\)/)
  assert.ok(roMatch, 'partner-topbar ResizeObserver tierRef guard exists')
  let tierState = 'full', setTierCalls = 0, roCallback = null
  const tierRef = { current: 'full' }
  const runRoEffect = new Function(
    'rowRef', 'tierRef', 'layout', 'React', 'ResizeObserver', 'setTier',
    `const useEffect = fn => fn(); ${roMatch[0].replace("const tierRef = useRef('full')", '').replace("const [tier, setTier] = useState('full')", '').replace("const [moreOpen, setMoreOpen] = useState(false)", '').replace("const [overflowOpen, setOverflowOpen] = useState(false)", '')}`,
  )
  runRoEffect(
    { current: {} },
    tierRef,
    layout,
    { startTransition: fn => fn() },
    class { constructor(cb) { roCallback = cb } observe() {} disconnect() {} },
    updater => { setTierCalls++; tierState = typeof updater === 'function' ? updater(tierState) : updater },
  )
  for (const width of [960, 920, 880, 820]) roCallback([{ borderBoxSize: [{ inlineSize: width }] }])
  assert.equal(setTierCalls, 0, 'resizing within the same widthTier triggers 0 setTier calls')
  roCallback([{ borderBoxSize: [{ inlineSize: 640 }] }])
  assert.equal(setTierCalls, 1, 'crossing into compact tier triggers exactly 1 setTier call')
  assert.equal(tierState, 'compact')
  for (const width of [630, 610, 590]) roCallback([{ borderBoxSize: [{ inlineSize: width }] }])
  assert.equal(setTierCalls, 1, 'staying within compact tier triggers 0 additional setTier calls')
  roCallback([{ borderBoxSize: [{ inlineSize: 420 }] }])
  assert.equal(setTierCalls, 2, 'crossing into narrow tier triggers 1 setTier call')
  assert.equal(tierState, 'narrow')

  // 3. PanelAgentRow custom comparator hits memo on cloned rows + stable onOpenId, and invalidates on real changes
  const eqSlice = panelSrc.slice(
    panelSrc.indexOf('  function panelAgentRowPropsEqual('),
    panelSrc.indexOf('  const PanelAgentRowMemo ='),
  )
  const panelAgentRowPropsEqual = new Function(`${eqSlice}\nreturn panelAgentRowPropsEqual`)()
  const stableOpen = id => id
  const baseRow = { id: 'c1', child: 'c1', status: 'busy', intent: 'Audit', model: 'opus-4.6', agent: 'Codex', updated_at: 100, adopted: true, kind: 'subtask' }
  const prevProps = {
    row: { ...baseRow }, rowId: 'c1', title: 'Audit', kind: '子任务', onOpenId: stableOpen,
    remove: { label: '移出 Audit', hint: '移回原来的项目', busy: false, failed: false, locked: false, onRemove: () => {} },
  }
  const sameContentProps = {
    row: { ...baseRow }, rowId: 'c1', title: 'Audit', kind: '子任务', onOpenId: stableOpen,
    remove: { label: '移出 Audit', hint: '移回原来的项目', busy: false, failed: false, locked: false, onRemove: () => {} },
  }
  assert.equal(panelAgentRowPropsEqual(prevProps, sameContentProps), true, 'cloned row & remove objects with identical fields hit React.memo')
  assert.equal(panelAgentRowPropsEqual(prevProps, { ...sameContentProps, row: { ...baseRow, status: 'completed' } }), false, 'status change invalidates memo')
  assert.equal(panelAgentRowPropsEqual(prevProps, { ...sameContentProps, title: 'Renamed' }), false, 'title change invalidates memo')
  assert.equal(panelAgentRowPropsEqual(prevProps, { ...sameContentProps, remove: { ...sameContentProps.remove, busy: true } }), false, 'remove.busy change invalidates memo')
  assert.equal(panelAgentRowPropsEqual(prevProps, { ...sameContentProps, onOpenId: id => id }), false, 'changed callback reference invalidates memo')

  // 4. setBodySceneMotionActive handoff & abnormal unmount (even if doc.body is null during detach)
  const motionSlice = appearanceSrc.slice(
    appearanceSrc.indexOf('  const bodySceneMotionOwners ='),
    appearanceSrc.indexOf('  function ConversationBackground('),
  )
  const bodyAttrs = new Set()
  const motionRafs = new Map()
  let mRafSeq = 1
  const fakeWin = {
    requestAnimationFrame: cb => { const id = mRafSeq++; motionRafs.set(id, cb); return id },
    cancelAnimationFrame: id => { motionRafs.delete(id) },
  }
  const motionDoc = {
    defaultView: fakeWin,
    body: {
      hasAttribute: k => bodyAttrs.has(k),
      setAttribute: k => bodyAttrs.add(k),
      removeAttribute: k => bodyAttrs.delete(k),
    },
  }
  const { setBodySceneMotionActive } = new Function(
    'document', 'window',
    `${motionSlice}\nreturn { setBodySceneMotionActive }`,
  )(motionDoc, fakeWin)
  const ownerA = {}, ownerB = {}
  setBodySceneMotionActive(ownerA, true, motionDoc)
  assert.equal(bodyAttrs.has('data-kode-scene-motion'), true, 'ownerA activates body motion attribute')
  // Handoff A -> B: A unmounts, scheduled rAF is cancelled when B mounts on the same frame (zero 1-frame flicker)
  setBodySceneMotionActive(ownerA, false, motionDoc)
  assert.equal(bodyAttrs.has('data-kode-scene-motion'), true, 'deferred clear avoids 1-frame flicker on handoff')
  setBodySceneMotionActive(ownerB, true, motionDoc)
  for (const cb of [...motionRafs.values()]) { motionRafs.clear(); cb() }
  assert.equal(bodyAttrs.has('data-kode-scene-motion'), true, 'ownerB keeps body motion active across handoff')
  // Abnormal unmount: ownerB unmounts with detached doc ({ body: null }), then a fresh normal clear runs -> must NOT stay stuck!
  setBodySceneMotionActive(ownerB, false, { body: null })
  setBodySceneMotionActive(ownerA, false, motionDoc)
  for (const cb of [...motionRafs.values()]) { motionRafs.clear(); cb() }
  assert.equal(bodyAttrs.has('data-kode-scene-motion'), false, 'abnormal detach still removes ownerB so body attribute clears cleanly')

  // 5. glass-backdrop multi-controller body owner Set/Map & [data-chat-aside] switch disconnect
  const sharedBodyAttrs = new Map()
  const sharedBodyStyle = new Map()
  const sharedBody = {
    style: {
      setProperty: (k, v) => sharedBodyStyle.set(k, v),
      removeProperty: k => sharedBodyStyle.delete(k),
      getPropertyValue: k => sharedBodyStyle.get(k) ?? '',
    },
    setAttribute: (k, v) => sharedBodyAttrs.set(k, v),
    removeAttribute: k => sharedBodyAttrs.delete(k),
    getAttribute: k => sharedBodyAttrs.get(k) ?? null,
  }
  const asideObsLog = []
  class FakeMo {
    constructor(cb) { this.cb = cb; this.targets = []; this.disconnects = 0; asideObsLog.push(this) }
    observe(target) { this.targets.push(target) }
    disconnect() { this.disconnects++ }
  }
  let currentAside = { id: 'aside-1' }
  const makeFakeRoot = () => ({
    ownerDocument: { body: sharedBody, defaultView: { MutationObserver: FakeMo, addEventListener() {}, removeEventListener() {} }, querySelector: () => null, querySelectorAll: () => [] },
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    setAttribute() {},
    removeAttribute() {},
    querySelector: sel => (sel === '[data-chat-aside]' ? currentAside : null),
    closest: () => null,
  })
  let blobSeq = 0
  const gbMulti = createGlassBackdrop({
    URL: { createObjectURL: () => `blob:multi-${++blobSeq}`, revokeObjectURL() {} },
    createCanvas: (w, h) => ({
      width: w, height: h,
      getContext: () => ({ filter: 'none', drawImage() {} }),
      toBlob: cb => cb({ size: 16 }),
    }),
  })
  const ctrlA = gbMulti.createController({ root: makeFakeRoot() })
  const ctrlB = gbMulti.createController({ root: makeFakeRoot() })
  ctrlA.installObservers(() => null)
  assert.equal(asideObsLog.at(-1).targets.at(-1), currentAside, 'observes initial [data-chat-aside]')
  const aside1 = currentAside
  currentAside = { id: 'aside-2' }
  ctrlA.syncPanels()
  const asideMo = asideObsLog.find(o => o.targets.includes(aside1))
  assert.ok(asideMo.disconnects >= 1, 'switching [data-chat-aside] explicitly disconnects previous observer target')
  assert.equal(asideMo.targets.at(-1), currentAside, 'observes replacement [data-chat-aside]')
  await ctrlA.captureFromSource({ width: 800, height: 600 })
  await ctrlB.captureFromSource({ width: 800, height: 600 })
  assert.equal(sharedBodyAttrs.get('data-kode-scene-glass'), 'snapshot')
  assert.match(sharedBodyStyle.get('--kode-glass-blurred-poster'), /blob:multi-2/)
  // Disposing ctrlA while ctrlB is active must NOT clear body glass attributes
  ctrlA.dispose()
  assert.equal(sharedBodyAttrs.get('data-kode-scene-glass'), 'snapshot', 'disposing older controller keeps active newer controller body glass')
  assert.match(sharedBodyStyle.get('--kode-glass-blurred-poster'), /blob:multi-2/)
  // Disposing last active controller clears body glass attributes cleanly
  ctrlB.dispose()
  assert.equal(sharedBodyAttrs.has('data-kode-scene-glass'), false, 'disposing last active controller clears body glass attribute')
  assert.equal(sharedBodyStyle.has('--kode-glass-blurred-poster'), false)
})

test('Headless Chrome Option B: calibrated normal wallpaper (boost===0, airy alpha ceilings, natural 4-tier ink) + anti-polarity extreme frame (adaptive boost>0, >=4.5:1 primary/secondary) + 0 live GPU blur + theme toggle boost sync', { skip: skipChrome, timeout: 60000 }, async t => {
  const fullCss = extractFullStylesCss()
  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-glass-p1-contrast-' })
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
    const ev = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html data-kode-platform="macos"><head><meta charset="utf-8"><style>
      /* Real upstream DSW label tokens (uncalibrated base — Scheme 2 glass surfaces must lift them to >=4.5:1 on worst-case posters!) */
      :root, body {
        --dsw-alias-bg-base: rgb(255, 255, 255);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-layer-2: rgb(250, 252, 255);
        --dsw-alias-bg-module-platform: rgb(245, 246, 247);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(97, 102, 107);
        --dsw-alias-label-tertiary: rgb(129, 133, 140);
        --dsw-alias-label-caption: rgb(152, 162, 179);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-alias-border-l3: rgba(15, 23, 42, .08);
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(21, 21, 23);
        --dsw-alias-bg-layer-1: rgb(29, 30, 34);
        --dsw-alias-bg-layer-2: rgb(35, 36, 40);
        --dsw-alias-bg-module-platform: rgb(43, 44, 49);
        --dsw-alias-label-primary: rgb(248, 250, 255);
        --dsw-alias-label-secondary: rgb(207, 211, 214);
        --dsw-alias-label-tertiary: rgb(142, 147, 156);
        --dsw-alias-label-caption: rgb(125, 132, 144);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-alias-border-l3: rgba(255, 255, 255, .08);
      }
      * { box-sizing: border-box; }
      html, body, #root, [data-slot="root"] { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; font-family: -apple-system, sans-serif; }
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 240px minmax(0, 1fr); width: 100%; height: 100%; }
      .AppFrame_sidebarCol { padding: 48px 14px; display: flex; flex-direction: column; gap: 10px; }
      .AppFrame_centerCol { position: relative; min-width: 0; height: 100%; overflow: hidden; }
      [data-phase] { position: relative; display: flex; flex-direction: column; height: 100%; }
      [data-conversation-content] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      .kode-scene-video { position: absolute; inset: 0; z-index: 0; }
      [data-conversation-scroll] { position: relative; z-index: 1; display: flex; flex: 1; flex-direction: column; min-height: 0; overflow: hidden; }
      [data-composer-seat] { position: absolute; left: 280px; right: 40px; bottom: 24px; z-index: 9; }
      [data-composer-card] { width: 720px; min-height: 140px; border-radius: 22px; padding: 14px 18px; display: flex; flex-direction: column; gap: 8px; }
      /* Simulated upstream InputBar.module.css classes */
      .InputBar_primary { color: var(--dsw-alias-label-primary); }
      .InputBar_placeholder { color: var(--dsw-alias-label-caption); }
      .InputBar_select { color: var(--dsw-alias-label-secondary); }
      .InputBar_inputDisabled { color: var(--dsw-alias-label-tertiary); }
      #menu-pop { position: fixed; top: 130px; right: 40px; width: 280px; height: 210px; z-index: 40; padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      #menu-pop .material { position: absolute; inset: 0; z-index: -1; border-radius: inherit; }
      .sw { display: inline-block; width: 12px; height: 12px; background: currentColor; vertical-align: middle; margin-right: 4px; }
      .bg-probe { display: block; width: 48px; height: 22px; }
      ${fullCss}
    </style></head><body>
      <div id="root"><div data-slot="root">
        <div class="AppFrame_frame" id="frame">
          <div class="AppFrame_sidebarCol" id="sb-col">
            <div style="color:var(--dsw-alias-label-primary)"><span id="sw-sb-pri" class="sw"></span>Sidebar Pri</div>
            <div style="color:var(--dsw-alias-label-secondary)"><span id="sw-sb-sec" class="sw"></span>Sidebar Sec</div>
            <div style="color:var(--dsw-alias-label-tertiary)"><span id="sw-sb-tert" class="sw"></span>Sidebar Tert</div>
            <div style="color:var(--dsw-alias-label-caption)"><span id="sw-sb-cap" class="sw"></span>Sidebar Cap</div>
            <div id="bg-sb" class="bg-probe"></div>
          </div>
          <div class="AppFrame_centerCol">
            <div data-phase="active" data-kode-topbar="partner">
              <header data-window-drag>
                <div class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full">
                  <div class="kode-pg-island kode-pg-left" id="pg-left" style="padding-right:16px">
                    <span class="kode-pg-identity">
                      <button type="button" class="kode-pg-crumb"><span id="sw-tb-crumb" class="sw"></span>父</button>
                      <span class="kode-pg-crumb-sep"><span id="sw-tb-sep" class="sw"></span>/</span>
                      <span class="kode-pg-name"><span id="sw-tb-pri" class="sw"></span>小奏</span>
                    </span>
                    <span class="kode-pg-status" data-tone="running"><span id="sw-tb-run" class="sw"></span>运行</span>
                    <span class="kode-pg-status" data-tone="awaiting"><span id="sw-tb-await" class="sw"></span>待审</span>
                    <span class="kode-pg-status" data-tone="delegating"><span id="sw-tb-del" class="sw"></span>委派</span>
                    <div class="kode-pg-seg">
                      <button type="button" class="kode-pg-seg-btn is-active"><span id="sw-tb-seg-act" class="sw"></span>对话</button>
                      <button type="button" class="kode-pg-seg-btn"><span id="sw-tb-seg" class="sw"></span>设置</button>
                    </div>
                    <span id="bg-tb-left" style="display:inline-block;width:24px;height:20px;flex:none"></span>
                  </div>
                  <div class="kode-pg-drag-spacer"></div>
                  <div class="kode-pg-right-wrap">
                    <div class="kode-pg-island kode-pg-tools" id="pg-tools">
                      <button type="button" class="kode-pg-glass-btn"><span id="sw-tb-tool" class="sw"></span>工具</button>
                      <button type="button" class="kode-pg-glass-btn is-active"><span id="sw-tb-tool-act" class="sw"></span>活跃</button>
                      <span id="bg-tb-tools" style="display:inline-block;width:20px;height:20px;flex:none"></span>
                    </div>
                  </div>
                </div>
              </header>
              <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="worst">
                <div class="kode-scene-video" data-scene-mode="motion" style="display:none"><canvas id="wall-src" width="1280" height="800" style="width:100%;height:100%;display:block"></canvas></div>
                <div data-conversation-scroll="">
                  <div data-composer-seat="">
                    <div data-composer-card="" id="composer-card">
                      <div class="InputBar_primary"><span id="sw-comp-pri" class="sw"></span>Primary Input</div>
                      <div class="InputBar_placeholder"><span id="sw-comp-ph" class="sw"></span>Placeholder / Caption</div>
                      <div class="InputBar_select"><span id="sw-comp-sel" class="sw"></span>Model Select (Secondary)</div>
                      <div class="InputBar_inputDisabled"><span id="sw-comp-tert" class="sw"></span>Disabled / Tertiary</div>
                      <div id="bg-comp" class="bg-probe"></div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <div id="menu-pop" data-menu-material="translucent">
        <div class="material"></div>
        <div style="color:var(--dsw-alias-label-primary)"><span id="sw-pop-pri" class="sw"></span>Menu Pri</div>
        <div style="color:var(--dsw-alias-label-secondary)"><span id="sw-pop-sec" class="sw"></span>Menu Sec</div>
        <div style="color:var(--dsw-alias-label-tertiary)"><span id="sw-pop-tert" class="sw"></span>Menu Tert</div>
        <div style="color:var(--dsw-alias-label-caption)"><span id="sw-pop-cap" class="sw"></span>Menu Cap</div>
        <div id="bg-pop" class="bg-probe"></div>
      </div>
      <script>
        const createGlassBackdrop = ${createGlassBackdrop.toString()};
        const wall = document.getElementById('wall-src');
        const wctx = wall.getContext('2d');
        const gb = createGlassBackdrop();
        window.__ctrl = gb.createController({ root: document.getElementById('conv') });
        window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
        window.__setScenario = async (theme, scenario) => {
          const isDark = theme === 'dark';
          document.body.toggleAttribute('data-ds-dark-theme', isDark);
          if (scenario === 'calibrated') {
            const g = wctx.createLinearGradient(0, 0, 1280, 800);
            if (isDark) {
              g.addColorStop(0, '#131d36');
              g.addColorStop(0.5, '#1d2b4f');
              g.addColorStop(1, '#102138');
            } else {
              g.addColorStop(0, '#dce8fb');
              g.addColorStop(0.5, '#e8e4fa');
              g.addColorStop(1, '#d8eef5');
            }
            wctx.fillStyle = g;
            wctx.fillRect(0, 0, 1280, 800);
            document.getElementById('conv').style.background = isDark ? '#182442' : '#e1e8fa';
          } else {
            const worstBg = isDark ? '#ffffff' : '#000000';
            wctx.fillStyle = worstBg;
            wctx.fillRect(0, 0, 1280, 800);
            document.getElementById('conv').style.background = worstBg;
          }
          await window.__ctrl.captureFromSource(wall);
          document.body.offsetHeight;
          for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        };
      </script>
    </body></html>`

    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))

    const report = {}
    for (const scenario of ['calibrated', 'extreme']) {
      for (const theme of ['dark', 'light']) {
        const tag = `${theme}/${scenario}`
        await ev(`window.__setScenario(${JSON.stringify(theme)}, ${JSON.stringify(scenario)})`)
        await new Promise(r => setTimeout(r, 60))
        const probes = await ev(`(() => {
          const c = id => {
            const r = document.getElementById(id).getBoundingClientRect();
            return { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
          };
          const bodyStyle = getComputedStyle(document.body);
          const extractAlpha = img => {
            const m = /rgba\\([^,]+,[^,]+,[^,]+,\\s*([\\d.]+)\\)/.exec(img || '');
            return m ? Number(m[1]) : -1;
          };
          const sbCs = getComputedStyle(document.getElementById('sb-col'), '::before');
          const tbLeftCs = getComputedStyle(document.getElementById('pg-left'));
          const tbToolsCs = getComputedStyle(document.getElementById('pg-tools'), '::before');
          const compCs = getComputedStyle(document.getElementById('composer-card'), '::before');
          const popMatCs = getComputedStyle(document.querySelector('#menu-pop .material'));
          return {
            boosts: {
              left: Number(bodyStyle.getPropertyValue('--kode-glass-boost-left').trim() || 0),
              top: Number(bodyStyle.getPropertyValue('--kode-glass-boost-top').trim() || 0),
              bottom: Number(bodyStyle.getPropertyValue('--kode-glass-boost-bottom').trim() || 0),
              card: Number(bodyStyle.getPropertyValue('--kode-glass-boost-card').trim() || 0),
            },
            alphas: {
              sidebar: extractAlpha(sbCs.backgroundImage),
              topbar: extractAlpha(tbLeftCs.backgroundImage),
              tools: extractAlpha(tbToolsCs.backgroundImage),
              composer: extractAlpha(compCs.backgroundImage),
              popover: extractAlpha(popMatCs.backgroundImage),
            },
            blurs: {
              sidebar: sbCs.backdropFilter,
              topbar: tbLeftCs.backdropFilter,
              tools: tbToolsCs.backdropFilter,
              composer: compCs.backdropFilter,
              popover: popMatCs.backdropFilter,
            },
            noise: {
              sidebar: sbCs.backgroundImage.includes('data:image/svg+xml'),
              topbar: tbLeftCs.backgroundImage.includes('data:image/svg+xml'),
              composer: compCs.backgroundImage.includes('data:image/svg+xml'),
              popover: popMatCs.backgroundImage.includes('data:image/svg+xml'),
            },
            bg: { sb: c('bg-sb'), tbLeft: c('bg-tb-left'), tbTools: c('bg-tb-tools'), comp: c('bg-comp'), pop: c('bg-pop') },
            inks: {
              'T1.sb.pri': [c('sw-sb-pri'), 'sb', 'primary'],
              'T1.sb.sec': [c('sw-sb-sec'), 'sb', 'secondary'],
              'T1.sb.tert': [c('sw-sb-tert'), 'sb', 'tertiary'],
              'T1.sb.cap': [c('sw-sb-cap'), 'sb', 'caption'],
              'T1.tb.pri': [c('sw-tb-pri'), 'tbLeft', 'primary'],
              'T1.tb.crumb': [c('sw-tb-crumb'), 'tbLeft', 'secondary'],
              'T1.tb.sep': [c('sw-tb-sep'), 'tbLeft', 'caption'],
              'T1.tb.run': [c('sw-tb-run'), 'tbLeft', 'primary'],
              'T1.tb.await': [c('sw-tb-await'), 'tbLeft', 'primary'],
              'T1.tb.del': [c('sw-tb-del'), 'tbLeft', 'primary'],
              'T1.tb.seg': [c('sw-tb-seg'), 'tbLeft', 'secondary'],
              'T1.tb.tool': [c('sw-tb-tool'), 'tbTools', 'primary'],
              'T1.tb.toolAct': [c('sw-tb-tool-act'), 'tbTools', 'primary'],
              'T1.comp.pri': [c('sw-comp-pri'), 'comp', 'primary'],
              'T1.comp.phCap': [c('sw-comp-ph'), 'comp', 'caption'],
              'T1.comp.selectSec': [c('sw-comp-sel'), 'comp', 'secondary'],
              'T1.comp.tert': [c('sw-comp-tert'), 'comp', 'tertiary'],
              'T2.pop.pri': [c('sw-pop-pri'), 'pop', 'primary'],
              'T2.pop.sec': [c('sw-pop-sec'), 'pop', 'secondary'],
              'T2.pop.tert': [c('sw-pop-tert'), 'pop', 'tertiary'],
              'T2.pop.cap': [c('sw-pop-cap'), 'pop', 'caption'],
            },
            segActSw: c('sw-tb-seg-act'),
            segActBg: (() => {
              const r = document.querySelector('.kode-pg-seg-btn.is-active').getBoundingClientRect();
              return { x: Math.round(r.right - 3), y: Math.round((r.top + r.bottom) / 2) };
            })(),
          };
        })()`)

        // Zero live GPU backdrop-filter on all Option B snapshot surfaces
        for (const [k, blur] of Object.entries(probes.blurs)) {
          assert.equal(blur, 'none', `${tag}: ${k} must have 0 live GPU backdrop-filter`)
        }
        // Selective micro-noise: ON for large sidebar, OFF for topbar capsules / composer / popover
        assert.equal(probes.noise.sidebar, true, `${tag}: large sidebar keeps .018 soft-light noise`)
        assert.equal(probes.noise.topbar, false, `${tag}: small topbar island disables noise`)
        assert.equal(probes.noise.composer, false, `${tag}: typing composer disables noise`)
        assert.equal(probes.noise.popover, false, `${tag}: popover/menu disables noise`)

        if (scenario === 'calibrated') {
          for (const z of ['left', 'top', 'bottom', 'card']) {
            assert.equal(probes.boosts[z], 0, `${tag}: calibrated wallpaper keeps --kode-glass-boost-${z} === 0 (got ${probes.boosts[z]})`)
          }
          // Exact Option B airy base alphas & ceiling guardrails (zero thickening on normal wallpaper!)
          const expBase = theme === 'dark'
            ? { sidebar: 0.48, topbar: 0.52, composer: 0.58, popover: 0.74 }
            : { sidebar: 0.52, topbar: 0.56, composer: 0.62, popover: 0.76 }
          assert.equal(probes.alphas.sidebar, expBase.sidebar, `${tag}: normal sidebar keeps exact Option B alpha ${expBase.sidebar}`)
          assert.equal(probes.alphas.topbar, expBase.topbar, `${tag}: normal topbar keeps exact Option B alpha ${expBase.topbar}`)
          assert.equal(probes.alphas.composer, expBase.composer, `${tag}: normal composer keeps exact Option B alpha ${expBase.composer}`)
          assert.equal(probes.alphas.popover, expBase.popover, `${tag}: normal popover keeps exact Option B alpha ${expBase.popover}`)
          assert.ok(probes.alphas.sidebar > 0 && probes.alphas.sidebar <= 0.56, `${tag}: sidebar alpha in (0, 0.56] airy ceiling (got ${probes.alphas.sidebar})`)
          assert.ok(probes.alphas.topbar > 0 && probes.alphas.topbar <= 0.60, `${tag}: topbar alpha in (0, 0.60] airy ceiling (got ${probes.alphas.topbar})`)
          assert.ok(probes.alphas.composer > 0 && probes.alphas.composer <= 0.66, `${tag}: composer alpha in (0, 0.66] airy ceiling (got ${probes.alphas.composer})`)
        } else {
          for (const z of ['left', 'top', 'bottom', 'card']) {
            assert.ok(probes.boosts[z] >= 0.25, `${tag}: extreme anti-polarity wallpaper engages adaptive --kode-glass-boost-${z} >= 0.25 (got ${probes.boosts[z]})`)
          }
        }

        const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
        const png = Buffer.from(data, 'base64')
        // Verify natural 4-tier ink hierarchy on calibrated normal wallpaper (zero ink flattening when boost === 0)
        if (scenario === 'calibrated') {
          const [priPx, secPx, tertPx, capPx] = ['T1.sb.pri', 'T1.sb.sec', 'T1.sb.tert', 'T1.sb.cap']
            .map(k => decodePngPixel(png, probes.inks[k][0].x, probes.inks[k][0].y))
          const lums = [priPx, secPx, tertPx, capPx].map(luminance)
          if (theme === 'dark') {
            assert.ok(lums[0] > lums[1] + 0.08 && lums[1] > lums[2] + 0.08 && lums[2] > lums[3] + 0.08, `${tag}: natural 4-tier dark ink hierarchy preserved (${lums.map(v => v.toFixed(3)).join(' > ')})`)
          } else {
            assert.ok(lums[0] + 0.02 < lums[1] && lums[1] + 0.02 < lums[2] && lums[2] + 0.02 < lums[3], `${tag}: natural 4-tier light ink hierarchy preserved (${lums.map(v => v.toFixed(3)).join(' < ')})`)
          }
        }
        const themeResults = { boosts: probes.boosts, alphas: probes.alphas }
        for (const [label, [inkPos, bgKey, tier]] of Object.entries(probes.inks)) {
          const fgPx = decodePngPixel(png, inkPos.x, inkPos.y)
          const bgPx = decodePngPixel(png, probes.bg[bgKey].x, probes.bg[bgKey].y)
          const ratio = contrastRatio(fgPx, bgPx)
          themeResults[label] = Number(ratio.toFixed(2))
          // Calibrated: fixed-chrome primary/secondary >= 4.5, caption/tertiary >= 3.0, T2 popover all >= 4.5.
          // Extreme: EVERY SINGLE ONE of all 44 probes (including tert/cap/sep/phCap) strictly >= 4.5:1 (zero skipped probes!).
          const minRequired = scenario === 'calibrated'
            ? (label.startsWith('T2.') ? 4.5 : (tier === 'caption' || tier === 'tertiary' ? 3.0 : 4.5))
            : 4.5
          assert.ok(
            ratio >= minRequired,
            `${tag} ${label} contrast must be >= ${minRequired}:1 (got ${ratio.toFixed(2)}:1, fg=${JSON.stringify(fgPx)}, bg=${JSON.stringify(bgPx)})`,
          )
        }
        const segActRatio = contrastRatio(
          decodePngPixel(png, probes.segActSw.x, probes.segActSw.y),
          decodePngPixel(png, probes.segActBg.x, probes.segActBg.y),
        )
        themeResults['T1.tb.segAct'] = Number(segActRatio.toFixed(2))
        assert.ok(segActRatio >= 4.5, `${tag} T1.tb.segAct contrast must be >= 4.5:1 (got ${segActRatio.toFixed(2)}:1)`)
        report[tag] = themeResults
      }
    }

    // Live theme-toggle boost re-sync: on a pure-white snapshot, dark -> boost 0.28, flipping to light -> boost 0 immediately without re-capturing!
    await ev(`window.__setScenario('dark', 'extreme')`)
    const boostBeforeToggle = await ev(`Number(getComputedStyle(document.body).getPropertyValue('--kode-glass-boost-left').trim() || 0)`)
    assert.equal(boostBeforeToggle, 0.28, 'pure-white poster in dark theme sets boost=0.28')
    await ev(`document.body.removeAttribute('data-ds-dark-theme')`)
    await new Promise(r => setTimeout(r, 40))
    const boostAfterToggle = await ev(`Number(getComputedStyle(document.body).getPropertyValue('--kode-glass-boost-left').trim() || 0)`)
    assert.equal(boostAfterToggle, 0, 'toggling dark -> light immediately re-syncs --kode-glass-boost-left to 0 without re-capturing')

    t.diagnostic(JSON.stringify(report))
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
