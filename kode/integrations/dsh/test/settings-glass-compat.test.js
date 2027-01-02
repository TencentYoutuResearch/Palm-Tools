import test from 'node:test'
import assert from 'node:assert/strict'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()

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

function parseCssColor(raw) {
  const s = String(raw || '').trim()
  if (!s || s === 'transparent') return { r: 0, g: 0, b: 0, a: 0 }
  const srgb = /color\(srgb\s+([^\s/)]+)\s+([^\s/)]+)\s+([^\s/)]+)(?:\s*\/\s*([^\s)]+))?\)/.exec(s)
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] !== undefined ? Number(srgb[4]) : 1 }
  const m = /rgba?\(([^)]+)\)/.exec(s)
  if (!m) return { r: 0, g: 0, b: 0, a: 0 }
  const p = m[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
}

function decodePngPixels(buf) {
  const w = buf.readUInt32BE(16)
  const h = buf.readUInt32BE(20)
  const ct = buf[25]
  const bpp = ct === 6 ? 4 : 3
  const chunks = []
  let off = 8
  while (off < buf.length) {
    const len = buf.readUInt32BE(off)
    const type = buf.toString('ascii', off + 4, off + 8)
    if (type === 'IDAT') chunks.push(buf.subarray(off + 8, off + 8 + len))
    off += 12 + len
  }
  const raw = inflateSync(Buffer.concat(chunks))
  const stride = w * bpp
  const data = new Uint8Array(w * h * bpp)
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let row = 0; row < h; row++) {
    const f = raw[row * (stride + 1)]
    const base = row * (stride + 1) + 1
    for (let i = 0; i < stride; i++) {
      const x = raw[base + i]
      const a = i >= bpp ? cur[i - bpp] : 0
      const b = prev[i]
      const c = i >= bpp ? prev[i - bpp] : 0
      let v = x
      if (f === 1) v = (x + a) & 255
      else if (f === 2) v = (x + b) & 255
      else if (f === 3) v = (x + ((a + b) >> 1)) & 255
      else if (f === 4) {
        const p = a + b - c
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c)
        v = (x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255
      }
      cur[i] = v
    }
    data.set(cur, row * stride)
    prev.set(cur)
  }
  return { width: w, height: h, bpp, data }
}

function samplePngPixel(img, x, y) {
  const px = Math.max(0, Math.min(img.width - 1, Math.round(x)))
  const py = Math.max(0, Math.min(img.height - 1, Math.round(y)))
  const idx = (py * img.width + px) * img.bpp
  return { r: img.data[idx], g: img.data[idx + 1], b: img.data[idx + 2], a: 1 }
}

function wcagContrast(fg, bg) {
  const lum = c => {
    const f = v => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) }
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
  }
  const l1 = Math.max(lum(fg), lum(bg)), l2 = Math.min(lum(fg), lum(bg))
  return +((l1 + 0.05) / (l2 + 0.05)).toFixed(2)
}

function decodePngScanlineVariance(buf, x0, x1, y) {
  const img = decodePngPixels(buf)
  const py = Math.max(0, Math.min(img.height - 1, y))
  const reds = []
  for (let px = Math.max(0, x0); px <= Math.min(img.width - 1, x1); px++) {
    reds.push(img.data[(py * img.width + px) * img.bpp])
  }
  const mean = reds.reduce((s, v) => s + v, 0) / Math.max(1, reds.length)
  return reds.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, reds.length)
}

test('glass-backdrop tracks [data-document-portal] settings mounts and inner settings popovers without body subtree:true', () => {
  const gbCheck = createGlassBackdrop()
  assert.ok(gbCheck.DYNAMIC_PANEL_SELECTORS.includes('.kode-settings-panel'))
  assert.ok(gbCheck.DYNAMIC_PANEL_SELECTORS.includes('[data-shortcut-modal="settings"]'))
  assert.ok(gbCheck.DYNAMIC_PANEL_SELECTORS.includes('div[data-menu-material]'))

  const obsLog = []
  let portalCallback = null
  let settingsCallback = null
  let syncCalls = 0
  const bodyEl = {
    nodeType: 1,
    tagName: 'BODY',
    style: { getPropertyValue() { return '' }, setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null },
  }
  const settingsPanelEl = {
    nodeType: 1,
    tagName: 'DIV',
    matches: sel => sel.includes('.kode-settings-panel'),
    querySelector: () => null,
    getBoundingClientRect: () => ({ left: 200, top: 80, width: 824, height: 640 }),
    style: { setProperty() {} },
  }
  let settingsMounted = false
  const fakeDoc = {
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    body: bodyEl,
    querySelectorAll() { syncCalls++; return settingsMounted ? [settingsPanelEl] : [] },
    querySelector(sel) {
      if (settingsMounted && sel.includes('.kode-settings-panel')) return settingsPanelEl
      return null
    },
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb }
    observe(target, opts) {
      obsLog.push({ target, opts, disconnected: false, inst: this })
      if (target === bodyEl) portalCallback = this.cb
      if (target === settingsPanelEl) settingsCallback = this.cb
    }
    disconnect() {
      const rec = obsLog.find(r => r.inst === this)
      if (rec) rec.disconnected = true
    }
  }
  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  const fakeWin = {
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame(cb) { cb(); return 1 },
    cancelAnimationFrame() {},
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
  }
  const gb = createGlassBackdrop({ document: fakeDoc, window: fakeWin })
  const root = {
    ownerDocument: fakeDoc,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
    querySelector: () => null,
    querySelectorAll: () => [],
  }
  const ctrl = gb.createController({ root })
  ctrl.installObservers(() => ({ video: null, posterUrl: null }))

  const bodyObs = obsLog.find(r => r.target === bodyEl)
  assert.ok(bodyObs, 'installs portalObserver on document.body')
  assert.equal(Boolean(bodyObs.opts.subtree), false, 'body portalObserver must never use subtree:true')

  // DocumentPortal inserts an empty <div data-document-portal> wrapper into body before React populates children.
  settingsMounted = true
  const beforePortal = syncCalls
  const emptyDocPortal = {
    nodeType: 1,
    hasAttribute: name => name === 'data-document-portal',
    matches: sel => sel === '[data-document-portal]',
    querySelector: () => null,
    closest: () => null,
  }
  portalCallback([{ type: 'childList', target: bodyEl, addedNodes: [emptyDocPortal], removedNodes: [] }])
  assert.ok(syncCalls > beforePortal, 'mounting [data-document-portal] schedules panel offset sync')
  assert.ok(settingsCallback, 'syncing a mounted .kode-settings-panel attaches a scoped settingsObserver')

  // Opening a non-portaled popover inside .kode-settings-panel triggers a sync via settingsObserver.
  const beforePopover = syncCalls
  const popoverNode = {
    nodeType: 1,
    hasAttribute: () => false,
    matches: sel => sel.includes('.kode-notch-cli-popover'),
    querySelector: () => null,
    closest: () => null,
  }
  settingsCallback([{ type: 'childList', target: settingsPanelEl, addedNodes: [popoverNode], removedNodes: [] }])
  assert.ok(syncCalls > beforePopover, 'inner settings popover mount triggers settingsObserver sync')

  ctrl.dispose()
  assert.ok(obsLog.every(r => r.disconnected), 'dispose disconnects all MutationObservers including settingsObserver')
})

