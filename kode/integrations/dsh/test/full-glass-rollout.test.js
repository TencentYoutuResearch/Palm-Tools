import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'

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

function decodePngScanlineVariance(buf, x0, x1, y) {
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
  const prev = new Uint8Array(stride)
  const cur = new Uint8Array(stride)
  for (let row = 0; row <= Math.min(y, h - 1); row++) {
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
    prev.set(cur)
  }
  const reds = []
  for (let px = Math.max(0, x0); px <= Math.min(w - 1, x1); px++) reds.push(cur[px * bpp])
  const mean = reds.reduce((s, v) => s + v, 0) / Math.max(1, reds.length)
  return reds.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, reds.length)
}

test('glass-backdrop Portal MutationObserver tracks ~22 L1 overlap surfaces without subtree:true or rAF/scroll loops and disposes cleanly', () => {
  const src = readFileSync(new URL('../src/glass-backdrop.js', import.meta.url), 'utf8')
  for (const sel of [
    'div[data-menu-material]',
    '.kode-subagents-pill',
    '.kode-subagents-panel',
    'button[class$="_toBottom"]',
    '.kode-pa-to-bottom',
    '.kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"]',
    '.kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]',
    '.kode-goal-panel',
    '.kode-preview .kode-preview-glass',
    '.kode-bot-settings-topbar',
    '[role="tooltip"][class$="_preview"]',
    'button[class*="_arrowLeft"]',
    'button[class*="_arrowRight"]',
    '.kode-image-viewer-close',
    '.kode-image-viewer-toolbar',
    '.kode-bot-popover',
    '.kode-voice-capsule',
    '.kode-notch-cli-popover',
    '.kode-scope-popover',
    '.kode-del-floating-popover',
    '.kode-digest-popover',
    '.kode-memory-git-popover',
    '.kode-memory-more-menu',
    '.kode-memory-ref-preview',
    '.kode-pa-mention-popover',
    '.kode-pa-readonly-dialog',
    '.kode-memory-batch-bar.is-floating',
    '.kode-audit-select-bar',
    '.kode-settings-panel',
    '[role="dialog"][class$="_dialog"]',
    '.kode-activity-drawer',
    '.kode-unified-detail',
    '.kode-partner-pa-popover',
    '.kode-inbox-drawer',
    '[data-approval-key] > [class*="_card"]',
    '[data-plan-review-key] > [class*="_card"]',
    '[data-question-key] > [class*="_card"]',
    'aside[data-front][class*="_card"]',
  ]) {
    assert.ok(src.includes(sel), `DYNAMIC_PANEL_SELECTORS must include ${sel}`)
  }
  const gbCheck = createGlassBackdrop()
  assert.equal(gbCheck.DEFAULT_BLUR_PX, 10, 'Option B unified blur parameter is 10px')
  assert.equal(gbCheck.DEFAULT_SATURATE_PCT, 115, 'Option B unified saturate parameter is 115%')
  for (const included of [
    '[data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]) > [class$="_sidebarCol"]',
    '.kode-pg-island.kode-pg-left',
    '.kode-pg-tools',
    '[data-composer-seat] [data-composer-card]',
    '.kode-remote-composer-card',
    '.kode-pa-composer-shell',
    'aside[data-session-panel]',
    '[data-chat-aside] [data-session-panel]',
    '.kode-subagents-panel',
    '.kode-subagents-pill',
  ]) {
    assert.ok(gbCheck.DYNAMIC_PANEL_SELECTORS.includes(included), `Scheme 2 DYNAMIC_PANEL_SELECTORS must track ${included}`)
  }
  for (const excluded of [
    '.kode-bot-settings[data-partner-workbench="b"]',
    '.kode-import-dialog',
  ]) {
    assert.ok(!gbCheck.DYNAMIC_PANEL_SELECTORS.includes(excluded), `DYNAMIC_PANEL_SELECTORS must NEVER track ${excluded}`)
  }
  const srcNoComments = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
  assert.doesNotMatch(srcNoComments, /addEventListener\(['"]scroll['"]/, 'zero scroll polling listeners')
  assert.doesNotMatch(srcNoComments, /setInterval\(/, 'zero interval polling loops')
  assert.doesNotMatch(srcNoComments, /requestVideoFrameCallback/, 'zero per-frame video capture callbacks')

  const obsLog = []
  let portalCallback = null
  let syncCalls = 0
  const bodyEl = {
    nodeType: 1,
    tagName: 'BODY',
    style: { setProperty() {}, removeProperty() {} },
    setAttribute() {},
    removeAttribute() {},
    getAttribute() { return null },
  }
  const fakeDoc = {
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    body: bodyEl,
    querySelectorAll() { syncCalls++; return [] },
    querySelector() { return null },
  }
  class FakeMutationObserver {
    constructor(cb) { this.cb = cb }
    observe(target, opts) {
      obsLog.push({ target, opts, disconnected: false, inst: this })
      if (target === bodyEl) portalCallback = this.cb
    }
    disconnect() {
      const rec = obsLog.find(r => r.inst === this)
      if (rec) rec.disconnected = true
    }
  }
  class FakeResizeObserver {
    observe() {}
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
  const gb = createGlassBackdrop({
    document: fakeDoc,
    window: fakeWin,
  })
  const ctrl = gb.createController({ root: { querySelector: () => null, querySelectorAll: () => [] } })
  ctrl.installObservers(() => ({ video: null, posterUrl: null }))

  const bodyObs = obsLog.find(r => r.target === bodyEl)
  assert.ok(bodyObs, 'installs lightweight portalObserver on document.body')
  assert.equal(bodyObs.opts.childList, true)
  assert.equal(Boolean(bodyObs.opts.subtree), false, 'portalObserver MUST NOT use subtree:true on document.body')

  // Typing inside [contenteditable="true"] or streaming inside [data-chat-flow] MUST be ignored
  const beforeNoise = syncCalls
  const editableNode = { nodeType: 1, closest: sel => sel.includes('contenteditable') ? {} : null, matches: () => false, querySelector: () => null }
  const chatFlowNode = { nodeType: 1, closest: sel => sel.includes('data-chat-flow') ? {} : null, matches: () => false, querySelector: () => null }
  portalCallback([
    { type: 'childList', target: editableNode, addedNodes: [editableNode], removedNodes: [] },
    { type: 'childList', target: chatFlowNode, addedNodes: [chatFlowNode], removedNodes: [] },
  ])
  assert.equal(syncCalls, beforeNoise, 'ignores mutations inside contenteditable or data-chat-flow')

  // Mounting a transient menu portal triggers a single sync
  const menuPortal = { nodeType: 1, closest: () => null, matches: sel => sel.includes('div[data-menu-material]'), querySelector: () => null }
  portalCallback([{ type: 'childList', target: bodyEl, addedNodes: [menuPortal], removedNodes: [] }])
  assert.ok(syncCalls > beforeNoise, 'syncs when a transient div[data-menu-material] portal mounts')

  ctrl.dispose()
  assert.ok(obsLog.every(r => r.disconnected), 'dispose disconnects all MutationObservers cleanly')
})

test('Headless Chrome: Full Three-Tier Glass Rollout — Backdrop Root fixes, 22-surface snapshot, subagents polish, 4-tier Settings ladder, L2 controls, 20 GPU leaks zeroed & a11y', { skip: !CHROME_PATH }, async () => {
  const built = await readAgentClientSource()
  const css = [
    extractTemplateLiteralAt(built, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(built, '.kode-bot-settings-topbar{'),
    extractTemplateLiteralAt(built, '--pa-canvas: var(--dsw-alias-bg-base'),
    extractTemplateLiteralAt(built, '.kode-pa-evo-card {'),
    extractTemplateLiteralAt(built, '.kode-inbox-drawer .drawer-c-top'),
    extractTemplateLiteralAt(built, '.kode-setup .mac-window'),
    extractTemplateLiteralAt(built, '.kode-audit-select-bar{'),
    extractTemplateLiteralAt(built, '.kode-activity-drawer{'),
  ].join('\n')

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,820'],
    prefix: 'kode-full-glass-rollout-',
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
    let nextId = 1
    const pending = new Map()
    ws.addEventListener('message', e => {
      const m = JSON.parse(String(e.data))
      if (!m.id || !pending.has(m.id)) return
      const { resolve, reject } = pending.get(m.id)
      pending.delete(m.id)
      if (m.error) reject(new Error(m.error.message))
      else resolve(m.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const ev = async expression => {
      const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails))
      return r.result.value
    }
    const shotBuf = async () => Buffer.from((await cdp('Page.captureScreenshot', { format: 'png' })).data, 'base64')
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false })

    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos" data-platform="darwin"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; width: 1280px; height: 820px; overflow: hidden; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
      :root, body {
        --dsw-alias-bg-base: rgb(245, 246, 250);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-layer-2: rgb(250, 252, 255);
        --dsw-alias-bg-module-platform: rgb(236, 239, 244);
        --dsw-specific-sidebar-fill: rgb(243, 244, 246);
        --dsw-specific-input-major: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(82, 87, 94);
        --dsw-alias-border-l1: rgba(15, 23, 42, .12);
        --dsw-alias-border-l2: rgba(15, 23, 42, .12);
        --dsw-alias-border-l3: rgba(15, 23, 42, .14);
        --dsw-radius-lg: 12px;
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(20, 22, 28);
        --dsw-alias-bg-layer-1: rgb(32, 36, 46);
        --dsw-alias-bg-layer-2: rgb(22, 26, 36);
        --dsw-alias-bg-module-platform: rgb(36, 40, 51);
        --dsw-specific-sidebar-fill: rgb(24, 26, 34);
        --dsw-specific-input-major: rgb(32, 36, 46);
        --dsw-alias-label-primary: rgb(238, 242, 250);
        --dsw-alias-label-secondary: rgb(163, 169, 181);
        --dsw-alias-border-l1: rgba(255, 255, 255, .14);
        --dsw-alias-border-l2: rgba(255, 255, 255, .14);
        --dsw-alias-border-l3: rgba(255, 255, 255, .18);
      }
      /* Simulate upstream MenuSurface, DropOverlay, dockkit, SessionDropZone, DesktopOnboarding & Modal */
      .MenuSurface_surface { position: relative; isolation: isolate; }
      .MenuSurface_material { position: absolute; inset: 0; z-index: -1; border-radius: inherit; pointer-events: none; background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); }
      .DropOverlay_mask { backdrop-filter: blur(4px); }
      .dockkit_dockScrim { backdrop-filter: blur(4px); }
      .SessionDropZone_card { backdrop-filter: blur(8px); }
      .DesktopOnboarding_card { backdrop-filter: blur(16px); }
      .Modal_mask { position: fixed; inset: 0; backdrop-filter: var(--dsw-mask-blur); }
      .Modal_dialog { position: fixed; top: 80px; left: 720px; width: 280px; height: 140px; }
      ._q_panel { position: relative; isolation: isolate; }
      ._q_panel::before { content: ""; position: absolute; inset: 0; z-index: -1; background: rgba(252,253,254,.70); backdrop-filter: var(--dsw-menu-backdrop-filter); }
      body[data-ds-dark-theme] ._q_panel::before { background: rgba(48,49,54,.64); }
      #wall-src { position: fixed; inset: 0; width: 1280px; height: 820px; z-index: 0; }
      #conv { background: repeating-linear-gradient(90deg, #ff0066 0px, #ff0066 6px, #00ffff 6px, #00ffff 12px) !important; }
      [data-slot="root"] { position: relative; z-index: 1; width: 1280px; height: 820px; display: flex; }
      [data-slot="sidebar"] { width: 240px; padding: 16px; }
      .Sidebar_root { display: flex; flex-direction: column; gap: 10px; }
      .Sidebar_newSession { width: 180px; height: 34px; border-radius: 10px; }
      [data-conversation-content] { position: relative; flex: 1; height: 820px; }
      [data-composer-seat] { position: absolute; left: 80px; bottom: 40px; width: 420px; }
      [data-composer-card] { position: relative; width: 420px; height: 110px; border-radius: 16px; padding: 12px; }
      [data-composer-overlay] { position: absolute; left: 0; bottom: 120px; width: 220px; height: 120px; z-index: 10; }
      #upward-menu { width: 220px; height: 120px; padding: 8px; }
      #primary-menu { position: fixed; top: 40px; left: 320px; width: 180px; height: 110px; z-index: 20; padding: 8px; }
      #secondary-submenu { position: fixed; top: 60px; left: 508px; width: 180px; height: 110px; z-index: 21; padding: 8px; }
      .EvIC1a_toBottom { position: fixed; top: 560px; left: 540px; width: 34px; height: 34px; border-radius: 50%; }
      .kode-pa-to-bottom { position: fixed; top: 560px; left: 590px; }
      #sa-panel-wrap { position: fixed; top: 200px; left: 320px; width: 260px; height: 110px; }
      #sa-panel { position: relative; width: 260px; height: 110px; border-radius: 16px; overflow: hidden; }
      #sa-pill-wrap { position: fixed; top: 320px; left: 320px; }
      #settings-layer { position: fixed; top: 260px; left: 720px; width: 480px; height: 260px; z-index: 30; display: none; }
      #settings-layer.is-shown { display: block; }
      .kode-settings-mask { position: fixed; inset: 0; }
      .kode-settings-panel { position: fixed; top: 260px; left: 720px; width: 480px; height: 260px; display: flex; border-radius: 16px; overflow: hidden; }
      .kode-settings-rail { width: 140px; padding: 12px; }
      .kode-settings-card { flex: 1; margin: 12px; padding: 12px; border-radius: 12px; }
      ${css}
    </style></head><body>
      <canvas id="wall-src" width="1280" height="820" style="display:none"></canvas>
      <div id="stripe-bg"></div>
      <div data-slot="root">
        <div data-slot="sidebar">
          <div class="Sidebar_root">
            <button id="new-session-btn" class="Sidebar_newSession">+ 新会话</button>
            <div class="kode-account-launcher" data-collapsed="false">
              <div class="kode-account-quick-actions">
                <button class="kode-account-icon-btn"><span id="badge-expanded" class="kode-account-icon-badge">16</span></button>
              </div>
            </div>
            <div class="kode-account-launcher" data-collapsed="true">
              <div class="kode-account-quick-actions">
                <button class="kode-account-icon-btn"><span id="badge-collapsed" class="kode-account-icon-badge">16</span></button>
              </div>
            </div>
          </div>
        </div>
        <div id="conv" data-conversation-content="" data-kode-scene="">
          <div id="msg-actions" data-clock="start"><button>复制</button></div>
          <div class="kode-pa-chat-panel" data-kode-scene="">
            <div class="kode-pa-page" id="pa-page">
              <div id="pa-section" class="kode-pa-section">PA Section</div>
              <div id="pa-evo" class="kode-pa-evo-card">PA Evo</div>
              <div id="pa-action" class="kode-pa-action-card">PA Action</div>
              <div id="pa-sys" class="kode-pa-sys-capsule">PA Sys</div>
              <div id="pa-msg-actions" class="kode-pa-msg-actions">PA Actions</div>
              <div id="pa-queue" class="kode-pa-queue-dock">Queue</div>
              <div id="pa-composer" class="kode-pa-composer-shell"><textarea id="pa-textarea" class="kode-pa-textarea" aria-label="PA input"></textarea><button id="pa-add" class="kode-pa-add">+</button></div>
            </div>
          </div>
          <div id="sa-panel-wrap">
            <div id="sa-panel" class="kode-subagents-panel">
              <div id="sa-head" class="kode-subagents-panel-head"><span>子会话 (7)</span></div>
            </div>
          </div>
          <div id="sa-pill-wrap">
            <button id="sa-pill" class="kode-subagents-pill">
              <span class="kode-subagents-stack">
                <span id="sa-fallback" class="kode-subagents-stack-fallback">K</span>
                <span id="sa-overflow" class="kode-subagents-stack-overflow">+4</span>
              </span>
            </button>
          </div>
          <button id="to-bottom" class="EvIC1a_toBottom" aria-label="回到底部">↓</button>
          <button id="pa-to-bottom" class="kode-pa-to-bottom" aria-label="回到底部">↓</button>
          <div id="a-class-inline-probes" style="position:relative;display:flex;gap:4px">
            <details id="inline-msg" class="kode-internal-message"><summary>内部消息</summary></details>
            <section id="inline-relay" class="kode-relay">通信卡</section>
            <div id="inline-receipt" class="kode-dispatch-receipt">已发送</div>
            <span id="inline-chip" class="kode-attachment-chip">spec.md</span>
            <span id="inline-mem-ref" class="kode-memory-ref-notice">记忆引用</span>
            <section id="inline-perm" class="kode-permission-card"><strong>审批</strong></section>
          </div>
          <div data-composer-seat="">
            <div data-queue-dock=""><div id="queue-dock-panel" class="_q_panel"><span>排队中 1 条</span></div></div>
            <div id="composer-card" data-composer-card="">
              <button id="composer-add" class="InputBar_add">+</button>
              <div data-composer-overlay="">
                <div id="upward-menu" class="MenuSurface_surface" data-menu-material="translucent">
                  <div id="upward-menu-mat" class="MenuSurface_material" aria-hidden="true"></div>
                  <div>上传文件</div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Nested Primary & Secondary MenuSurface -->
      <div id="primary-menu" class="MenuSurface_surface" data-menu-material="translucent">
        <div id="primary-menu-mat" class="MenuSurface_material" aria-hidden="true"></div>
        <div>更多</div>
        <div id="secondary-submenu" class="MenuSurface_surface" data-menu-material="translucent">
          <div id="secondary-submenu-mat" class="MenuSurface_material" aria-hidden="true"></div>
          <div>子菜单项</div>
        </div>
      </div>

      <!-- Settings 4-tier ladder + L3 exemptions -->
      <div id="settings-layer">
        <div id="settings-mask" class="kode-settings-mask"></div>
        <div id="settings-panel" class="kode-settings-panel">
          <div id="settings-rail" class="kode-settings-rail">导航</div>
          <div id="settings-card" class="kode-settings-card">
            <div class="kode-pairing-qr"><img id="qr-img" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width="32" height="32"></div>
            <pre id="settings-pre">echo ok</pre>
          </div>
        </div>
      </div>

      <!-- Generic Modal, Activity, Inbox, Onboarding, and 4 upstream hardcoded blur leak probes -->
      <div id="leak-probes" style="position:fixed;top:0;left:0;width:1px;height:1px;overflow:hidden">
        <div role="presentation"><div id="modal-mask" class="Modal_mask"></div><div id="modal-dialog" role="dialog" class="Modal_dialog">Dialog</div></div>
        <div id="activity-scrim" class="kode-activity-scrim"></div>
        <div id="activity-drawer" class="kode-activity-drawer"></div>
        <div id="unified-detail" class="kode-unified-detail"></div>
        <div id="partner-pa-pop" class="kode-partner-pa-popover"></div>
        <div id="inbox-drawer" class="kode-inbox-drawer"><div id="inbox-top" class="drawer-c-top">Inbox</div></div>
        <div id="pa-ro-scrim" class="kode-pa-readonly-scrim"><div id="pa-ro-dialog" class="kode-pa-readonly-dialog">RO</div></div>
        <div class="kode-setup"><div id="setup-win" class="mac-window">Setup</div></div>
        <div id="audit-bar" class="kode-audit-select-bar">Audit</div>
        <div id="drop-mask" role="status" class="DropOverlay_mask"></div>
        <div data-dockkit-surface=""><div id="dock-scrim" class="dockkit_dockScrim"></div></div>
        <div data-session-drop-zone=""><div id="drop-card" class="SessionDropZone_card"></div></div>
        <div data-desktop-onboarding=""><div id="onboard-card" class="DesktopOnboarding_card"></div></div>
        <div data-approval-key="a1"><div id="approval-card" class="Approval_card"><pre id="approval-pre">rm -rf</pre></div></div>
        <div id="dockkit-float" data-dockkit-float="">Float Pane</div>
      </div>

      <script>
        const createGlassBackdrop = ${createGlassBackdrop.toString()};
        const wall = document.getElementById('wall-src');
        const wctx = wall.getContext('2d');
        wctx.fillStyle = '#e11d88'; wctx.fillRect(0, 0, 640, 820);
        wctx.fillStyle = '#06b6d4'; wctx.fillRect(640, 0, 640, 820);
        const gb = createGlassBackdrop();
        window.__ctrl = gb.createController({ root: document.getElementById('conv') });
        window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
        window.__capture = () => window.__ctrl.captureFromSource(wall);
      </script>
    </body></html>`

    await cdp('Page.navigate', { url: `data:text/html;charset=utf-8,${encodeURIComponent(html)}` })
    await new Promise(r => setTimeout(r, 120))

    // 1. Static mode: verify BOTH Backdrop Root fixes with real pixel blur variance!
    for (const theme of ['light', 'dark']) {
      await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        document.getElementById('conv').removeAttribute('data-kode-scene-motion');
        document.getElementById('settings-layer').classList.remove('is-shown');
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
      })()`)
      await new Promise(r => setTimeout(r, 60))

      const st = await ev(`(() => {
        const g = (id, pseudo) => {
          const el = document.getElementById(id);
          const cs = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
          return { bg: cs.backgroundColor, blur: cs.backdropFilter, border: cs.borderTopWidth, ml: cs.marginLeft, shadow: cs.boxShadow, color: cs.color, rect: el.getBoundingClientRect().toJSON() };
        };
        return {
          composerHost: g('composer-card'),
          composerBefore: g('composer-card', '::before'),
          upwardHost: g('upward-menu'),
          upwardMat: g('upward-menu-mat'),
          primaryHost: g('primary-menu'),
          primaryMat: g('primary-menu-mat'),
          secondaryHost: g('secondary-submenu'),
          secondaryMat: g('secondary-submenu-mat'),
          saPanel: g('sa-panel'),
          saPill: g('sa-pill'),
          saHead: g('sa-head'),
          saOverflow: g('sa-overflow'),
          saFallback: g('sa-fallback'),
          toBottom: g('to-bottom'),
          paToBottom: g('pa-to-bottom'),
          newSession: g('new-session-btn'),
          composerAdd: g('composer-add'),
          paAdd: g('pa-add'),
          msgActions: g('msg-actions'),
          paMsgActions: g('pa-msg-actions'),
          queueDockBefore: g('queue-dock-panel', '::before'),
          paQueue: g('pa-queue'),
          paSection: g('pa-section'),
          paEvo: g('pa-evo'),
          paAction: g('pa-action'),
          paSys: g('pa-sys'),
          inlineMsg: g('inline-msg'),
          inlineRelay: g('inline-relay'),
          inlineReceipt: g('inline-receipt'),
          inlineChip: g('inline-chip'),
          inlineMemRef: g('inline-mem-ref'),
          inlinePerm: g('inline-perm'),
        };
      })()`)

      // Backdrop Root Fix #1 & #2: composer uses Scheme 2 stepped tint (.70 light / .64 dark); upward/primary/secondary menus apply blur(28px) on .material when no snapshot is active
      assert.equal(st.composerHost.blur, 'none', `${theme} static: [data-composer-card] host has backdrop-filter:none`)
      assert.equal(st.composerBefore.blur, 'none', `${theme} static: [data-composer-card]::before uses Scheme 2 zero-blur tint`)
      const expectedComposerStatic = theme === 'dark' ? 0.58 : 0.62
      assert.ok(Math.abs(parseCssColor(st.composerBefore.bg).a - expectedComposerStatic) <= 0.02, `${theme} static: [data-composer-card]::before alpha=${expectedComposerStatic} (got ${st.composerBefore.bg})`)
      assert.equal(st.upwardHost.blur, 'none', `${theme} static: upward menu host avoids Backdrop Root`)
      assert.match(st.upwardMat.blur, /blur\(28px\)/, `${theme} static: upward menu .material applies blur(28px)`)
      assert.equal(st.primaryHost.blur, 'none', `${theme} static: primary menu host avoids Backdrop Root`)
      assert.match(st.primaryMat.blur, /blur\(28px\)/, `${theme} static: primary menu .material applies blur(28px)`)
      assert.equal(st.secondaryHost.blur, 'none', `${theme} static: secondary submenu host avoids Backdrop Root`)
      assert.match(st.secondaryMat.blur, /blur\(28px\)/, `${theme} static: secondary submenu .material applies blur(28px)`)

      // Real pixel blur variance check over 6px stripes!
      const png = await shotBuf()
      const rawVar = decodePngScanlineVariance(png, 800, 960, 600)
      const upwardVar = decodePngScanlineVariance(png, Math.round(st.upwardHost.rect.left + 25), Math.round(st.upwardHost.rect.right - 25), Math.round(st.upwardHost.rect.top + 60))
      const primaryVar = decodePngScanlineVariance(png, Math.round(st.primaryHost.rect.left + 25), Math.round(st.primaryHost.rect.right - 25), Math.round(st.primaryHost.rect.top + 55))
      const secondaryVar = decodePngScanlineVariance(png, Math.round(st.secondaryHost.rect.left + 25), Math.round(st.secondaryHost.rect.right - 25), Math.round(st.secondaryHost.rect.top + 55))
      assert.ok(rawVar >= 1000, `${theme}: raw 6px stripes have high variance (${rawVar})`)
      assert.ok(upwardVar <= 25 && upwardVar < rawVar * 0.05, `${theme}: upward composer menu genuinely blurs stripes (raw=${rawVar}, blurred=${upwardVar})`)
      assert.ok(primaryVar <= 25 && primaryVar < rawVar * 0.05, `${theme}: primary menu genuinely blurs stripes (raw=${rawVar}, blurred=${primaryVar})`)
      assert.ok(secondaryVar <= 25 && secondaryVar < rawVar * 0.05, `${theme}: nested secondary submenu genuinely blurs stripes without parent clipping (raw=${rawVar}, blurred=${secondaryVar})`)

      // Subagents polish (Scheme 2 safe no-poster fallback .96 light/dark with zero GPU blur)
      assert.equal(st.saPanel.blur, 'none', `${theme} static: .kode-subagents-panel uses zero backdrop-filter`)
      assert.equal(st.saPill.blur, 'none', `${theme} static: .kode-subagents-pill uses zero backdrop-filter`)
      assert.ok(Math.abs(parseCssColor(st.saPanel.bg).a - 0.96) <= 0.02, `${theme} static (no poster): .kode-subagents-panel uses 0.96 safe fallback (got ${st.saPanel.bg})`)
      assert.ok(Math.abs(parseCssColor(st.saPill.bg).a - 0.96) <= 0.02, `${theme} static (no poster): .kode-subagents-pill uses 0.96 safe fallback (got ${st.saPill.bg})`)
      assert.equal(st.saHead.blur, 'none', `${theme}: .kode-subagents-panel-head has zero duplicate blur`)
      const headAlpha = parseCssColor(st.saHead.bg).a
      assert.ok(headAlpha <= (theme === 'dark' ? 0.06 : 0.20), `${theme}: .kode-subagents-panel-head is light translucent L2 (got ${st.saHead.bg})`)
      assert.equal(st.saOverflow.blur, 'none', `${theme}: +N overflow badge has no own blur`)
      assert.equal(st.saOverflow.ml, '-4px', `${theme}: +N overflow badge uses -4px margin-left`)
      assert.equal(st.saOverflow.shadow, 'none', `${theme}: +N overflow badge removes double solid seam ring`)
      assert.ok(parseCssColor(st.saOverflow.bg).a <= 0.20, `${theme}: +N overflow badge uses L2 translucent fill (got ${st.saOverflow.bg})`)
      assert.ok(parseCssColor(st.saFallback.bg).a <= 0.20, `${theme}: stack fallback uses L2 translucent fill (got ${st.saFallback.bg})`)

      // .toBottom & .kode-pa-to-bottom L1 round glass button
      assert.match(st.toBottom.blur, /blur\(20px\)/, `${theme} static: .toBottom applies blur(20px)`)
      assert.match(st.paToBottom.blur, /blur\(20px\)/, `${theme} static: .kode-pa-to-bottom applies blur(20px)`)

      // L2 In-flow controls, inline chat cards & PA cards keep zero GPU blur across static & motion scenes
      for (const [key, val] of Object.entries({
        newSession: st.newSession, composerAdd: st.composerAdd, paAdd: st.paAdd,
        msgActions: st.msgActions, paMsgActions: st.paMsgActions,
        paSection: st.paSection, paEvo: st.paEvo, paAction: st.paAction, paSys: st.paSys,
        inlineMsg: st.inlineMsg, inlineRelay: st.inlineRelay, inlineReceipt: st.inlineReceipt,
        inlineChip: st.inlineChip, inlineMemRef: st.inlineMemRef, inlinePerm: st.inlinePerm,
      })) {
        assert.equal(val.blur, 'none', `${theme} static L2 ${key}: must have zero backdrop-filter`)
      }
      const expInlineRelayA = theme === 'dark' ? 0.80 : 0.84
      const expInlineChipA = theme === 'dark' ? 0.78 : 0.82
      const expInlinePermA = theme === 'dark' ? 0.84 : 0.88
      assert.ok(Math.abs(parseCssColor(st.inlineMsg.bg).a - expInlineRelayA) <= 0.02, `${theme} static: .kode-internal-message soft mist alpha=${expInlineRelayA} (got ${st.inlineMsg.bg})`)
      assert.ok(Math.abs(parseCssColor(st.inlineRelay.bg).a - expInlineRelayA) <= 0.02, `${theme} static: .kode-relay soft mist alpha=${expInlineRelayA} (got ${st.inlineRelay.bg})`)
      assert.ok(Math.abs(parseCssColor(st.inlineReceipt.bg).a - expInlineChipA) <= 0.02, `${theme} static: .kode-dispatch-receipt soft mist alpha=${expInlineChipA} (got ${st.inlineReceipt.bg})`)
      assert.ok(Math.abs(parseCssColor(st.inlineChip.bg).a - expInlineChipA) <= 0.02, `${theme} static: .kode-attachment-chip soft mist alpha=${expInlineChipA} (got ${st.inlineChip.bg})`)
      assert.ok(Math.abs(parseCssColor(st.inlineMemRef.bg).a - expInlineChipA) <= 0.02, `${theme} static: .kode-memory-ref-notice soft mist alpha=${expInlineChipA} (got ${st.inlineMemRef.bg})`)
      assert.ok(Math.abs(parseCssColor(st.inlinePerm.bg).a - expInlinePermA) <= 0.02, `${theme} static: .kode-permission-card soft mist alpha=${expInlinePermA} (got ${st.inlinePerm.bg})`)
      // Message time/action bars stay cleanly transparent (no 999px pill backing)
      assert.equal(parseCssColor(st.msgActions.bg).a, 0, `${theme} static: [data-clock] action bar stays transparent (got ${st.msgActions.bg})`)
      assert.equal(parseCssColor(st.paMsgActions.bg).a, 0, `${theme} static: .kode-pa-msg-actions stays transparent (got ${st.paMsgActions.bg})`)
      assert.equal(st.msgActions.shadow, 'none', `${theme} static: [data-clock] action bar has no pill box-shadow`)
      assert.equal(st.paMsgActions.shadow, 'none', `${theme} static: .kode-pa-msg-actions has no pill box-shadow`)

      // QueueDock uses Option B zero-blur high-readability soft mist (0.94 light / 0.92 dark); PA queue dock stays in pa-styles.js (0.88 / 0.86, blur 20px)
      const expectedQueueDockStatic = theme === 'dark' ? 0.92 : 0.94
      const expectedPaQueueStatic = theme === 'dark' ? 0.86 : 0.88
      assert.ok(Math.abs(parseCssColor(st.queueDockBefore.bg).a - expectedQueueDockStatic) <= 0.02, `${theme} static: [data-queue-dock] panel alpha=${expectedQueueDockStatic} (got ${st.queueDockBefore.bg})`)
      assert.equal(st.queueDockBefore.blur, 'none', `${theme} static: [data-queue-dock] panel uses zero live GPU blur`)
      assert.ok(Math.abs(parseCssColor(st.paQueue.bg).a - expectedPaQueueStatic) <= 0.02, `${theme} static: .kode-pa-queue-dock alpha=${expectedPaQueueStatic} (got ${st.paQueue.bg})`)
      assert.match(st.paQueue.blur, /blur\(20px\)/, `${theme} static: .kode-pa-queue-dock applies blur(20px)`)
      assert.ok(parseCssColor(st.newSession.bg).a > 0 && parseCssColor(st.newSession.bg).a < 0.7, `${theme}: + 新会话 uses L2 translucent surface (got ${st.newSession.bg})`)

      // PA scene composer shell retains visible keyboard focus ring (:focus-within, WCAG 2.4.7) layered over glass shadow
      const paFocusStatic = await ev(`(() => {
        const ta = document.getElementById('pa-textarea');
        const shell = document.getElementById('pa-composer');
        ta.blur();
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const unfocused = getComputedStyle(shell).boxShadow;
        ta.focus();
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const focused = getComputedStyle(shell).boxShadow;
        ta.blur();
        return { unfocused, focused };
      })()`)
      assert.notEqual(paFocusStatic.focused, paFocusStatic.unfocused, `${theme} static: PA composer shell box-shadow changes on :focus-within`)
      assert.match(paFocusStatic.focused, /0px 0px 0px 1\.5px/, `${theme} static: PA composer shell preserves 1.5px visible focus ring (got ${paFocusStatic.focused})`)
      assert.match(paFocusStatic.focused, theme === 'dark' ? /0px 10px 28px/ : /0px 10px 24px/, `${theme} static: PA composer shell keeps light elevation shadow alongside focus ring (got ${paFocusStatic.focused})`)

      // Notification badge Plan 1: neutral soft-mist micro-badge (11px/8px expanded, 12px/8.5px collapsed, zero vivid red)
      const badges = await ev(`(() => {
        const rd = id => {
          const cs = getComputedStyle(document.getElementById(id));
          return { bg: cs.backgroundColor, color: cs.color, h: cs.height, fs: cs.fontSize, bw: cs.borderTopWidth };
        };
        return { exp: rd('badge-expanded'), col: rd('badge-collapsed') };
      })()`)
      assert.equal(badges.exp.h, '11px', `${theme}: expanded badge height is 11px`)
      assert.equal(badges.exp.fs, '8px', `${theme}: expanded badge font-size is 8px`)
      assert.equal(badges.col.h, '12px', `${theme}: collapsed badge height is 12px`)
      assert.equal(badges.col.fs, '8.5px', `${theme}: collapsed badge font-size is 8.5px`)
      const badgeBg = parseCssColor(badges.exp.bg)
      assert.ok(badgeBg.a > 0.08 && badgeBg.a < 0.22, `${theme}: badge uses L2 neutral soft-mist alpha (got ${badges.exp.bg})`)
      assert.ok(Math.abs(badgeBg.r - badgeBg.b) < 35, `${theme}: badge is neutral (not vivid red, got ${badges.exp.bg})`)

      // Settings 4-tier glass ladder + L3 exemptions
      await ev(`document.getElementById('settings-layer').classList.add('is-shown')`)
      await new Promise(r => setTimeout(r, 40))
      const modal = await ev(`(() => {
        const g = id => { const cs = getComputedStyle(document.getElementById(id)); return { bg: cs.backgroundColor, blur: cs.backdropFilter }; };
        return {
          mask: g('settings-mask'), panel: g('settings-panel'), rail: g('settings-rail'), card: g('settings-card'),
          qr: g('qr-img'), pre: g('settings-pre'), approvalPre: g('approval-pre'),
        };
      })()`)
      assert.equal(modal.mask.blur, 'blur(8px)', `${theme} static: settings mask uses blur(8px)`)
      assert.match(modal.panel.blur, /blur\(28px\)/, `${theme} static: settings panel uses blur(28px)`)
      assert.equal(modal.card.blur, 'none', `${theme} static: settings inner card has zero blur`)
      const exp = theme === 'dark'
        ? { mask: 0.52, panel: 0.80, rail: 0.46, card: 0.06 }
        : { mask: 0.28, panel: 0.84, rail: 0.52, card: 0.68 }
      assert.ok(Math.abs(parseCssColor(modal.mask.bg).a - exp.mask) <= 0.02, `${theme} mask alpha ~${exp.mask} (got ${modal.mask.bg})`)
      assert.ok(Math.abs(parseCssColor(modal.panel.bg).a - exp.panel) <= 0.02, `${theme} panel alpha ~${exp.panel} (got ${modal.panel.bg})`)
      assert.ok(Math.abs(parseCssColor(modal.rail.bg).a - exp.rail) <= 0.02, `${theme} rail alpha ~${exp.rail} (got ${modal.rail.bg})`)
      assert.ok(Math.abs(parseCssColor(modal.card.bg).a - exp.card) <= 0.02, `${theme} card alpha ~${exp.card} (got ${modal.card.bg})`)
      // L3 Solid exemptions
      assert.equal(modal.qr.bg, 'rgb(255, 255, 255)', `${theme}: QR image retains solid white ground`)
      assert.equal(parseCssColor(modal.pre.bg).a, 1, `${theme}: Settings <pre> stays 100% solid`)
      assert.equal(parseCssColor(modal.approvalPre.bg).a, 1, `${theme}: Approval <pre> stays 100% solid`)
    }

    // 2. Motion snapshot mode: verify ALL 20 GPU blur leaks are zeroed AND dark+light snapshot slices work (including dynamically mounted portal menu!)
    const capRes = await ev('window.__capture()')
    assert.equal(capRes.ok, true, 'snapshot capture succeeds')
    for (const theme of ['dark', 'light']) {
      await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.setAttribute('data-kode-scene-motion', '');
        document.getElementById('conv').setAttribute('data-kode-scene-motion', '');
        document.getElementById('pa-page').setAttribute('data-kode-scene-motion', '');
        document.getElementById('settings-layer').classList.add('is-shown');
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        // Dynamically mount a brand-new transient portal menu to test portalObserver!
        const old = document.getElementById('dynamic-portal-menu');
        if (old) old.remove();
        const pm = document.createElement('div');
        pm.id = 'dynamic-portal-menu';
        pm.className = 'MenuSurface_surface';
        pm.setAttribute('data-menu-material', 'translucent');
        pm.style.cssText = 'position:fixed;top:120px;left:860px;width:180px;height:90px;z-index:40;';
        const mat = document.createElement('div');
        mat.id = 'dynamic-portal-mat';
        mat.className = 'MenuSurface_material';
        pm.appendChild(mat);
        document.body.appendChild(pm);
      })()`)
      await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')

      const motionAudit = await ev(`(() => {
        const g = (id, pseudo) => {
          const el = document.getElementById(id);
          const cs = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
          return { blur: cs.backdropFilter, img: cs.backgroundImage, pos: cs.backgroundPosition, bg: cs.backgroundColor };
        };
        return {
          // Snapshot targets across dark & light
          composerBefore: g('composer-card', '::before'),
          primaryMat: g('primary-menu-mat'),
          secondaryMat: g('secondary-submenu-mat'),
          dynamicPortalMat: g('dynamic-portal-mat'),
          toBottom: g('to-bottom'),
          paToBottom: g('pa-to-bottom'),
          saPanel: g('sa-panel'),
          saPill: g('sa-pill'),
          settingsPanel: g('settings-panel'),
          modalDialog: g('modal-dialog'),
          activityDrawer: g('activity-drawer'),
          inboxDrawer: g('inbox-drawer'),
          paComposer: g('pa-composer'),
          approvalCard: g('approval-card'),
          queueDockBefore: g('queue-dock-panel', '::before'),
          paQueue: g('pa-queue'),
          // All motion GPU blur leak probes
          leaks: {
            settingsMask: g('settings-mask').blur,
            modalMask: g('modal-mask').blur,
            queueDock: g('queue-dock-panel', '::before').blur,
            paQueue: g('pa-queue').blur,
            paRoScrim: g('pa-ro-scrim').blur,
            paRoDialog: g('pa-ro-dialog').blur,
            inboxTop: g('inbox-top').blur,
            setupWin: g('setup-win').blur,
            auditBar: g('audit-bar').blur,
            activityScrim: g('activity-scrim').blur,
            activityDrawer: g('activity-drawer').blur,
            unifiedDetail: g('unified-detail').blur,
            partnerPaPop: g('partner-pa-pop').blur,
            dropMask: g('drop-mask').blur,
            dockScrim: g('dock-scrim').blur,
            dropCard: g('drop-card').blur,
            onboardCard: g('onboard-card').blur,
            menuToken: getComputedStyle(document.body).getPropertyValue('--dsw-menu-backdrop-filter').trim(),
            maskToken: getComputedStyle(document.body).getPropertyValue('--dsw-mask-blur').trim(),
          },
        };
      })()`)

      for (const [k, v] of Object.entries(motionAudit.leaks)) {
        assert.equal(v, 'none', `${theme} motion leak check [${k}] must be none (got ${v})`)
      }
      const expectedQueueMotion = theme === 'dark' ? 0.92 : 0.94
      assert.ok(Math.abs(parseCssColor(motionAudit.queueDockBefore.bg).a - expectedQueueMotion) <= 0.02, `${theme} motion: [data-queue-dock] panel alpha=${expectedQueueMotion} (got ${motionAudit.queueDockBefore.bg})`)
      assert.ok(Math.abs(parseCssColor(motionAudit.paQueue.bg).a - expectedQueueMotion) <= 0.02, `${theme} motion: .kode-pa-queue-dock alpha=${expectedQueueMotion} (got ${motionAudit.paQueue.bg})`)
      for (const k of ['primaryMat', 'secondaryMat', 'dynamicPortalMat', 'toBottom', 'paToBottom', 'saPanel', 'saPill', 'composerBefore', 'paComposer', 'settingsPanel', 'modalDialog', 'activityDrawer', 'inboxDrawer', 'approvalCard']) {
        assert.match(motionAudit[k].img, /blob:/, `${theme} motion snapshot: ${k} receives pre-blurred blob slice (got ${motionAudit[k].img})`)
        assert.equal(motionAudit[k].blur, 'none', `${theme} motion snapshot: ${k} uses 0% GPU backdrop-filter`)
      }
      // Option B reading overlays: .80 light / .78 dark base + adaptive boost over opaque poster + .018 noise + .96 safe base fallback;
      // collapsed subagents pill uses airy .62 light / .58 dark + boost with noise OFF.
      const extractTintAlpha = img => {
        const m = /rgba?\(\s*\d+,\s*\d+,\s*\d+(?:,\s*([\d.]+))?\)/.exec(img || '')
        return m ? (m[1] === undefined ? 1 : Number(m[1])) : -1
      }
      const saPanelA = extractTintAlpha(motionAudit.saPanel.img)
      const saPillA = extractTintAlpha(motionAudit.saPill.img)
      const minPanelBase = theme === 'dark' ? 0.78 : 0.80
      const minPillBase = theme === 'dark' ? 0.58 : 0.62
      assert.ok(saPanelA >= minPanelBase - 0.005 && saPanelA <= Math.min(1, minPanelBase + 0.29), `${theme} motion snapshot: saPanel layers Option B tint >= ${minPanelBase} (got ${saPanelA} in ${motionAudit.saPanel.img})`)
      assert.match(motionAudit.saPanel.img, /data:image\/svg\+xml/, `${theme} motion snapshot: saPanel layers 0.018 SVG noise`)
      assert.ok(Math.abs(parseCssColor(motionAudit.saPanel.bg).a - 0.96) <= 0.02, `${theme} motion snapshot: saPanel keeps 0.96 missing-poster safe base (got ${motionAudit.saPanel.bg})`)
      assert.ok(saPillA >= minPillBase - 0.005 && saPillA <= minPillBase + 0.29, `${theme} motion snapshot: saPill layers Option B tint >= ${minPillBase} (got ${saPillA} in ${motionAudit.saPill.img})`)
      assert.doesNotMatch(motionAudit.saPill.img, /data:image\/svg\+xml/, `${theme} motion snapshot: saPill disables SVG noise`)
      assert.ok(Math.abs(parseCssColor(motionAudit.saPill.bg).a - 0.96) <= 0.02, `${theme} motion snapshot: saPill keeps 0.96 missing-poster safe base (got ${motionAudit.saPill.bg})`)
      // Option B fixed chrome composers: .62 light / .58 dark airy tint + boost over opaque poster (noise OFF on typing area)
      for (const k of ['composerBefore', 'paComposer']) {
        const compA = extractTintAlpha(motionAudit[k].img)
        assert.ok(compA >= minPillBase - 0.005 && compA <= minPillBase + 0.29, `${theme} motion snapshot: ${k} layers Option B tint >= ${minPillBase} (got ${compA} in ${motionAudit[k].img})`)
        assert.doesNotMatch(motionAudit[k].img, /data:image\/svg\+xml/, `${theme} motion snapshot: ${k} disables SVG noise on typing surface`)
      }
      assert.match(motionAudit.dynamicPortalMat.pos, /-\d+px -\d+px/, `${theme} motion snapshot: dynamically mounted portal menu gets synced --kode-gp-x / --kode-gp-y via portalObserver`)

      // PA composer shell retains visible keyboard focus ring (:focus-within) in BOTH motion snapshot AND motion fallback modes
      const paFocusMotion = await ev(`(() => {
        const ta = document.getElementById('pa-textarea');
        const shell = document.getElementById('pa-composer');
        ta.focus();
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const snapFocused = getComputedStyle(shell).boxShadow;
        const prevGlass = document.body.getAttribute('data-kode-scene-glass');
        document.body.removeAttribute('data-kode-scene-glass');
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const fallbackFocused = getComputedStyle(shell).boxShadow;
        if (prevGlass !== null) document.body.setAttribute('data-kode-scene-glass', prevGlass);
        ta.blur();
        return { snapFocused, fallbackFocused };
      })()`)
      assert.match(paFocusMotion.snapFocused, /0px 0px 0px 1\.5px/, `${theme} motion snapshot: PA composer shell preserves 1.5px focus ring (got ${paFocusMotion.snapFocused})`)
      assert.match(paFocusMotion.snapFocused, theme === 'dark' ? /0px 10px 28px/ : /0px 10px 24px/, `${theme} motion snapshot: PA composer shell keeps elevation shadow alongside focus ring (got ${paFocusMotion.snapFocused})`)
      assert.match(paFocusMotion.fallbackFocused, /0px 0px 0px 1\.5px/, `${theme} motion fallback: PA composer shell preserves 1.5px focus ring (got ${paFocusMotion.fallbackFocused})`)
      assert.match(paFocusMotion.fallbackFocused, theme === 'dark' ? /0px 10px 28px/ : /0px 10px 24px/, `${theme} motion fallback: PA composer shell keeps elevation shadow alongside focus ring (got ${paFocusMotion.fallbackFocused})`)
    }

    // 2b. Static fallback mode (body[data-kode-scene-glass="fallback"] WITHOUT data-kode-scene-motion):
    //     T2/T3 floating surfaces & modal masks drop all live GPU blur and resolve to high-opacity .92-.96 fallback surfaces
    for (const theme of ['dark', 'light']) {
      const fbAudit = await ev(`(() => {
        document.body.toggleAttribute('data-ds-dark-theme', ${theme === 'dark'});
        document.body.removeAttribute('data-kode-scene-motion');
        document.getElementById('conv').removeAttribute('data-kode-scene-motion');
        document.getElementById('pa-page').removeAttribute('data-kode-scene-motion');
        document.body.setAttribute('data-kode-scene-glass', 'fallback');
        document.getElementById('settings-layer').classList.add('is-shown');
        document.body.offsetHeight;
        for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
        const g = (id, pseudo) => {
          const el = document.getElementById(id);
          const cs = pseudo ? getComputedStyle(el, pseudo) : getComputedStyle(el);
          return { blur: cs.backdropFilter, img: cs.backgroundImage, bg: cs.backgroundColor };
        };
        return {
          surfaces: {
            upwardMat: g('upward-menu-mat'),
            primaryMat: g('primary-menu-mat'),
            secondaryMat: g('secondary-submenu-mat'),
            toBottom: g('to-bottom'),
            paToBottom: g('pa-to-bottom'),
            saPanel: g('sa-panel'),
            saPill: g('sa-pill'),
            settingsPanel: g('settings-panel'),
            modalDialog: g('modal-dialog'),
            activityDrawer: g('activity-drawer'),
            unifiedDetail: g('unified-detail'),
            partnerPaPop: g('partner-pa-pop'),
            inboxDrawer: g('inbox-drawer'),
            dockkitFloat: g('dockkit-float'),
            approvalCard: g('approval-card'),
            auditBar: g('audit-bar'),
            paRoDialog: g('pa-ro-dialog'),
          },
          masks: {
            settingsMask: g('settings-mask'),
            modalMask: g('modal-mask'),
          },
        };
      })()`)
      for (const [k, st] of Object.entries(fbAudit.surfaces)) {
        assert.equal(st.blur, 'none', `${theme} static fallback [${k}]: zero GPU backdrop-filter`)
        assert.equal(st.img, 'none', `${theme} static fallback [${k}]: clears poster image`)
        const alpha = parseCssColor(st.bg).a
        assert.ok(alpha >= 0.91 && alpha <= 0.97, `${theme} static fallback [${k}]: high-opacity .92-.96 fallback (got ${st.bg})`)
      }
      assert.equal(fbAudit.masks.settingsMask.blur, 'none', `${theme} static fallback: settings-mask disables live GPU blur`)
      assert.equal(fbAudit.masks.modalMask.blur, 'none', `${theme} static fallback: modal-mask disables live GPU blur`)
      const expMaskFb = theme === 'dark' ? 0.64 : 0.42
      assert.ok(Math.abs(parseCssColor(fbAudit.masks.settingsMask.bg).a - expMaskFb) <= 0.02, `${theme} static fallback: settings-mask uses darkened ${expMaskFb} scrim`)
    }

    // 3. A11y fallback: prefers-reduced-transparency & prefers-contrast: more strip all snapshot/fallback layers and enforce solid opaque surfaces
    for (const glassMode of ['snapshot', 'fallback']) {
      await ev(`(() => {
        document.body.toggleAttribute('data-kode-scene-motion', ${glassMode === 'snapshot'});
        document.body.setAttribute('data-kode-scene-glass', ${JSON.stringify(glassMode)});
      })()`)
      for (const feature of [{ name: 'prefers-reduced-transparency', value: 'reduce' }, { name: 'prefers-contrast', value: 'more' }]) {
        await cdp('Emulation.setEmulatedMedia', { features: [feature] })
        await new Promise(r => setTimeout(r, 50))
        const a11y = await ev(`(() => {
          for (const a of document.getAnimations()) { try { a.finish(); } catch {} }
          const ids = ['primary-menu-mat', 'to-bottom', 'sa-panel', 'sa-head', 'sa-overflow', 'settings-panel', 'activity-drawer', 'inbox-drawer', 'dockkit-float', 'new-session-btn', 'pa-queue', 'badge-expanded'];
          const out = Object.fromEntries(ids.map(id => {
            const cs = getComputedStyle(document.getElementById(id));
            return [id, { img: cs.backgroundImage, blur: cs.backdropFilter, bg: cs.backgroundColor, bw: cs.borderTopWidth }];
          }));
          const qCs = getComputedStyle(document.getElementById('queue-dock-panel'), '::before');
          out['queue-dock-before'] = { img: qCs.backgroundImage, blur: qCs.backdropFilter, bg: qCs.backgroundColor, bw: qCs.borderTopWidth };
          return out;
        })()`)
        for (const [id, st] of Object.entries(a11y)) {
          assert.equal(st.img, 'none', `${glassMode}/${feature.name}: ${id} clears snapshot/fallback image`)
          assert.equal(st.blur, 'none', `${glassMode}/${feature.name}: ${id} disables blur`)
          assert.equal(parseCssColor(st.bg).a, 1, `${glassMode}/${feature.name}: ${id} reverts to solid opaque (got ${st.bg})`)
        }
        if (feature.name === 'prefers-contrast') {
          assert.equal(a11y['badge-expanded'].bw, '1px', 'prefers-contrast:more enforces 1px border on notification badge')
        }
      }
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})

test('styles-partner.css removes A-class static blur residuals and B-class dead motion rules while preserving plain float blur tokens and de-boxed rules', () => {
  const partnerCss = readFileSync(new URL('../src/agent-client/styles-partner.css', import.meta.url), 'utf8')
  assert.ok(partnerCss.includes('--kode-float-blur:blur(26px) saturate(180%);'), 'preserves --kode-float-blur for plain non-wallpaper menus/trays')
  assert.ok(partnerCss.includes('--kode-float-card-blur:blur(28px) saturate(190%);'), 'preserves --kode-float-card-blur for plain non-wallpaper MenuSurface')
  assert.doesNotMatch(partnerCss, /\[data-conversation-content\]\[data-kode-scene\]:not\(\[data-kode-scene-motion\]\)\s*:is\(\.kode-internal-message,\.kode-relay\)/, 'removes A-class static blur rule on .kode-internal-message / .kode-relay')
  assert.doesNotMatch(partnerCss, /\[data-conversation-content\]\[data-kode-scene\]:not\(\[data-kode-scene-motion\]\)\s*:is\(\.kode-dispatch-receipt,\.kode-attachment-chip,\.kode-memory-ref-notice\)/, 'removes A-class static blur rule on micro capsules')
  assert.doesNotMatch(partnerCss, /\[data-conversation-content\]\[data-kode-scene\]:not\(\[data-kode-scene-motion\]\)\s*\.kode-permission-card/, 'removes A-class static blur rule on .kode-permission-card')
  assert.doesNotMatch(partnerCss, /\[data-queue-dock\]\s*>\s*\[class\*="_panel"\]::before\{[^}]*blur\(20px\)/, 'removes A-class blur(20px) from [data-queue-dock] > [class*="_panel"]::before')
  assert.doesNotMatch(partnerCss, /body\[data-kode-scene-motion\]\s*\.kode-pg-island:not\(\.kode-pg-tools\)/, 'removes B-class duplicate motion .kode-pg-island rule')
  assert.doesNotMatch(partnerCss, /body\[data-kode-scene-motion\]\s*:is\(aside\[data-session-panel\],\[data-chat-aside\]\s*\[data-session-panel\]\)/, 'removes B-class duplicate motion aside[data-session-panel] rule')
  assert.doesNotMatch(partnerCss, /body\[data-kode-scene-motion\]\s*\[data-slot="root"\]\s*>\s*\[class\$="_frame"\]:not\(\[data-sidebar-drawer\]\)\s*>\s*\[class\$="_sidebarCol"\]::before/, 'removes B-class duplicate motion _sidebarCol::before rule')
  assert.ok(partnerCss.includes('.kode-file-code,.kode-internal-message,.kode-permission-card{border-color:transparent;box-shadow:none}'), 'keeps de-boxed border/shadow on L2487 while dropping dead backdrop-filter:none')
})