test('Headless Chrome: General Settings 6 groups & DSH/Kode controls glass compat across light/dark, no/static/motion wallpapers, Backdrop Root, WCAG AA >= 4.5:1 & a11y fallbacks', { skip: !CHROME_PATH }, async () => {
  const built = await readAgentClientSource()
  const compiledCss = [
    extractTemplateLiteralAt(built, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(built, '.kode-bot-settings-topbar{'),
  ].join('\n')

  // Authentic upstream @deepseek-ai/dsh-client-ui-theme + @deepseek-ai/dsh-client-ui-primitives + General Settings CSS.
  const upstreamCss = `
    :root {
      --dsw-focus-ring-width: 2px;
      --dsw-radius-xs: 4px;
      --dsw-radius-sm: 8px;
      --dsw-radius-md: 12px;
      --dsw-radius-lg: 16px;
      --dsw-radius-xl: 20px;
      --dsw-radius-panel: 28px;
      --dsw-elevation-soft: 0 1px 2px rgba(0, 0, 0, 0.08);
      --dsw-elevation-prominent: 0 20px 50px rgba(15, 23, 42, 0.16);
    }
    body {
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(255, 255, 255);
      --dsw-alias-bg-layer-3: rgb(255, 255, 255);
      --dsw-alias-bg-module-platform: rgb(245, 246, 247);
      --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
      --dsw-alias-settings-card-stroke: var(--dsw-alias-border-l4);
      --dsw-alias-appearance-selected-fill: rgb(235, 238, 242);
      --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
      --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
      --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
      --dsw-alias-border-l3: rgba(0, 0, 0, 0.12);
      --dsw-alias-border-l4: rgba(0, 0, 0, 0.16);
      --dsw-alias-brand-primary: rgb(15, 17, 21);
      --dsw-alias-button-primary-fill: var(--dsw-alias-brand-primary);
      --dsw-alias-button-ghost-active-border: rgb(151, 157, 166);
      --dsw-alias-button-ghost-active-fill: rgb(235, 238, 242);
      --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
      --dsw-alias-interactive-bg-hover-solid: rgb(241, 243, 245);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-primary-foreground: rgb(255, 255, 255);
      --dsw-alias-label-secondary: rgb(97, 102, 107);
      --dsw-alias-label-tertiary: rgb(129, 133, 140);
      --dsw-alias-state-business-primary: rgb(65, 118, 230);
      --dsw-alias-state-success-primary: rgb(34, 197, 94);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-error-primary: rgb(236, 19, 19);
      --dsw-alias-switch-thumb: rgb(255, 255, 255);
      --dsw-specific-sidebar-fill: rgb(249, 250, 251);
      --dsw-specific-sidebar-nav-item-active: rgb(235, 238, 242);
      --dsw-menu-surface-fill: rgba(252, 253, 254, 0.7);
      --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
      --dsw-mask-blur: blur(8px);
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
      margin: 0;
      font: 14px/22px -apple-system, BlinkMacSystemFont, sans-serif;
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(35, 35, 36);
      --dsw-alias-bg-layer-2: rgb(44, 44, 46);
      --dsw-alias-bg-layer-3: rgb(53, 54, 56);
      --dsw-alias-bg-module-platform: rgb(53, 54, 56);
      --dsw-alias-appearance-selected-fill: rgb(67, 69, 74);
      --dsw-alias-appearance-selected-border: rgb(151, 157, 166);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.2);
      --dsw-alias-brand-primary: rgb(249, 250, 251);
      --dsw-alias-button-ghost-active-border: rgb(129, 133, 140);
      --dsw-alias-button-ghost-active-fill: rgb(67, 69, 74);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
      --dsw-alias-interactive-bg-hover-solid: rgb(53, 54, 56);
      --dsw-alias-label-primary: rgb(249, 250, 251);
      --dsw-alias-label-primary-foreground: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(207, 211, 214);
      --dsw-alias-label-tertiary: rgb(173, 178, 184);
      --dsw-alias-state-business-primary: rgb(122, 170, 255);
      --dsw-alias-state-success-primary: rgb(34, 197, 94);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-error-primary: rgb(242, 90, 90);
      --dsw-alias-switch-thumb: rgb(173, 178, 184);
      --dsw-specific-sidebar-fill: rgb(27, 27, 28);
      --dsw-specific-sidebar-nav-item-active: rgb(67, 69, 74);
      --dsw-menu-surface-fill: rgba(48, 49, 54, 0.64);
    }
    /* Upstream GeneralSection.module.css */
    ._WvWnq_section { display: flex; flex-direction: column; gap: 20px; width: 100%; color: var(--dsw-alias-label-primary); }
    ._WvWnq_group { display: flex; flex-direction: column; gap: 10px; }
    ._WvWnq_card { padding: 0 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke); border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-settings-card-fill); }
    /* Upstream Switch.module.css */
    .ExgUHG_switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); cursor: pointer; }
    .ExgUHG_switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
    .ExgUHG_switch:disabled { cursor: default; opacity: 0.5; }
    .ExgUHG_switch:focus-visible { outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
    .ExgUHG_thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); }
    .ExgUHG_switch[aria-checked='false'] .ExgUHG_thumb { background: var(--dsw-alias-switch-thumb); }
    .ExgUHG_switch[aria-checked='true'] .ExgUHG_thumb { transform: translateX(16px); }
    /* Upstream Pill dropdown rows (LanguageRow / PreferenceRow / EnterBehaviorRow / DesktopChannelRow) */
    .hVGvvW_selector, ._2XZxNq_selector, .T1PP_q_selector, .iVn_pq_selector { display: inline-flex; align-items: center; gap: 12px; height: 36px; padding: 0 14px; border: none; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); font: inherit; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); cursor: pointer; }
    ._2XZxNq_desc, .iVn_pq_description { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
    /* Upstream AppearanceRow / FontSizeRow / Input */
    ._8HJdBW_themeCube { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; padding: 10px 14px; border: 0.5px solid transparent; border-radius: var(--dsw-radius-xl); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); font: inherit; }
    ._8HJdBW_selected { background: var(--dsw-alias-appearance-selected-fill); border-color: var(--dsw-alias-appearance-selected-border); }
    .bVCLcG_stepper { display: inline-flex; align-items: center; justify-content: center; min-width: 72px; height: 36px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-primary); }
    .Jva7sa_wrap { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
    .Jva7sa_input { border: none; outline: none; background: transparent; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
    /* Upstream SegmentedControl & SegmentedTabs */
    .SJ55Ya_control { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
    .SJ55Ya_indicator { position: absolute; top: 4px; left: 4px; width: calc(50% - 5px); height: 28px; border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); }
    .SJ55Ya_tab { position: relative; z-index: 1; height: 28px; padding: 0 16px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; }
    .SJ55Ya_tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
    .ujHpoa_tabs { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; padding: 4px; border-radius: var(--dsw-radius-lg); background: var(--dsw-alias-bg-module-platform); }
    .ujHpoa_indicator { position: absolute; top: 4px; bottom: 4px; left: 4px; width: calc(50% - 4px); border: 0.5px solid var(--dsw-alias-border-l3); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); }
    .ujHpoa_tab { position: relative; z-index: 1; height: 34px; padding: 0 12px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 14px; }
    .ujHpoa_tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); font-weight: 500; }
    /* Upstream Button, Tag, Pill */
    .D8qCfW_button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 10px; border: none; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: transparent; }
    .D8qCfW_outline { border: 0.5px solid transparent; box-shadow: inset 0 0 0 0.5px var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
    .MLzEtG_tag { display: inline-flex; align-items: center; border-radius: 999px; padding: 1px 8px; font-size: 11px; line-height: 17px; font-weight: 500; }
    .MLzEtG_tag[data-tone='neutral'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
    .MLzEtG_tag[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
    .MLzEtG_tag[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); }
    .MLzEtG_tag[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }
    .MLzEtG_tag[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
    .yWcH_q_pill { display: inline-flex; align-items: center; height: 24px; padding: 0 8px; border: none; border-radius: 999px; font-size: 12px; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
    .yWcH_q_active { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-button-ghost-active-fill); box-shadow: inset 0 0 0 1px var(--dsw-alias-button-ghost-active-border); }
    /* Upstream MenuSurface + Menu */
    ._62tZbq_surface { position: fixed; top: 120px; left: 1020px; width: 220px; padding: 6px; z-index: 1100; border-radius: var(--dsw-radius-lg); isolation: isolate; }
    ._62tZbq_material { position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); pointer-events: none; }
    .hRNjzW_item { padding: 7px 10px; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-primary); }
    .hRNjzW_label { padding: 4px 10px; font-size: 11px; line-height: 15px; color: var(--dsw-alias-label-tertiary); }
    /* High-contrast stripe band inside settings panel (half exposed, half under <Menu portal>) to measure real pixel blur */
    #panel-stripe-probe { position: fixed; top: 110px; left: 840px; width: 420px; height: 96px; z-index: 1050; background: repeating-linear-gradient(90deg, #ff0066 0px, #ff0066 6px, #00ffff 6px, #00ffff 12px); pointer-events: none; }
    /* Scene & wallpaper backdrop behind the settings modal */
    #scene-bg { position: fixed; inset: 0; z-index: 0; }
    #scene-bg.is-stripes { background: repeating-linear-gradient(90deg, #ff0066 0px, #ff0066 6px, #00ffff 6px, #00ffff 12px); }
    /* Helper class toggled only during PNG background pixel sampling so glyphs never taint sampled background pixels */
    html.__measure-bg-only * { color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }
  `

  const html = `<!doctype html>
<html data-kode-embed="1" data-kode-platform="macos" data-platform="darwin">
<head>
<meta charset="utf-8" />
<style>${upstreamCss}</style>
<style>${compiledCss}</style>
</head>
<body>
  <canvas id="wall-src" width="1280" height="860" style="display:none"></canvas>
  <div id="scene-bg" data-conversation-content="" data-kode-scene=""></div>

  <div class="kode-settings-overlay">
    <div id="settings-mask" class="kode-settings-mask"></div>
    <div id="settings-panel" class="kode-settings-panel" data-shortcut-modal="settings" role="dialog" style="width:824px;height:760px">
      <div class="kode-settings-nav-title">设置</div>
      <nav id="settings-rail" class="kode-settings-rail">
        <button id="rail-active" type="button" class="kode-settings-rail-cell is-active">通用设置</button>
      </nav>
      <div id="settings-header" class="kode-settings-shell-header">
        <button id="btn-outline" type="button" class="D8qCfW_button D8qCfW_outline">返回</button>
      </div>
      <div class="kode-settings-shell-options">
        <div class="_WvWnq_section">
          <section class="_WvWnq_group">
            <div id="general-card" class="_WvWnq_card">
              <div data-slot="settings.general.group">
                <button id="theme-cube" type="button" class="_8HJdBW_themeCube">浅色</button>
                <button id="theme-cube-selected" type="button" class="_8HJdBW_themeCube _8HJdBW_selected">深色</button>
                <button id="lang-selector" type="button" class="hVGvvW_selector" aria-haspopup="menu" aria-expanded="false">简体中文</button>
                <div id="font-stepper" class="bVCLcG_stepper">14</div>
                <span id="font-input-wrap" class="Jva7sa_wrap"><input id="font-input" class="Jva7sa_input" value="SF Pro" /></span>
              </div>
            </div>
          </section>

          <section class="_WvWnq_group">
            <div id="display-card" class="_WvWnq_card">
              <div data-slot="settings.general.group">
                <span id="pref-desc" class="_2XZxNq_desc">控制会话详情与用量显示方式</span>
                <button id="pref-selector" type="button" class="_2XZxNq_selector" aria-haspopup="menu" aria-expanded="true">完整模式</button>
                <button id="sw-off" type="button" role="switch" aria-checked="false" aria-label="开发者工具" class="ExgUHG_switch"><span id="sw-off-thumb" class="ExgUHG_thumb"></span></button>
                <button id="sw-on" type="button" role="switch" aria-checked="true" aria-label="操作卡片" class="ExgUHG_switch"><span id="sw-on-thumb" class="ExgUHG_thumb"></span></button>
                <button id="sw-disabled" type="button" role="switch" aria-checked="false" disabled aria-label="禁用开关" class="ExgUHG_switch"><span class="ExgUHG_thumb"></span></button>
              </div>
            </div>
          </section>

          <section class="_WvWnq_group">
            <div id="notif-card" class="_WvWnq_card">
              <div data-slot="settings.general.group">
                <div class="kode-general-notifications">
                  <div class="kode-integration-row kode-setting-row">
                    <span class="kode-setting-row-copy">
                      <strong id="notif-title" class="kode-setting-row-title">系统通知
                        <span id="tag-neutral" class="MLzEtG_tag" data-tone="neutral">未允许</span>
                        <span id="tag-success" class="MLzEtG_tag" data-tone="success">已允许</span>
                        <span id="tag-info" class="MLzEtG_tag" data-tone="info">系统管理</span>
                        <span id="tag-warning" class="MLzEtG_tag" data-tone="warning">待确认</span>
                        <span id="tag-danger" class="MLzEtG_tag" data-tone="danger">已阻止</span>
                      </strong>
                      <span id="notif-desc" class="kode-config-note kode-setting-row-desc">后台会话完成或等待操作时提醒你</span>
                      <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:4px">
                        <span id="ktag-custom" class="kode-settings-tag" data-tone="custom">自定义</span>
                        <span id="ktag-info" class="kode-settings-tag" data-tone="info">内置</span>
                        <span id="ktag-update" class="kode-settings-tag" data-tone="update">v1.2.3</span>
                        <span id="ktag-error" class="kode-settings-tag" data-tone="error">不可用</span>
                        <span id="ktag-success" class="kode-settings-tag" data-tone="success">已就绪</span>
                        <span id="ktag-warning" class="kode-settings-tag" data-tone="warning">需修复</span>
                        <span id="ktag-kind" class="kode-settings-tag" data-tone="kind">CLI</span>
                        <span id="ktag-version" class="kode-settings-tag" data-tone="version">0.12.4</span>
                      </div>
                    </span>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section class="_WvWnq_group">
            <div id="updates-card" class="_WvWnq_card">
              <div data-slot="settings.general.group">
                <button id="channel-selector" type="button" class="iVn_pq_selector" aria-haspopup="menu" aria-expanded="false">稳定版</button>
                <button id="kode-pill-select" type="button" class="kode-select-trigger is-pill" aria-haspopup="menu" aria-expanded="false"><span>今日 Token</span></button>
                <div id="seg-ctrl" role="tablist" class="SJ55Ya_control kode-settings-subtabs">
                  <span id="seg-ctrl-ind" class="SJ55Ya_indicator"></span>
                  <button id="seg-ctrl-active" type="button" role="tab" aria-selected="true" class="SJ55Ya_tab">模型与提供商</button>
                  <button id="seg-ctrl-idle" type="button" role="tab" aria-selected="false" class="SJ55Ya_tab">账号与余额</button>
                </div>
                <div id="seg-tabs" role="tablist" class="ujHpoa_tabs">
                  <span id="seg-tabs-ind" class="ujHpoa_indicator"></span>
                  <button id="seg-tabs-active" type="button" role="tab" aria-selected="true" class="ujHpoa_tab">全部</button>
                  <button id="seg-tabs-idle" type="button" role="tab" aria-selected="false" class="ujHpoa_tab">已安装</button>
                </div>
                <span id="pill-idle" class="yWcH_q_pill">默认</span>
                <button id="pill-active" type="button" class="yWcH_q_pill yWcH_q_active">已选中</button>
                <textarea id="kode-ta" class="kode-textarea" rows="2">hello</textarea>
                <div id="agent-subpanel" class="kode-agent-settings-panel">子配置面板</div>
                <div id="inner-popover" class="kode-notch-cli-popover" style="position:relative;top:0;right:auto;width:240px;padding:10px">
                  <strong id="inner-popover-title">自动显示全部就绪 CLI</strong>
                </div>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>

  <!-- Portaled <Menu portal> rendered as direct child of document.body over high-contrast stripes -->
  <div id="panel-stripe-probe" aria-hidden="true"></div>
  <div id="portal-menu" class="_62tZbq_surface" data-menu-material="translucent" role="menu">
    <div id="portal-menu-mat" class="_62tZbq_material" aria-hidden="true"></div>
    <div id="portal-menu-label" class="hRNjzW_label">显示模式</div>
    <div id="portal-menu-item" class="hRNjzW_item" role="menuitem">完整模式</div>
  </div>

  <script>
    const createGlassBackdrop = ${createGlassBackdrop.toString()};
    const wall = document.getElementById('wall-src');
    const wctx = wall.getContext('2d');
    wctx.fillStyle = '#0ea5e9'; wctx.fillRect(0, 0, 640, 860);
    wctx.fillStyle = '#9333ea'; wctx.fillRect(640, 0, 640, 860);
    const gb = createGlassBackdrop();
    window.__ctrl = gb.createController({ root: document.getElementById('scene-bg') });
    window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
    window.__capture = () => window.__ctrl.captureFromSource(wall);
    window.__captureColor = hex => {
      wctx.fillStyle = hex;
      wctx.fillRect(0, 0, 1280, 860);
      return window.__ctrl.captureFromSource(wall);
    };
  </script>
</body>
</html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,860'],
    prefix: 'kode-settings-glass-compat-',
  })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 1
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
      const id = seq++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const ev = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
      return res.result.value
    }
    const shotBuf = async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))

    const inspectScript = `(() => {
      document.body.offsetHeight
      for (const a of document.getAnimations()) { try { a.finish() } catch {} }
      const parse = str => {
        const srgb = /color\\(srgb\\s+([^\\s/)]+)\\s+([^\\s/)]+)\\s+([^\\s/)]+)(?:\\s*\\/\\s*([^\\s)]+))?\\)/.exec(str || '')
        if (srgb) return { r: +srgb[1] * 255, g: +srgb[2] * 255, b: +srgb[3] * 255, a: srgb[4] === undefined ? 1 : +srgb[4] }
        const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
        if (!m) return { r: 0, g: 0, b: 0, a: 0 }
        const p = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
        return { r: p[0], g: p[1], b: p[2], a: p.length >= 4 ? p[3] : 1 }
      }
      const lum = c => {
        const f = v => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4) }
        return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b)
      }
      const ratio = (a, b) => {
        const l1 = Math.max(lum(a), lum(b)), l2 = Math.min(lum(a), lum(b))
        return +((l1 + 0.05) / (l2 + 0.05)).toFixed(2)
      }
      const parseGradientTint = imgStr => {
        const m = /linear-gradient\\(((?:rgba?|color)\\([^)]+\\))/.exec(imgStr || '')
        return m ? parse(m[1]) : { r: 0, g: 0, b: 0, a: 0 }
      }
      const compositeOver = (el, baseRgb) => {
        const layers = []
        for (let cur = el; cur && cur.nodeType === 1; cur = cur.parentElement) {
          const cs = getComputedStyle(cur)
          const c = parse(cs.backgroundColor)
          const grad = parseGradientTint(cs.backgroundImage)
          const hasSnapshotPoster = (cs.backgroundImage || '').includes('blob:')
          // For menu hosts using child .material layer, sample that material layer (including snapshot linear-gradient tint)
          if (cur.hasAttribute && cur.hasAttribute('data-menu-material')) {
            const mat = cur.querySelector('._62tZbq_material')
            if (mat) {
              const mcs = getComputedStyle(mat)
              const mc = parse(mcs.backgroundColor)
              const mg = parseGradientTint(mcs.backgroundImage)
              if (mc.a > 0) layers.push(mc)
              if (mg.a > 0) layers.push(mg)
              if ((mcs.backgroundImage || '').includes('blob:')) break
            }
          }
          if (c.a > 0) layers.push(c)
          if (grad.a > 0) layers.push(grad)
          // Active tab sits above its sibling indicator element inside SegmentedControl / SegmentedTabs
          if (cur.matches && cur.matches('[role="tab"][aria-selected="true"]') && cur.parentElement) {
            const ind = cur.parentElement.querySelector('[class*="_indicator"]')
            if (ind) {
              const ic = parse(getComputedStyle(ind).backgroundColor)
              if (ic.a > 0) layers.push(ic)
            }
          }
          if (c.a >= 0.995 || hasSnapshotPoster) break
        }
        let out = { ...baseRgb }
        for (let i = layers.length - 1; i >= 0; i--) {
          const l = layers[i]
          out = {
            r: l.r * l.a + out.r * (1 - l.a),
            g: l.g * l.a + out.g * (1 - l.a),
            b: l.b * l.a + out.b * (1 - l.a),
          }
        }
        return out
      }
      const rd = id => {
        const el = document.getElementById(id)
        const cs = getComputedStyle(el)
        const bg = parse(cs.backgroundColor)
        const fg = parse(cs.color)
        const worstBase = document.body.hasAttribute('data-ds-dark-theme')
          ? { r: 255, g: 255, b: 255 } // worst-case bright wallpaper behind dark glass
          : { r: 0, g: 0, b: 0 }       // worst-case dark wallpaper behind light glass
        const effNormal = compositeOver(el, document.body.hasAttribute('data-ds-dark-theme') ? { r: 21, g: 21, b: 23 } : { r: 255, g: 255, b: 255 })
        const effWorst = compositeOver(el, worstBase)
        return {
          bg: cs.backgroundColor,
          bgAlpha: bg.a,
          fg: cs.color,
          blur: cs.backdropFilter,
          img: cs.backgroundImage,
          boxShadow: cs.boxShadow,
          borderTopWidth: cs.borderTopWidth,
          borderTopStyle: cs.borderTopStyle,
          opacity: Number(cs.opacity),
          height: Math.round(el.getBoundingClientRect().height),
          width: Math.round(el.getBoundingClientRect().width),
          rect: el.getBoundingClientRect().toJSON(),
          contrast: ratio(fg, effNormal),
          worstContrast: ratio(fg, effWorst),
        }
      }
      const ids = [
        'settings-panel', 'rail-active', 'general-card', 'display-card', 'notif-card', 'updates-card',
        'theme-cube', 'theme-cube-selected', 'lang-selector', 'pref-selector', 'channel-selector', 'kode-pill-select',
        'font-stepper', 'font-input-wrap', 'font-input', 'pref-desc', 'notif-title', 'notif-desc',
        'sw-off', 'sw-off-thumb', 'sw-on', 'sw-on-thumb', 'sw-disabled',
        'btn-outline', 'tag-neutral', 'tag-success', 'tag-info', 'tag-warning', 'tag-danger',
        'ktag-custom', 'ktag-info', 'ktag-update', 'ktag-error', 'ktag-success', 'ktag-warning', 'ktag-kind', 'ktag-version',
        'seg-ctrl', 'seg-ctrl-ind', 'seg-ctrl-active', 'seg-ctrl-idle',
        'seg-tabs', 'seg-tabs-ind', 'seg-tabs-active', 'seg-tabs-idle',
        'pill-idle', 'pill-active', 'kode-ta', 'agent-subpanel',
        'inner-popover', 'inner-popover-title',
        'portal-menu', 'portal-menu-mat', 'portal-menu-label', 'portal-menu-item',
      ]
      return Object.fromEntries(ids.map(id => [id, rd(id)]))
    })()`

    // 1. No wallpaper + Static wallpaper (with real pixel blur variance check on <Menu portal>!) across Light & Dark themes
    for (const theme of ['light', 'dark']) {
      for (const scene of ['none', 'static']) {
        await ev(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          document.body.removeAttribute('data-kode-scene-motion')
          document.body.removeAttribute('data-kode-scene-glass')
          const bg = document.getElementById('scene-bg')
          bg.className = ${scene === 'static' ? "'is-stripes'" : "''"}
          bg.toggleAttribute('data-kode-scene', ${scene === 'static'})
        })()`)
        await new Promise(r => setTimeout(r, 60))
        const snap = await ev(inspectScript)
        const tag = `${theme}/${scene}`

        // General Settings upstream cards must be translucent glass (NOT opaque hard white/black blocks) with zero nested blur
        for (const cardId of ['general-card', 'display-card', 'notif-card', 'updates-card']) {
          assert.ok(snap[cardId].bgAlpha > 0 && snap[cardId].bgAlpha < 0.85, `${tag} ${cardId}: translucent glass card (got ${snap[cardId].bg})`)
          assert.equal(snap[cardId].blur, 'none', `${tag} ${cardId}: zero nested backdrop-filter`)
        }

        // <Switch> OFF track distinguishability & ON/OFF separation & disabled visibility
        assert.ok(snap['sw-off'].bgAlpha >= 0.20 && snap['sw-off'].bgAlpha <= 0.40, `${tag} sw-off: clearly visible translucent track (got ${snap['sw-off'].bg})`)
        assert.notEqual(snap['sw-off'].boxShadow, 'none', `${tag} sw-off: has inset edge ring for glass contrast`)
        assert.notEqual(snap['sw-off'].bg, snap['sw-on'].bg, `${tag} sw-off vs sw-on: distinct tracks`)
        assert.notEqual(snap['sw-off'].bg, snap['sw-off-thumb'].bg, `${tag} sw-off thumb contrasts with track`)
        assert.ok(snap['sw-disabled'].opacity >= 0.55, `${tag} sw-disabled: stays legible (opacity=${snap['sw-disabled'].opacity})`)
        assert.equal(snap['sw-off'].height, 20, `${tag} sw-off: 20px height`)
        assert.equal(snap['sw-off'].width, 36, `${tag} sw-off: 36px width`)

        // 36px pill dropdown triggers (LanguageRow, PreferenceRow, DesktopChannelRow, KodeSelect pill)
        for (const selId of ['lang-selector', 'pref-selector', 'channel-selector', 'kode-pill-select']) {
          assert.equal(snap[selId].height, 36, `${tag} ${selId}: 36px pill height`)
          assert.equal(snap[selId].borderTopWidth, '0px', `${tag} ${selId}: borderless 0px borderTopWidth`)
          assert.notEqual(snap[selId].boxShadow, 'none', `${tag} ${selId}: hairline inset glass ring`)
          assert.ok(snap[selId].bgAlpha > 0 && snap[selId].bgAlpha < 0.25, `${tag} ${selId}: translucent L2 glass fill (got ${snap[selId].bg})`)
          assert.equal(snap[selId].blur, 'none', `${tag} ${selId}: zero duplicate blur`)
          assert.ok(snap[selId].worstContrast >= 4.5, `${tag} ${selId}: contrast >= 4.5:1 even over worst-case wallpaper (got ${snap[selId].worstContrast})`)
        }

        // Opened <Menu portal>: host avoids Backdrop Root, .material applies blur(28px), high readability >= 4.5:1
        assert.equal(snap['portal-menu'].blur, 'none', `${tag} portal-menu host avoids Backdrop Root`)
        assert.match(snap['portal-menu-mat'].blur, /blur\(28px\)/, `${tag} portal-menu .material applies blur(28px)`)
        assert.ok(snap['portal-menu-mat'].bgAlpha >= 0.78 && snap['portal-menu-mat'].bgAlpha <= 0.86, `${tag} portal-menu .material frosted alpha ~0.80-0.82 (got ${snap['portal-menu-mat'].bg})`)
        assert.ok(snap['portal-menu-item'].worstContrast >= 4.5, `${tag} portal-menu item contrast >= 4.5:1 over worst wallpaper (got ${snap['portal-menu-item'].worstContrast})`)
        assert.ok(snap['portal-menu-label'].worstContrast >= 4.5, `${tag} portal-menu label contrast >= 4.5:1 over worst wallpaper (got ${snap['portal-menu-label'].worstContrast})`)

        // Real pixel blur check on <Menu portal> over high-frequency 6px stripes!
        if (scene === 'static') {
          const png = await shotBuf()
          const rawVar = decodePngScanlineVariance(png, 860, 1000, 155)
          const menuRect = snap['portal-menu'].rect
          const menuVar = decodePngScanlineVariance(png, Math.round(menuRect.left + 20), Math.round(menuRect.right - 20), Math.round(menuRect.top + 35))
          assert.ok(rawVar >= 1000, `${tag}: striped probe behind menu has high raw pixel variance (${rawVar})`)
          assert.ok(menuVar <= 25 && menuVar < rawVar * 0.05, `${tag}: opened <Menu portal> genuinely blurs backdrop without Backdrop Root clipping (raw=${rawVar}, menu=${menuVar})`)
        }

        // <SegmentedControl> & <SegmentedTabs>: translucent track, clearly distinct lifted indicator in BOTH light & dark!
        for (const [trackId, indId, activeId, idleId] of [
          ['seg-ctrl', 'seg-ctrl-ind', 'seg-ctrl-active', 'seg-ctrl-idle'],
          ['seg-tabs', 'seg-tabs-ind', 'seg-tabs-active', 'seg-tabs-idle'],
        ]) {
          assert.ok(snap[trackId].bgAlpha > 0 && snap[trackId].bgAlpha < 0.25, `${tag} ${trackId}: translucent glass track (got ${snap[trackId].bg})`)
          assert.notEqual(snap[trackId].bg, snap[indId].bg, `${tag} ${trackId} vs ${indId}: track differs from active indicator (${snap[trackId].bg} vs ${snap[indId].bg})`)
          assert.ok(snap[activeId].worstContrast >= 4.5, `${tag} ${activeId}: contrast >= 4.5:1 (got ${snap[activeId].worstContrast})`)
          assert.ok(snap[idleId].worstContrast >= 4.5, `${tag} ${idleId}: contrast >= 4.5:1 (got ${snap[idleId].worstContrast})`)
        }

        // <Input>, <Textarea>, <Pill>, <Button variant="outline">, theme cubes, stepper, agent subpanel: no opaque blocks, >= 4.5:1 contrast
        for (const glassId of ['font-input-wrap', 'kode-ta', 'pill-idle', 'btn-outline', 'theme-cube', 'font-stepper', 'agent-subpanel']) {
          assert.ok(snap[glassId].bgAlpha > 0 && snap[glassId].bgAlpha < 0.90, `${tag} ${glassId}: frosted translucent surface, not opaque hard block (got ${snap[glassId].bg})`)
          assert.equal(snap[glassId].blur, 'none', `${tag} ${glassId}: zero duplicate blur`)
        }
        for (const textId of ['rail-active', 'pref-desc', 'notif-title', 'notif-desc', 'font-input', 'kode-ta', 'btn-outline', 'pill-idle', 'pill-active', 'theme-cube', 'theme-cube-selected', 'font-stepper']) {
          assert.ok(snap[textId].worstContrast >= 4.5, `${tag} ${textId}: contrast >= 4.5:1 over worst wallpaper (got ${snap[textId].worstContrast})`)
        }

        // <Tag> & Kode .kode-settings-tag across all tones: WCAG AA >= 4.5:1 on glass!
        for (const tagId of [
          'tag-neutral', 'tag-success', 'tag-info', 'tag-warning', 'tag-danger',
          'ktag-custom', 'ktag-info', 'ktag-update', 'ktag-error', 'ktag-success', 'ktag-warning', 'ktag-kind', 'ktag-version',
        ]) {
          assert.ok(snap[tagId].worstContrast >= 4.5, `${tag} ${tagId}: contrast >= 4.5:1 over worst wallpaper (got ${snap[tagId].worstContrast}, fg=${snap[tagId].fg})`)
        }

        // Non-portaled popover inside .kode-settings-panel avoids nested Backdrop Root and preserves readability
        assert.equal(snap['inner-popover'].blur, 'none', `${tag} inner-popover: zero nested backdrop-filter inside .kode-settings-panel`)
        assert.ok(snap['inner-popover'].bgAlpha >= 0.90, `${tag} inner-popover: high-opacity frosted backing prevents text bleed-through (got ${snap['inner-popover'].bg})`)
        assert.ok(snap['inner-popover-title'].worstContrast >= 4.5, `${tag} inner-popover title contrast >= 4.5:1 (got ${snap['inner-popover-title'].worstContrast})`)
      }
    }

    // 2. Worst-case wallpaper frame real PNG pixel verification across static, motion-snapshot & motion-fallback
    // (#ffffff pure white for dark theme, #000000 pure black for light theme)
    // Verifies BOTH gradient-aware computed composite AND real rendered PNG screenshot pixels >= 4.5:1!
    const motionTextIds = [
      'rail-active', 'lang-selector', 'pref-selector', 'channel-selector', 'kode-pill-select',
      'pref-desc', 'notif-title', 'notif-desc', 'btn-outline',
      'tag-neutral', 'tag-success', 'tag-info', 'tag-warning', 'tag-danger',
      'ktag-custom', 'ktag-info', 'ktag-update', 'ktag-error', 'ktag-success', 'ktag-warning', 'ktag-kind', 'ktag-version',
      'seg-ctrl-active', 'seg-ctrl-idle', 'seg-tabs-active', 'seg-tabs-idle',
      'pill-idle', 'pill-active', 'theme-cube', 'theme-cube-selected',
      'font-stepper', 'font-input', 'kode-ta', 'inner-popover-title',
      'portal-menu-label', 'portal-menu-item',
    ]
    for (const theme of ['dark', 'light']) {
      const worstHex = theme === 'dark' ? '#ffffff' : '#000000'
      const cap = await ev(`window.__captureColor(${JSON.stringify(worstHex)})`)
      assert.equal(cap.ok, true, `${theme}: pre-blurred worst-case (${worstHex}) poster snapshot capture succeeds`)
      for (const mode of ['static', 'snapshot', 'fallback']) {
        await ev(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          if (${mode === 'static'}) {
            document.body.removeAttribute('data-kode-scene-motion')
            document.body.removeAttribute('data-kode-scene-glass')
          } else {
            document.body.setAttribute('data-kode-scene-motion', '')
            document.body.setAttribute('data-kode-scene-glass', ${JSON.stringify(mode)})
          }
          const bg = document.getElementById('scene-bg')
          bg.className = ''
          bg.style.background = ${JSON.stringify(worstHex)}
          document.getElementById('panel-stripe-probe').style.display = 'none'
        })()`)
        await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
        const snap = await ev(inspectScript)
        const tag = mode === 'static' ? `${theme}/static-worst` : `${theme}/motion-${mode}`

        if (mode !== 'static') {
          assert.equal(snap['settings-panel'].blur, 'none', `${tag}: settings-panel disables live GPU blur`)
          assert.equal(snap['portal-menu-mat'].blur, 'none', `${tag}: portal-menu .material disables live GPU blur`)
          assert.equal(snap['inner-popover'].blur, 'none', `${tag}: inner-popover disables live GPU blur`)
          if (mode === 'snapshot') {
            assert.match(snap['settings-panel'].img, /blob:/, `${tag}: settings-panel receives pre-blurred poster slice`)
            assert.match(snap['portal-menu-mat'].img, /blob:/, `${tag}: portal-menu .material receives pre-blurred poster slice`)
          } else {
            assert.equal(snap['settings-panel'].img, 'none', `${tag}: settings-panel fallback clears poster image`)
            assert.ok(snap['settings-panel'].bgAlpha >= 0.90, `${tag}: settings-panel fallback uses opaque-grade frost (got ${snap['settings-panel'].bg})`)
            assert.ok(snap['portal-menu-mat'].bgAlpha >= 0.90, `${tag}: portal-menu fallback uses opaque-grade frost (got ${snap['portal-menu-mat'].bg})`)
          }
        }

        // Capture real composited background PNG (text transparent so glyphs never skew pixel sampling)
        await ev(`document.documentElement.classList.add('__measure-bg-only')`)
        await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
        const bgPng = decodePngPixels(await shotBuf())
        await ev(`document.documentElement.classList.remove('__measure-bg-only')`)

        // Confirm dark snapshot panel still transmits frosted poster tint (not opaque solid)
        if (theme === 'dark' && mode === 'snapshot') {
          const panelPx = samplePngPixel(bgPng, snap['settings-panel'].rect.right - 24, snap['settings-panel'].rect.bottom - 24)
          assert.ok(panelPx.r >= 32 && panelPx.r <= 58, `${tag}: dark snapshot over pure white retains frosted poster translucency without washing out (panel px rgb=${panelPx.r},${panelPx.g},${panelPx.b})`)
        }

        for (const id of motionTextIds) {
          const r = snap[id].rect
          // notif-title contains inline <Tag> children after its title text, so sample left text area
          const sx = id === 'notif-title' ? r.left + 8 : r.left + r.width / 2
          const px = samplePngPixel(bgPng, sx, r.top + r.height / 2)
          const realRatio = wcagContrast(parseCssColor(snap[id].fg), px)
          assert.ok(
            realRatio >= 4.5,
            `${tag} ${id}: real rendered pixel contrast >= 4.5:1 over ${worstHex} frame (got ${realRatio}, fg=${snap[id].fg}, sampledBg=rgb(${px.r},${px.g},${px.b}))`,
          )
          assert.ok(
            snap[id].worstContrast >= 4.5,
            `${tag} ${id}: computed gradient-aware contrast >= 4.5:1 over ${worstHex} frame (got ${snap[id].worstContrast})`,
          )
        }
      }
    }
    await ev(`(() => {
      document.getElementById('scene-bg').style.background = ''
      document.getElementById('panel-stripe-probe').style.display = ''
    })()`)

    // 3. Accessibility fallbacks: prefers-reduced-transparency: reduce & prefers-contrast: more
    for (const feature of [
      { name: 'prefers-reduced-transparency', value: 'reduce' },
      { name: 'prefers-contrast', value: 'more' },
    ]) {
      await cdp('Emulation.setEmulatedMedia', { features: [feature] })
      for (const theme of ['light', 'dark']) {
        await ev(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          document.body.setAttribute('data-kode-scene-motion', '')
          document.body.setAttribute('data-kode-scene-glass', 'snapshot')
        })()`)
        await new Promise(r => setTimeout(r, 40))
        const snap = await ev(inspectScript)
        const tag = `${theme}/${feature.name}`

        const solidIds = [
          'settings-panel', 'general-card', 'display-card', 'notif-card', 'updates-card',
          'sw-off', 'lang-selector', 'pref-selector', 'channel-selector', 'kode-pill-select',
          'seg-ctrl', 'seg-ctrl-ind', 'seg-tabs', 'seg-tabs-ind',
          'font-input-wrap', 'kode-ta', 'pill-idle', 'btn-outline', 'theme-cube', 'font-stepper',
          'tag-neutral', 'tag-success', 'tag-info', 'tag-warning', 'tag-danger',
          'ktag-custom', 'ktag-info', 'ktag-update', 'ktag-error', 'ktag-success', 'ktag-warning', 'ktag-version',
          'agent-subpanel', 'inner-popover', 'portal-menu-mat',
        ]
        for (const id of solidIds) {
          assert.equal(snap[id].blur, 'none', `${tag} ${id}: blur disabled`)
          assert.equal(snap[id].img, 'none', `${tag} ${id}: snapshot image cleared`)
          assert.equal(snap[id].bgAlpha, 1, `${tag} ${id}: solid opaque fallback (got ${snap[id].bg})`)
        }
        assert.notEqual(snap['seg-ctrl'].bg, snap['seg-ctrl-ind'].bg, `${tag}: SegmentedControl track vs thumb remain distinct in solid mode`)
        assert.notEqual(snap['seg-tabs'].bg, snap['seg-tabs-ind'].bg, `${tag}: SegmentedTabs track vs thumb remain distinct in solid mode`)
        assert.equal(snap['sw-off'].height, 20, `${tag}: Switch preserves exact 20px height`)
        assert.equal(snap['sw-off'].width, 36, `${tag}: Switch preserves exact 36px width`)

        if (feature.name === 'prefers-contrast') {
          for (const borderId of ['general-card', 'sw-off', 'lang-selector', 'kode-pill-select', 'seg-ctrl', 'seg-tabs', 'font-input-wrap', 'tag-success', 'pill-idle', 'portal-menu']) {
            assert.equal(snap[borderId].borderTopWidth, '1px', `${tag} ${borderId}: crisp 1px high-contrast border`)
            assert.equal(snap[borderId].borderTopStyle, 'solid', `${tag} ${borderId}: solid border style`)
          }
          for (const textId of ['rail-active', 'pref-desc', 'notif-desc', 'lang-selector', 'kode-pill-select', 'tag-success', 'tag-warning', 'tag-danger', 'portal-menu-item', 'portal-menu-label']) {
            assert.ok(snap[textId].contrast >= 4.5, `${tag} ${textId}: high-contrast >= 4.5:1 (got ${snap[textId].contrast})`)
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

test('Headless Chrome: Kode Account 4 states (signed-out, signed-in, software update, linked devices) glass compat & real PNG AA >= 4.5:1 across light/dark + static/snapshot worst frames', { skip: !CHROME_PATH }, async t => {
  const built = await readAgentClientSource()
  const compiledCss = [
    extractTemplateLiteralAt(built, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(built, '.kode-bot-settings-topbar{'),
  ].join('\n')

  const upstreamCss = `
    :root {
      --dsw-focus-ring-width: 2px;
      --dsw-radius-xs: 4px;
      --dsw-radius-sm: 8px;
      --dsw-radius-md: 12px;
      --dsw-radius-lg: 16px;
      --dsw-radius-xl: 20px;
      --dsw-radius-panel: 28px;
      --dsw-elevation-soft: 0 1px 2px rgba(0, 0, 0, 0.08);
      --dsw-elevation-prominent: 0 20px 50px rgba(15, 23, 42, 0.16);
    }
    body {
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(255, 255, 255);
      --dsw-alias-bg-layer-3: rgb(255, 255, 255);
      --dsw-alias-bg-module-platform: rgb(245, 246, 247);
      --dsw-alias-settings-card-fill: var(--dsw-alias-bg-layer-2);
      --dsw-alias-settings-card-stroke: var(--dsw-alias-border-l4);
      --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
      --dsw-alias-border-l1: rgba(0, 0, 0, 0.04);
      --dsw-alias-border-l2: rgba(0, 0, 0, 0.1);
      --dsw-alias-border-l3: rgba(0, 0, 0, 0.12);
      --dsw-alias-border-l4: rgba(0, 0, 0, 0.16);
      --dsw-alias-brand-primary: rgb(15, 17, 21);
      --dsw-alias-button-primary-fill: var(--dsw-alias-brand-primary);
      --dsw-alias-interactive-bg-hover: rgba(38, 49, 72, 0.06);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-primary-foreground: rgb(255, 255, 255);
      --dsw-alias-label-secondary: rgb(97, 102, 107);
      --dsw-alias-label-tertiary: rgb(129, 133, 140);
      --dsw-alias-label-caption: rgb(129, 133, 140);
      --dsw-alias-state-business-primary: rgb(65, 118, 230);
      --dsw-alias-state-success-primary: rgb(34, 197, 94);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-error-primary: rgb(236, 19, 19);
      --dsw-alias-switch-thumb: rgb(255, 255, 255);
      --dsw-mask-blur: blur(8px);
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
      margin: 0;
      font: 14px/22px -apple-system, BlinkMacSystemFont, sans-serif;
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(35, 35, 36);
      --dsw-alias-bg-layer-2: rgb(44, 44, 46);
      --dsw-alias-bg-layer-3: rgb(53, 54, 56);
      --dsw-alias-bg-module-platform: rgb(53, 54, 56);
      --dsw-alias-appearance-selected-border: rgb(151, 157, 166);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.06);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.12);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.16);
      --dsw-alias-border-l4: rgba(255, 255, 255, 0.2);
      --dsw-alias-brand-primary: rgb(249, 250, 251);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
      --dsw-alias-label-primary: rgb(249, 250, 251);
      --dsw-alias-label-primary-foreground: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(207, 211, 214);
      --dsw-alias-label-tertiary: rgb(173, 178, 184);
      --dsw-alias-label-caption: rgb(173, 178, 184);
      --dsw-alias-state-business-primary: rgb(122, 170, 255);
      --dsw-alias-state-success-primary: rgb(34, 197, 94);
      --dsw-alias-state-warn-primary: rgb(245, 158, 11);
      --dsw-alias-state-error-primary: rgb(242, 90, 90);
      --dsw-alias-switch-thumb: rgb(173, 178, 184);
    }
    .Jva7sa_wrap { display: inline-flex; align-items: center; gap: 6px; height: 32px; padding: 0 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-1); }
    .Jva7sa_input { flex: 1; min-width: 0; border: none; outline: none; background: transparent; font-size: 14px; line-height: 22px; color: var(--dsw-alias-label-primary); }
    .SJ55Ya_control { position: relative; display: inline-grid; grid-auto-flow: column; grid-auto-columns: 1fr; gap: 2px; padding: 4px; border-radius: var(--dsw-radius-md); background: var(--dsw-alias-interactive-bg-hover); }
    .SJ55Ya_indicator { position: absolute; top: 4px; left: 4px; width: calc((100% - 12px) / 3); height: 28px; border: 0; border-radius: var(--dsw-radius-sm); background: var(--dsw-alias-bg-layer-1); box-shadow: var(--dsw-elevation-soft); }
    .SJ55Ya_tab { position: relative; z-index: 1; height: 28px; padding: 0 16px; border: 0; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; white-space: nowrap; }
    .SJ55Ya_tab[aria-selected='true'] { color: var(--dsw-alias-label-primary); }
    .D8qCfW_button { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; height: 28px; padding: 0 10px; border: none; border-radius: var(--dsw-radius-sm); font: inherit; font-size: 12px; color: var(--dsw-alias-label-primary); background: transparent; }
    .D8qCfW_outline { border: 0.5px solid transparent; box-shadow: inset 0 0 0 0.5px var(--dsh-button-outline-color, var(--dsw-alias-border-l3)); }
    .D8qCfW_primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
    .MLzEtG_tag { display: inline-flex; align-items: center; border-radius: 999px; corner-shape: round; padding: 1px 8px; font-size: 11px; line-height: 17px; font-weight: 500; white-space: nowrap; }
    .MLzEtG_tag[data-tone='neutral'] { background: var(--dsw-alias-bg-module-platform); color: var(--dsw-alias-label-secondary); }
    .MLzEtG_tag[data-tone='success'] { background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 10%, transparent); color: var(--dsw-alias-state-success-primary); }
    .MLzEtG_tag[data-tone='info'] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary) 10%, transparent); color: var(--dsw-alias-state-business-primary); }
    .MLzEtG_tag[data-tone='warning'] { background: color-mix(in srgb, var(--dsw-alias-state-warn-primary) 12%, transparent); color: var(--dsw-alias-state-warn-primary); }
    .MLzEtG_tag[data-tone='danger'] { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 10%, transparent); color: var(--dsw-alias-state-error-primary); }
    .ExgUHG_switch { box-sizing: border-box; position: relative; flex: 0 0 auto; width: 36px; height: 20px; padding: 2px; border: 0; border-radius: 999px; background: var(--dsw-alias-border-l3); }
    .ExgUHG_thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-switch-thumb); }
    #scene-bg { position: fixed; inset: 0; z-index: 0; }
    .kode-account-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; padding: 14px; box-sizing: border-box; }
    .kode-account-grid .kode-account-settings { gap: 12px; }
    html.__measure-bg-only * { color: transparent !important; text-shadow: none !important; caret-color: transparent !important; }
  `

  const html = `<!doctype html>
<html data-kode-embed="1" data-kode-platform="macos" data-platform="darwin">
<head>
<meta charset="utf-8" />
<style>${upstreamCss}</style>
<style>${compiledCss}</style>
</head>
<body>
  <canvas id="wall-src" width="1280" height="960" style="display:none"></canvas>
  <div id="scene-bg" data-conversation-content="" data-kode-scene=""></div>
  <div class="kode-settings-overlay">
    <div id="settings-mask" class="kode-settings-mask"></div>
    <div id="settings-panel" class="kode-settings-panel" data-shortcut-modal="settings" role="dialog" style="display:block;width:1180px;height:900px;overflow:hidden">
      <div class="kode-settings-page kode-account-grid" style="height:auto">
        <!-- Column 1: Software Update + Signed Out -->
        <div class="kode-account-settings">
          <section class="kode-settings-group kode-update-panel" data-update-state="available">
            <h3 id="upd-heading" class="kode-settings-group-title">软件更新</h3>
            <div class="kode-settings-card">
              <div class="kode-integration-row kode-update-row">
                <span class="kode-account-row-main">
                  <span class="kode-account-row-copy">
                    <span class="kode-update-title">
                      <strong id="upd-status">发现新版本 2.0.0</strong>
                      <span id="upd-ver" class="MLzEtG_tag kode-update-version" data-tone="neutral">v1.0.0</span>
                      <span id="upd-cap" class="MLzEtG_tag kode-update-capability" data-tone="warning">未签名构建</span>
                    </span>
                    <span id="upd-hint" class="kode-config-note">此构建未签名。请在浏览器下载安装包并手动更新。</span>
                  </span>
                </span>
                <span class="kode-account-actions">
                  <button id="upd-check" type="button" class="D8qCfW_button D8qCfW_outline">检查更新</button>
                </span>
              </div>
              <p id="upd-error" class="kode-account-error" role="alert">Kode 更新失败：network timeout</p>
              <details id="upd-notes" class="kode-update-notes" open>
                <summary id="upd-notes-summary">版本说明</summary>
                <div id="upd-notes-body">修复设置页玻璃对比度与组件一致性。</div>
              </details>
              <div class="kode-integration-row kode-update-channel">
                <span class="kode-account-row-copy">
                  <strong id="upd-beta-title">试用 Beta 版本</strong>
                  <span id="upd-beta-note" class="kode-config-note">提前获取新功能和修复。</span>
                </span>
                <button type="button" role="switch" aria-checked="false" class="ExgUHG_switch"><span class="ExgUHG_thumb"></span></button>
              </div>
            </div>
          </section>

          <section class="kode-settings-group" data-account-group="kode">
            <h3 class="kode-settings-group-title">Kode 账号 <span id="out-tag" class="MLzEtG_tag" data-tone="neutral">未登录</span></h3>
            <div class="kode-settings-card">
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main"><span class="kode-account-row-copy"><strong id="out-relay-label">账号中继</strong></span></span>
                <span class="kode-account-actions">
                  <span id="out-relay-wrap" class="Jva7sa_wrap kode-account-field kode-account-relay">
                    <input id="out-relay-input" class="Jva7sa_input" value="https://relay.kode.dev" />
                  </span>
                </span>
              </div>
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main"><span class="kode-account-row-copy"><strong>登录方式</strong></span></span>
                <span class="kode-account-actions">
                  <div id="out-seg" role="tablist" class="SJ55Ya_control kode-account-method-seg">
                    <span id="out-seg-ind" class="SJ55Ya_indicator"></span>
                    <button id="out-seg-active" type="button" role="tab" aria-selected="true" class="SJ55Ya_tab">邮箱验证码</button>
                    <button id="out-seg-idle" type="button" role="tab" aria-selected="false" class="SJ55Ya_tab">PalmX 扫码</button>
                    <button type="button" role="tab" aria-selected="false" class="SJ55Ya_tab">手机掌纹接力</button>
                  </div>
                </span>
              </div>
              <div class="kode-account-method-panel" role="tabpanel" id="kode-account-method-email-panel" aria-labelledby="kode-account-method-email">
                <form class="kode-account-form">
                  <div id="out-email-row" class="kode-integration-row kode-account-row">
                    <span class="kode-account-row-main"><span class="kode-account-row-copy"><strong>邮箱</strong></span></span>
                    <span class="kode-account-actions">
                      <span id="out-email-wrap" class="Jva7sa_wrap kode-account-field">
                        <input id="out-email-input" class="Jva7sa_input" value="dev@kode.app" />
                      </span>
                      <button id="out-send" type="button" class="D8qCfW_button D8qCfW_outline">发送验证码</button>
                    </span>
                  </div>
                  <div id="out-code-row" class="kode-integration-row kode-account-row">
                    <span class="kode-account-row-main"><span class="kode-account-row-copy"><strong>验证码</strong><p id="out-code-err" class="kode-account-error" role="alert">验证码错误</p></span></span>
                    <span class="kode-account-actions">
                      <span id="out-code-wrap" class="Jva7sa_wrap kode-account-field kode-account-code">
                        <input id="out-code-input" class="Jva7sa_input" value="123456" />
                      </span>
                      <button id="out-submit" type="button" class="D8qCfW_button D8qCfW_primary">登录</button>
                    </span>
                  </div>
                </form>
              </div>
              <div id="out-qr" class="kode-account-qr" data-state="pending">
                <span id="out-qr-frame" class="kode-account-qr-frame"><img src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="qr" style="width:48px;height:48px" /></span>
                <p id="out-qr-note" class="kode-config-note" role="status">用 PalmX 扫码确认登录</p>
              </div>
            </div>
            <input id="host-legacy-input" class="kode-account-input" value="~/.local/share/kode/worktrees" />
          </section>
        </div>

        <!-- Column 2: Signed In + Linked Devices -->
        <div class="kode-account-settings">
          <section class="kode-settings-group" data-account-group="kode">
            <h3 class="kode-settings-group-title">Kode 账号</h3>
            <div class="kode-settings-card">
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main">
                  <span id="in-avatar" class="kode-account-avatar kode-account-avatar-lg">P</span>
                  <span class="kode-account-row-copy">
                    <strong><span id="in-name">paradix</span> <span id="in-sync-tag" class="MLzEtG_tag" data-tone="success">同步中</span></strong>
                    <p id="in-meta" class="kode-config-note">p@x.dev · relay.kode.dev</p>
                  </span>
                </span>
                <span class="kode-account-actions">
                  <button id="in-rename" type="button" class="D8qCfW_button D8qCfW_outline">修改名称</button>
                  <button id="in-danger" type="button" class="D8qCfW_button D8qCfW_outline kode-account-danger">退出登录</button>
                </span>
              </div>
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main">
                  <span class="kode-account-row-copy">
                    <strong>账号同步 <span id="in-off-tag" class="MLzEtG_tag" data-tone="warning">未启用</span></strong>
                    <p id="in-off-note" class="kode-config-note">此电脑已登录但未参与同步，其他设备看不到它</p>
                  </span>
                </span>
                <span class="kode-account-actions">
                  <button id="in-activate" type="button" class="D8qCfW_button D8qCfW_primary">启用同步</button>
                </span>
              </div>
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main">
                  <span class="kode-account-row-copy">
                    <strong>登录方式</strong>
                    <p class="kode-config-note"><span class="kode-account-tags"><span id="in-method-tag" class="MLzEtG_tag" data-tone="neutral">邮箱验证码</span></span></p>
                  </span>
                </span>
                <span class="kode-account-actions">
                  <button id="in-bind" type="button" class="D8qCfW_button D8qCfW_outline">绑定 PalmX</button>
                </span>
              </div>
            </div>
            <p id="in-ok" class="kode-account-ok" role="status">已启用 Kode 账号同步。</p>
          </section>

          <section class="kode-settings-group" data-account-group="devices">
            <div style="display:flex;align-items:center;justify-content:space-between">
              <h3 class="kode-settings-group-title">关联设备</h3>
              <button id="dev-refresh" type="button" class="D8qCfW_button kode-account-refresh" aria-label="刷新设备">↻</button>
            </div>
            <div class="kode-settings-card">
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main">
                  <span id="dev-icon-on" class="kode-account-device-icon">D<i id="dev-dot-on" data-online=""></i></span>
                  <span class="kode-account-row-copy">
                    <strong><span id="dev-self-name">MacBook Pro</span> <span id="dev-self-tag" class="MLzEtG_tag" data-tone="neutral">此设备</span> <span id="dev-view-tag" class="MLzEtG_tag" data-tone="info">正在查看</span></strong>
                  </span>
                </span>
              </div>
              <div class="kode-integration-row kode-account-row">
                <span class="kode-account-row-main">
                  <span id="dev-icon-off" class="kode-account-device-icon">D<i id="dev-dot-off"></i></span>
                  <span class="kode-account-row-copy">
                    <strong id="dev-remote-name">M4 编译机</strong>
                    <p id="dev-remote-note" class="kode-config-note">离线</p>
                  </span>
                </span>
                <span class="kode-account-actions">
                  <button id="dev-view-btn" type="button" class="D8qCfW_button D8qCfW_outline">查看</button>
                </span>
              </div>
            </div>
          </section>
        </div>
      </div>
    </div>
  </div>
  <script>
    const createGlassBackdrop = ${createGlassBackdrop.toString()};
    const wall = document.getElementById('wall-src');
    const wctx = wall.getContext('2d');
    const gb = createGlassBackdrop();
    window.__ctrl = gb.createController({ root: document.getElementById('scene-bg') });
    window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
    window.__captureColor = hex => {
      wctx.fillStyle = hex;
      wctx.fillRect(0, 0, 1280, 960);
      return window.__ctrl.captureFromSource(wall);
    };
  </script>
</body>
</html>`

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,960'],
    prefix: 'kode-account-glass-compat-',
  })
  let ws
  try {
    const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
    const pageTarget = targets.find(t => t.type === 'page') ?? targets[0]
    ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true })
      ws.addEventListener('error', reject, { once: true })
    })
    let seq = 1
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
      const id = seq++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const ev = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
      return res.result.value
    }
    const shotBuf = async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 960, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))

    const stateTargets = {
      update: ['upd-status', 'upd-ver', 'upd-cap', 'upd-hint', 'upd-check', 'upd-error', 'upd-notes-summary', 'upd-notes-body', 'upd-beta-title', 'upd-beta-note'],
      signedOut: ['out-tag', 'out-relay-label', 'out-relay-input', 'out-seg-active', 'out-seg-idle', 'out-email-input', 'out-send', 'out-code-input', 'out-code-err', 'out-submit', 'out-qr-note', 'host-legacy-input'],
      signedIn: ['in-avatar', 'in-name', 'in-sync-tag', 'in-meta', 'in-rename', 'in-danger', 'in-off-tag', 'in-off-note', 'in-activate', 'in-method-tag', 'in-bind', 'in-ok'],
      devices: ['dev-self-name', 'dev-self-tag', 'dev-view-tag', 'dev-remote-name', 'dev-remote-note', 'dev-view-btn'],
    }
    const allTextIds = Object.values(stateTargets).flat()
    const report = {}

    for (const theme of ['light', 'dark']) {
      const worstHex = theme === 'dark' ? '#ffffff' : '#000000'
      const cap = await ev(`window.__captureColor(${JSON.stringify(worstHex)})`)
      assert.equal(cap.ok, true)
      for (const mode of ['static', 'snapshot']) {
        await ev(`(() => {
          document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'})
          if (${mode === 'static'}) {
            document.body.removeAttribute('data-kode-scene-motion')
            document.body.removeAttribute('data-kode-scene-glass')
          } else {
            document.body.setAttribute('data-kode-scene-motion', '')
            document.body.setAttribute('data-kode-scene-glass', 'snapshot')
          }
          document.getElementById('scene-bg').style.background = ${JSON.stringify(worstHex)}
        })()`)
        await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')

        const geom = await ev(`(() => {
          const cs = id => getComputedStyle(document.getElementById(id))
          const rect = id => document.getElementById(id).getBoundingClientRect().toJSON()
          const ids = ${JSON.stringify(allTextIds)}
          const texts = Object.fromEntries(ids.map(id => [id, { fg: cs(id).color, rect: rect(id) }]))
          return {
            texts,
            emailRow: { pt: cs('out-email-row').paddingTop, pb: cs('out-email-row').paddingBottom, bt: cs('out-email-row').borderTopWidth, bb: cs('out-email-row').borderBottomWidth },
            codeRow: { pt: cs('out-code-row').paddingTop, pb: cs('out-code-row').paddingBottom, bt: cs('out-code-row').borderTopWidth, bb: cs('out-code-row').borderBottomWidth },
            qr: { bt: cs('out-qr').borderTopWidth, bb: cs('out-qr').borderBottomWidth },
            qrFrame: { br: cs('out-qr-frame').borderRadius, ov: cs('out-qr-frame').overflow, bg: cs('out-qr-frame').backgroundColor },
            refresh: { w: Math.round(rect('dev-refresh').width), h: Math.round(rect('dev-refresh').height) },
            danger: { fg: cs('in-danger').color, bg: cs('in-danger').backgroundColor, stroke: cs('in-danger').getPropertyValue('--dsh-button-outline-color').trim() },
            outline: { bg: cs('in-rename').backgroundColor, stroke: cs('in-rename').getPropertyValue('--dsh-button-outline-color').trim() },
            seg: { track: cs('out-seg').backgroundColor, ind: cs('out-seg-ind').backgroundColor },
            notes: { bg: cs('upd-notes').backgroundColor, br: cs('upd-notes').borderRadius, pl: cs('upd-notes').paddingLeft },
            devIcon: { bg: cs('dev-icon-on').backgroundColor, br: cs('dev-icon-on').borderRadius, shadow: cs('dev-icon-on').boxShadow },
            legacyInput: { bg: cs('host-legacy-input').backgroundColor },
          }
        })()`)

        const tag = `${theme}/${mode}`
        // Structural & style invariants
        assert.equal(geom.emailRow.pt, '14px', `${tag} form email row preserves 14px card padding`)
        assert.equal(geom.emailRow.bb, '0px', `${tag} form email row has no stray 1px bottom line`)
        assert.ok(parseFloat(geom.emailRow.bt) > 0, `${tag} form email row keeps hairline top divider`)
        assert.equal(geom.codeRow.pt, '14px', `${tag} form code row preserves 14px card padding`)
        assert.equal(geom.codeRow.bb, '0px', `${tag} form code row has no stray 1px bottom line`)
        assert.ok(parseFloat(geom.codeRow.bt) > 0, `${tag} form code row keeps hairline top divider`)
        assert.ok(parseFloat(geom.qr.bt) > 0, `${tag} QR block uses hairline top divider`)
        assert.equal(geom.qr.bb, '0px', `${tag} QR block removes bottom border`)
        assert.equal(geom.qrFrame.br, '12px', `${tag} QR frame uses --dsw-radius-md`)
        assert.equal(geom.qrFrame.ov, 'hidden', `${tag} QR frame clips rounded corners to prevent dark-mode white corners`)
        assert.deepEqual(geom.refresh, { w: 28, h: 28 }, `${tag} refresh button aligned to 28x28`)
        assert.notEqual(geom.danger.bg, geom.outline.bg, `${tag} danger button keeps danger tint over generic outline rule`)
        assert.notEqual(geom.danger.stroke, geom.outline.stroke, `${tag} danger button keeps danger stroke over generic outline rule`)
        assert.notEqual(geom.seg.track, geom.seg.ind, `${tag} SegmentedControl track vs active indicator stay distinct`)
        assert.equal(geom.notes.br, '12px', `${tag} update notes uses --dsw-radius-md`)
        assert.equal(geom.notes.pl, '12px', `${tag} update notes has horizontal padding`)
        assert.equal(geom.devIcon.br, '12px', `${tag} device icon uses --dsw-radius-md`)
        assert.notEqual(geom.devIcon.shadow, 'none', `${tag} device icon keeps hairline inset ring`)
        assert.ok(parseCssColor(geom.legacyInput.bg).a < 0.90, `${tag} legacy .kode-account-input uses frosted glass fill (got ${geom.legacyInput.bg})`)

        // Real rendered PNG pixel contrast measurement (background only so glyphs never skew sampling)
        await ev(`document.documentElement.classList.add('__measure-bg-only')`)
        await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
        const bgPng = decodePngPixels(await shotBuf())
        await ev(`document.documentElement.classList.remove('__measure-bg-only')`)

        report[tag] = {}
        for (const [stateName, ids] of Object.entries(stateTargets)) {
          let minRatio = Infinity
          let worstId = ''
          for (const id of ids) {
            const { fg, rect } = geom.texts[id]
            assert.ok(rect.width > 0 && rect.height > 0 && rect.bottom <= 960, `${tag} ${id} is visible in viewport`)
            const sx = rect.left + Math.min(rect.width / 2, 16)
            const sy = rect.top + rect.height / 2
            const px = samplePngPixel(bgPng, sx, sy)
            const realRatio = wcagContrast(parseCssColor(fg), px)
            if (realRatio < minRatio) { minRatio = realRatio; worstId = id }
            assert.ok(
              realRatio >= 4.5,
              `${tag} [${stateName}] ${id}: real PNG contrast >= 4.5:1 over ${worstHex} (got ${realRatio}, fg=${fg}, sampledBg=rgb(${px.r},${px.g},${px.b}))`,
            )
          }
          report[tag][stateName] = { min: minRatio, worstId }
        }
      }
    }
    t.diagnostic(JSON.stringify(report))
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
