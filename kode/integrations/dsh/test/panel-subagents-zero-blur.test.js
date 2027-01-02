import assert from 'node:assert/strict'
import test from 'node:test'
import { inflateSync } from 'node:zlib'
import { readSection } from '../scripts/client-section.js'
import { createGlassBackdrop } from '../src/glass-backdrop.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const CHROME_PATH = resolveChrome()
const stylesSource = readSection('styles.js')

function extractFullStylesCss() {
  const chunks = []
  for (const m of stylesSource.matchAll(/style\.textContent\s*\+?=\s*`([\s\S]*?)`/g)) {
    chunks.push(m[1])
  }
  assert.ok(chunks.length >= 1, 'styles.js contains style.textContent template literal')
  return chunks.join('\n').replace(/\$\{[^}]+\}/g, '16')
}

function decodePng(pngBuffer) {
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
  const bpp = colorType === 6 ? 4 : 3
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * bpp
  const pixels = Buffer.alloc(height * stride)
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
      const a = i >= bpp ? pixels[rowOut + i - bpp] : 0
      const b = y > 0 ? pixels[rowOut - stride + i] : 0
      const c = (y > 0 && i >= bpp) ? pixels[rowOut - stride + i - bpp] : 0
      let v = x
      if (filter === 1) v = (x + a) & 0xff
      else if (filter === 2) v = (x + b) & 0xff
      else if (filter === 3) v = (x + ((a + b) >> 1)) & 0xff
      else if (filter === 4) v = (x + paeth(a, b, c)) & 0xff
      pixels[rowOut + i] = v
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const px = Math.min(width - 1, Math.max(0, Math.round(x)))
      const py = Math.min(height - 1, Math.max(0, Math.round(y)))
      const idx = py * stride + px * bpp
      return { r: pixels[idx], g: pixels[idx + 1], b: pixels[idx + 2] }
    },
  }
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

function luminance({ r, g, b }) {
  const chan = v => {
    const s = v / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * chan(r) + 0.7152 * chan(g) + 0.0722 * chan(b)
}

function contrastRatio(fg, bg) {
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

test('Headless Chrome Option B: 8-state unified poster slice (.80/.78 panel + .018 noise, .62/.58 pill no noise) + adaptive boost on extreme frames + safe .96 fallback, 0% scrolling text bleed (maxAdjGrad<=1), real pixel >=4.5:1 contrast & 10 badges, a11y solid fallbacks, and menu/approval isolation', { skip: !CHROME_PATH, timeout: 60000 }, async t => {
  const kodeCss = extractFullStylesCss()

  const chrome = await launchHeadlessChrome({
    flags: ['--no-sandbox', '--disable-gpu', '--window-size=1280,840'],
    prefix: 'kode-scheme1-panel-subagents-',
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
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || JSON.stringify(res.exceptionDetails))
      return res.result.value
    }
    const shotPng = async () => {
      await ev('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
      const { data } = await cdp('Page.captureScreenshot', { format: 'png' })
      return decodePng(Buffer.from(data, 'base64'))
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 840, deviceScaleFactor: 1, mobile: false })

    // Authentic @deepseek-ai/dsh-client-ui-theme tokens + late-mounted upstream SessionPanel & MenuSurface rules.
    const html = `<!doctype html><html data-kode-embed="1" data-kode-platform="macos" data-platform="darwin"><head><meta charset="utf-8"><style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body {
        margin: 0; padding: 0; width: 1280px; height: 840px; overflow: hidden;
        font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
      }
      :root, body {
        --dsw-alias-bg-base: rgb(255, 255, 255);
        --dsw-alias-bg-layer-1: rgb(255, 255, 255);
        --dsw-alias-bg-layer-2: rgb(250, 252, 255);
        --dsw-alias-bg-module-platform: rgb(245, 246, 247);
        --dsw-specific-input-major: rgb(255, 255, 255);
        --dsw-alias-label-primary: rgb(15, 17, 21);
        --dsw-alias-label-secondary: rgb(97, 102, 107);
        --dsw-alias-label-tertiary: rgb(129, 133, 140);
        --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
        --dsw-alias-border-l1: rgba(15, 17, 21, 0.12);
        --dsw-alias-border-l2: rgba(15, 17, 21, 0.08);
        --dsw-alias-border-l3: rgba(15, 17, 21, 0.06);
        --dsw-alias-state-business-primary: rgb(59, 113, 232);
        --dsw-alias-state-success-primary: rgb(22, 163, 74);
        --dsw-alias-state-warn-primary: rgb(217, 119, 6);
        --dsw-alias-state-error-primary: rgb(220, 38, 38);
        --dsw-menu-surface-fill: rgba(252, 253, 254, 0.70);
        --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
        --dsw-radius-sm: 6px;
        --dsw-radius-lg: 12px;
        --dsw-font-xxs-12: 500 12px/16px -apple-system, BlinkMacSystemFont, sans-serif;
        --dsw-font-xs-13: 400 13px/20px -apple-system, BlinkMacSystemFont, sans-serif;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
      }
      body[data-ds-dark-theme] {
        --dsw-alias-bg-base: rgb(21, 21, 23);
        --dsw-alias-bg-layer-1: rgb(29, 30, 34);
        --dsw-alias-bg-layer-2: rgb(35, 36, 40);
        --dsw-alias-bg-module-platform: rgb(43, 44, 49);
        --dsw-specific-input-major: rgb(29, 30, 34);
        --dsw-alias-label-primary: rgb(248, 250, 255);
        --dsw-alias-label-secondary: rgb(207, 211, 214);
        --dsw-alias-label-tertiary: rgb(142, 147, 156);
        --dsw-alias-appearance-selected-border: rgb(151, 157, 166);
        --dsw-alias-border-l1: rgba(255, 255, 255, 0.14);
        --dsw-alias-border-l2: rgba(255, 255, 255, 0.10);
        --dsw-alias-border-l3: rgba(255, 255, 255, 0.07);
        --dsw-alias-state-business-primary: rgb(85, 150, 255);
        --dsw-alias-state-success-secondary: rgb(78, 209, 126);
        --dsw-static-amber-400: rgb(247, 173, 49);
        --dsw-menu-surface-fill: rgba(48, 49, 54, 0.64);
      }
      ${kodeCss}
      /* Late-mounted upstream SessionPanel & MenuSurface rules */
      ._4AvF3W_panel {
        width: 300px; padding: 10px 12px; border-radius: var(--dsw-radius-lg);
        color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-1);
      }
      ._4AvF3W_title { color: var(--dsw-alias-label-secondary); font: var(--dsw-font-xxs-12); margin: 0 0 6px; }
      .MenuSurface_surface { position: fixed; top: 20px; left: 36px; width: 170px; height: 72px; z-index: 40; isolation: isolate; }
      .MenuSurface_material { position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: var(--dsw-menu-surface-fill); backdrop-filter: var(--dsw-menu-backdrop-filter); }
      .Approval_wrap { position: fixed; top: 108px; left: 36px; width: 170px; height: 64px; z-index: 40; }
      .Approval_card { width: 100%; height: 100%; border-radius: 16px; padding: 10px; }

      [data-phase] { position: relative; width: 1280px; height: 840px; display: flex; flex-direction: column; }
      [data-conversation-content] { position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
      [data-conversation-scroll] {
        position: relative; z-index: 1; flex: 1; min-height: 0; overflow-y: auto;
        --dsh-conversation-viewport-height: 840px; --dsh-composer-height: 120px;
      }
      .scroll-stage { position: relative; min-height: 1800px; padding: 0 16px 260px; }
      /* High-contrast pure black (#000000) & pure white (#ffffff) scrolling text + solid high-contrast bars directly beneath all 3 surfaces */
      .hc-scroll-column {
        width: 1248px; margin: 0 auto;
        display: flex; flex-direction: column;
      }
      .hc-band-black {
        background: #000000; color: #ffffff; font-size: 20px; font-weight: 800; line-height: 28px;
        height: 36px; overflow: hidden; padding: 4px 12px; letter-spacing: 0.02em;
      }
      .hc-band-white {
        background: #ffffff; color: #000000; font-size: 20px; font-weight: 800; line-height: 28px;
        height: 36px; overflow: hidden; padding: 4px 12px; letter-spacing: 0.02em;
      }
      [data-chat-aside] { position: sticky; top: 0; height: 0; z-index: 12; }
      #aside-panel { position: absolute; top: 18px; right: 24px; width: 300px; min-height: 220px; }
      #standalone-panel { position: fixed; top: 200px; left: 36px; width: 250px; min-height: 150px; z-index: 14; }
      /* Position subagents dock floating directly above scrolling high-contrast prose (outside bottom composer veil so pure #000/#fff scrolled pixels sit directly underneath both panel & pill!) */
      #subagents-float-host {
        position: absolute; left: 320px; top: 190px; width: 540px; z-index: 15;
        display: flex; flex-direction: column; align-items: center; gap: 8px;
      }
      #sa-panel { position: relative; bottom: auto; left: auto; transform: none; width: 510px; animation: none !important; }
      /* Exact 10x10 solid currentColor ink swatches & 12x10 interior badge bg probes so PNG pixel sampling captures 100% un-antialiased foreground ink AND adjacent rendered surface/badge background */
      .ink-swatch {
        display: inline-block; width: 10px; height: 10px; vertical-align: middle;
        background: currentColor; border-radius: 1px; margin-right: 3px; flex: none;
      }
      .badge-bg-probe {
        display: inline-block; width: 12px; height: 10px; vertical-align: middle;
        margin-right: 3px; flex: none;
      }
      .bg-probe {
        display: block; width: 100%; height: 28px;
      }
    </style></head><body>
      <div data-phase="active" data-kode-topbar="partner">
        <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora">
          <div id="scene-video" class="kode-scene-video" data-scene-mode="motion" style="display:none">
            <canvas id="wall-canvas" width="1280" height="840" style="width:100%;height:100%;display:block"></canvas>
          </div>

          <!-- Non-target controls: dropdown menu & approval card must preserve their existing glass/snapshot behavior -->
          <div id="ctrl-menu" class="MenuSurface_surface" data-menu-material="translucent">
            <div id="ctrl-menu-mat" class="MenuSurface_material" aria-hidden="true"></div>
            <div style="padding:10px">Menu Control</div>
          </div>

          <!-- Surface 1a: standalone aside[data-session-panel] -->
          <aside id="standalone-panel" class="_4AvF3W_panel" data-session-panel="overlay">
            <h2 id="sp-standalone-sec" class="_4AvF3W_title"><span id="sw-standalone-sec" class="ink-swatch"></span>环境与分支</h2>
            <div id="sp-standalone-pri"><span id="sw-standalone-pri" class="ink-swatch"></span>kode-fix-panel-smear</div>
            <div id="bg-standalone" class="bg-probe"></div>
          </aside>

          <!-- Surface 2 & 3: .kode-subagents-panel (with all 10 semantic stat/state/type badges) & .kode-subagents-pill -->
          <div id="subagents-float-host" class="kode-subagents-dock" data-open="">
            <div id="sa-panel" class="kode-subagents-panel" data-agg="running" role="region" aria-label="子会话">
              <div id="sa-head" class="kode-subagents-panel-head">
                <span id="sa-head-pri" class="kode-subagents-panel-title"><span id="sw-sa-pri" class="ink-swatch"></span>子会话与 Subagent</span>
                <span class="kode-subagents-panel-stats">
                  <span id="sa-stat-sec" class="kode-subagents-stat"><span id="sw-sa-stat" class="ink-swatch"></span>4 总计</span>
                  <span id="b-stat-running" class="kode-subagents-stat" data-tone="running"><span id="sw-stat-running" class="ink-swatch"></span><span id="bg-stat-running" class="badge-bg-probe"></span>1 运行</span>
                  <span id="b-stat-awaiting" class="kode-subagents-stat" data-tone="awaiting"><span id="sw-stat-awaiting" class="ink-swatch"></span><span id="bg-stat-awaiting" class="badge-bg-probe"></span>1 待审</span>
                  <span id="b-stat-done" class="kode-subagents-stat" data-tone="done"><span id="sw-stat-done" class="ink-swatch"></span><span id="bg-stat-done" class="badge-bg-probe"></span>1 完成</span>
                  <span id="b-stat-failed" class="kode-subagents-stat" data-tone="failed"><span id="sw-stat-failed" class="ink-swatch"></span><span id="bg-stat-failed" class="badge-bg-probe"></span>1 失败</span>
                </span>
              </div>
              <div class="kode-subagents-panel-body">
                <section class="kode-subagents-group">
                  <div class="kode-subagents-group-head">
                    <h4 id="sa-group-h4"><span id="sw-sa-tert" class="ink-swatch"></span>子会话 (4)</h4>
                    <span id="sa-group-hint" class="kode-subagents-group-hint"><span id="sw-sa-hint" class="ink-swatch"></span>点击进入会话</span>
                  </div>
                  <div class="kode-subagents-row" data-state="running">
                    <span class="kode-subagents-icon" data-state="running">R</span>
                    <span class="kode-subagents-text">
                      <strong class="kode-subagents-title">Fix-Subagents & Panel Smear</strong>
                      <span class="kode-subagents-meta">
                        <span id="b-tag-running" class="kode-settings-tag kode-subagents-tag kode-subagents-state-tag" data-tone="info" data-state="running"><span id="sw-tag-running" class="ink-swatch"></span><span id="bg-tag-running" class="badge-bg-probe"></span>运行中</span>
                        <span id="b-tag-subagent" class="kode-settings-tag kode-subagents-tag kode-subagents-type-tag" data-tone="subagent" data-type="subagent"><span id="sw-tag-subagent" class="ink-swatch"></span><span id="bg-tag-subagent" class="badge-bg-probe"></span>Subagent</span>
                      </span>
                      <span class="kode-subagents-stage">校验 6 态样式与真实像素对比度</span>
                    </span>
                    <span class="kode-subagents-trail"><span class="kode-subagents-time">18s</span></span>
                  </div>
                  <div class="kode-subagents-row" data-state="awaiting">
                    <span class="kode-subagents-icon" data-state="awaiting">A</span>
                    <span class="kode-subagents-text">
                      <strong class="kode-subagents-title">Await Review</strong>
                      <span class="kode-subagents-meta">
                        <span id="b-tag-awaiting" class="kode-settings-tag kode-subagents-tag kode-subagents-state-tag" data-tone="warning" data-state="awaiting"><span id="sw-tag-awaiting" class="ink-swatch"></span><span id="bg-tag-awaiting" class="badge-bg-probe"></span>待审核</span>
                        <span id="b-tag-session" class="kode-settings-tag kode-subagents-tag kode-subagents-type-tag" data-tone="session" data-type="session"><span id="sw-tag-session" class="ink-swatch"></span><span id="bg-tag-session" class="badge-bg-probe"></span><span id="sw-sa-sec" class="ink-swatch"></span>子会话</span>
                      </span>
                    </span>
                    <span class="kode-subagents-trail"><span class="kode-subagents-time">5s</span></span>
                  </div>
                  <div class="kode-subagents-row" data-state="done">
                    <span class="kode-subagents-icon" data-state="done">D</span>
                    <span class="kode-subagents-text">
                      <strong class="kode-subagents-title">Completed Worker</strong>
                      <span class="kode-subagents-meta">
                        <span id="b-tag-done" class="kode-settings-tag kode-subagents-tag kode-subagents-state-tag" data-tone="success" data-state="done"><span id="sw-tag-done" class="ink-swatch"></span><span id="bg-tag-done" class="badge-bg-probe"></span>未读完成</span>
                      </span>
                    </span>
                    <span class="kode-subagents-trail"><span class="kode-subagents-time">2s</span></span>
                  </div>
                  <div class="kode-subagents-row" data-state="failed">
                    <span class="kode-subagents-icon" data-state="failed">F</span>
                    <span class="kode-subagents-text">
                      <strong class="kode-subagents-title">Failed Worker</strong>
                      <span class="kode-subagents-meta">
                        <span id="b-tag-failed" class="kode-settings-tag kode-subagents-tag kode-subagents-state-tag" data-tone="error" data-state="failed"><span id="sw-tag-failed" class="ink-swatch"></span><span id="bg-tag-failed" class="badge-bg-probe"></span>失败</span>
                      </span>
                    </span>
                    <span class="kode-subagents-trail"><span class="kode-subagents-time">9s</span></span>
                  </div>
                  <div id="bg-sa-panel" class="bg-probe"></div>
                </section>
              </div>
            </div>

            <button id="sa-pill" type="button" class="kode-subagents-pill" data-pill-state="running" style="min-width:260px;justify-content:center">
              <span class="kode-subagents-aura-wash" aria-hidden="true"></span>
              <span class="kode-subagents-aura-rim" aria-hidden="true"></span>
              <span class="kode-subagents-pill-content">
                <span id="pill-icon-sec" class="kode-subagents-pill-icon"><span id="sw-pill-sec" class="ink-swatch"></span>●</span>
                <span id="pill-pri" class="kode-subagents-pill-label"><span id="sw-pill-pri" class="ink-swatch"></span>2/4 子会话运行中</span>
                <span id="bg-sa-pill" style="display:inline-block;width:28px;height:18px"></span>
                <span id="pill-chev-tert" class="kode-subagents-pill-chevron"><span id="sw-pill-tert" class="ink-swatch" style="margin:0"></span></span>
                <span class="kode-subagents-pill-chevron" aria-hidden="true">⌃</span>
              </span>
            </button>
          </div>

          <div id="scroller" data-conversation-scroll="">
            <!-- Surface 1b: [data-chat-aside] [data-session-panel] -->
            <div data-chat-aside="">
              <aside id="aside-panel" class="_4AvF3W_panel" data-session-panel="docked">
                <section class="kode-session-identity">
                  <div class="kode-environment-identity">
                    <span class="kode-identity-lines">
                      <span class="kode-identity-name"><strong id="sp-pri"><span id="sw-sp-pri" class="ink-swatch"></span>小奏 · 架构搭档</strong></span>
                      <span id="sp-tert" class="kode-identity-type"><span id="sw-sp-tert" class="ink-swatch"></span>Claude Code · opus-4.6</span>
                    </span>
                  </div>
                </section>
                <section data-session-panel-section="kode-bot-sessions">
                  <h2 id="sp-sec" class="_4AvF3W_title"><span id="sw-sp-sec" class="ink-swatch"></span>子任务与会话</h2>
                  <div id="bg-sp" class="bg-probe"></div>
                </section>
              </aside>
            </div>

            <div class="scroll-stage">
              <div id="hc-col" class="hc-scroll-column">
                ${Array.from({ length: 24 }, (_, i) => `
                  <div class="hc-band-black">HIGH CONTRAST SCROLLING BLACK BAND #${i} · 底层高对比黑底白字滚动叠压测试 0123456789 ABCDEFGHIJKLMN</div>
                  <div class="hc-band-white">HIGH CONTRAST SCROLLING WHITE BAND #${i} · 底层高对比白底黑字滚动叠压测试 0123456789 ABCDEFGHIJKLMN</div>
                `).join('')}
              </div>
            </div>
          </div>
        </div>
      </div>
      <div class="Approval_wrap" data-approval-key="ap-1">
        <aside id="ctrl-approval" data-front="" class="Approval_card">Approval Control</aside>
      </div>
      <script>
        const createGlassBackdrop = ${createGlassBackdrop.toString()};
        const wall = document.getElementById('wall-canvas');
        const ctx = wall.getContext('2d');
        window.__paintWallpaper = color => {
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1280, 840);
          const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="' + color + '"/></svg>';
          document.getElementById('conv').style.setProperty('--kode-scene-image', 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")');
        };
        window.__paintWallpaper('#000000');
        const gb = createGlassBackdrop();
        window.__ctrl = gb.createController({ root: document.getElementById('conv') });
        window.__ctrl.installObservers(() => ({ video: null, posterUrl: null }));
        window.__setState = async ({ theme, mode, wallColor, scrollTop = 0, pillOpen = true }) => {
          document.body.toggleAttribute('data-ds-dark-theme', theme === 'dark');
          const conv = document.getElementById('conv');
          const video = document.getElementById('scene-video');
          const dock = document.getElementById('subagents-float-host');
          dock.toggleAttribute('data-open', Boolean(pillOpen));
          window.__paintWallpaper(wallColor);
          const isMotion = mode.startsWith('motion');
          document.body.toggleAttribute('data-kode-scene-motion', isMotion);
          conv.toggleAttribute('data-kode-scene-motion', isMotion);
          video.style.display = isMotion ? 'block' : 'none';
          if (mode === 'static-snapshot' || mode === 'motion-snapshot') {
            await window.__ctrl.captureFromSource(wall);
          } else if (mode === 'motion-fallback') {
            await window.__ctrl.captureFromPosterUrl(null);
          } else {
            await window.__ctrl.captureFromPosterUrl(null);
            document.body.removeAttribute('data-kode-scene-glass');
            document.body.style.removeProperty('--kode-glass-blurred-poster');
          }
          document.getElementById('scroller').scrollTop = scrollTop;
          document.body.offsetHeight;
          for (const a of document.getAnimations()) {
            if ('transitionProperty' in a) { try { a.finish(); } catch {} }
          }
        };
      </script>
    </body></html>`

    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })
    await new Promise(r => setTimeout(r, 120))

    const modes = ['static', 'static-snapshot', 'motion-fallback', 'motion-snapshot']
    const themes = ['light', 'dark']
    const measuredMatrix = []

    for (const theme of themes) {
      // Test calibrated normal wallpaper (boost===0, airy tints) first on static-snapshot, then anti-polarity extreme frame (#000000 light / #ffffff dark, boost===0.20) across all 4 modes!
      const calWall = theme === 'light' ? '#e2e9f8' : '#182442'
      await ev(`window.__setState({ theme: ${JSON.stringify(theme)}, mode: 'static-snapshot', wallColor: ${JSON.stringify(calWall)}, scrollTop: 0, pillOpen: true })`)
      const calStyles = await ev(`(() => {
        const bs = getComputedStyle(document.body);
        return {
          boostCard: Number(bs.getPropertyValue('--kode-glass-boost-card').trim() || 0),
          boostBottom: Number(bs.getPropertyValue('--kode-glass-boost-bottom').trim() || 0),
          asideImg: getComputedStyle(document.getElementById('aside-panel')).backgroundImage,
          saPanelImg: getComputedStyle(document.getElementById('sa-panel')).backgroundImage,
          saPillImg: getComputedStyle(document.getElementById('sa-pill')).backgroundImage,
        };
      })()`)
      assert.equal(calStyles.boostCard, 0, `${theme}/calibrated: --kode-glass-boost-card === 0`)
      assert.equal(calStyles.boostBottom, 0, `${theme}/calibrated: --kode-glass-boost-bottom === 0`)
      const calPanelTint = theme === 'dark' ? 'rgba(14, 18, 30, 0.78)' : 'rgba(255, 255, 255, 0.8)'
      const calPillTint = theme === 'dark' ? 'rgba(14, 18, 30, 0.58)' : 'rgba(255, 255, 255, 0.62)'
      assert.ok(calStyles.asideImg.includes(calPanelTint), `${theme}/calibrated: session panel uses airy Option B tint ${calPanelTint} (got ${calStyles.asideImg})`)
      assert.ok(calStyles.saPanelImg.includes(calPanelTint), `${theme}/calibrated: subagents panel uses airy Option B tint ${calPanelTint} (got ${calStyles.saPanelImg})`)
      assert.match(calStyles.saPanelImg, /data:image\/svg\+xml/, `${theme}/calibrated: subagents panel keeps .018 SVG noise`)
      assert.ok(calStyles.saPillImg.includes(calPillTint), `${theme}/calibrated: subagents pill uses airy Option B tint ${calPillTint} (got ${calStyles.saPillImg})`)
      assert.doesNotMatch(calStyles.saPillImg, /data:image\/svg\+xml/, `${theme}/calibrated: subagents pill disables SVG noise`)

      // Worst-case anti-polarity wallpaper frame: #000000 for light theme, #ffffff for dark theme -> adaptive boost (0.28) lifts tints cleanly!
      const worstWall = theme === 'light' ? '#000000' : '#ffffff'
      const expectedBoostedPanelTint = theme === 'dark' ? 'rgb(14, 18, 30)' : 'rgb(255, 255, 255)'
      const expectedBoostedPillTint = theme === 'dark' ? 'rgba(14, 18, 30, 0.86)' : 'rgba(255, 255, 255, 0.9)'

      for (const mode of modes) {
        const stateTag = `${theme}/${mode}`
        const isSnapshot = mode.endsWith('-snapshot')
        await ev(`window.__setState({ theme: ${JSON.stringify(theme)}, mode: ${JSON.stringify(mode)}, wallColor: ${JSON.stringify(worstWall)}, scrollTop: 0, pillOpen: true })`)

        const styles = await ev(`(() => {
          const rd = id => {
            const el = document.getElementById(id);
            const cs = getComputedStyle(el);
            const r = el.getBoundingClientRect();
            return {
              bg: cs.backgroundColor,
              bgImg: cs.backgroundImage,
              blur: cs.backdropFilter,
              webkitBlur: cs.webkitBackdropFilter || 'none',
              zIndex: cs.zIndex,
              pillBg: cs.getPropertyValue('--kode-pill-bg').trim(),
              pillSeam: cs.getPropertyValue('--kode-pill-seam').trim(),
              rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 },
            };
          };
          return {
            bodyGlassAttr: document.body.getAttribute('data-kode-scene-glass'),
            bodyPosterVar: document.body.style.getPropertyValue('--kode-glass-blurred-poster'),
            boostCard: Number(getComputedStyle(document.body).getPropertyValue('--kode-glass-boost-card').trim() || 0),
            boostBottom: Number(getComputedStyle(document.body).getPropertyValue('--kode-glass-boost-bottom').trim() || 0),
            asidePanel: rd('aside-panel'),
            standalonePanel: rd('standalone-panel'),
            saPanel: rd('sa-panel'),
            saPill: rd('sa-pill'),
            ctrlMenuMat: rd('ctrl-menu-mat'),
            ctrlApproval: rd('ctrl-approval'),
          };
        })()`)

        // 1. Option B: zero GPU backdrop-filter in ALL 8 states; snapshot modes use opaque blob poster + adaptive-boosted tint (.018 noise on panels, noise OFF on pill); fallback/no-poster modes use clean .96 safe fallback!
        if (isSnapshot) {
          assert.equal(styles.boostCard, 0.28, `${stateTag}: anti-polarity extreme frame activates --kode-glass-boost-card=0.28`)
          assert.equal(styles.boostBottom, 0.28, `${stateTag}: anti-polarity extreme frame activates --kode-glass-boost-bottom=0.28`)
        }
        for (const [surfName, surf, isPill] of [
          ['[data-chat-aside] [data-session-panel]', styles.asidePanel, false],
          ['aside[data-session-panel]', styles.standalonePanel, false],
          ['.kode-subagents-panel', styles.saPanel, false],
          ['.kode-subagents-pill', styles.saPill, true],
        ]) {
          assert.equal(surf.blur, 'none', `${stateTag} ${surfName}: backdropFilter must be 'none'`)
          assert.equal(surf.webkitBlur, 'none', `${stateTag} ${surfName}: webkitBackdropFilter must be 'none'`)
          assert.ok(Math.abs(parseCssColor(surf.bg).a - 0.96) <= 0.015, `${stateTag} ${surfName}: safe base alpha=0.96 (got ${surf.bg})`)
          if (isSnapshot) {
            assert.match(surf.bgImg, /blob:/, `${stateTag} ${surfName}: receives opaque pre-blurred poster slice (got ${surf.bgImg})`)
            if (isPill) {
              assert.doesNotMatch(surf.bgImg, /data:image\/svg\+xml/, `${stateTag} ${surfName}: collapsed pill disables SVG noise`)
              assert.ok(surf.bgImg.includes(expectedBoostedPillTint), `${stateTag} ${surfName}: applies boosted Option B tint ${expectedBoostedPillTint} (got ${surf.bgImg})`)
            } else {
              assert.match(surf.bgImg, /data:image\/svg\+xml/, `${stateTag} ${surfName}: layers .018 SVG noise (got ${surf.bgImg})`)
              assert.ok(surf.bgImg.includes(expectedBoostedPanelTint), `${stateTag} ${surfName}: applies boosted Option B tint ${expectedBoostedPanelTint} (got ${surf.bgImg})`)
            }
          } else {
            assert.equal(surf.bgImg, 'none', `${stateTag} ${surfName}: no-poster fallback has backgroundImage='none' (got ${surf.bgImg})`)
          }
        }
        assert.equal(styles.saPill.pillSeam, styles.saPill.pillBg, `${stateTag} .kode-subagents-pill syncs --kode-pill-seam with --kode-pill-bg (${styles.saPill.pillSeam} vs ${styles.saPill.pillBg})`)
        // P3-2: open dock elevates .kode-subagents-pill (z-index: 6) above .kode-subagents-panel (z-index: 5) so panel shadow never darkens pill
        assert.equal(styles.saPanel.zIndex, '5', `${stateTag} open .kode-subagents-panel z-index === '5'`)
        assert.equal(styles.saPill.zIndex, '6', `${stateTag} open .kode-subagents-dock[data-open] .kode-subagents-pill z-index === '6'`)

        // Also verify closed-dock .kode-subagents-pill keeps identical zero-blur & alpha/poster and resets z-index to 'auto'
        await ev(`document.getElementById('subagents-float-host').removeAttribute('data-open')`)
        const closedPill = await ev(`(() => {
          const cs = getComputedStyle(document.getElementById('sa-pill'));
          return { bg: cs.backgroundColor, bgImg: cs.backgroundImage, blur: cs.backdropFilter, zIndex: cs.zIndex, seam: cs.getPropertyValue('--kode-pill-seam').trim(), pillBg: cs.getPropertyValue('--kode-pill-bg').trim() };
        })()`)
        assert.equal(closedPill.blur, 'none', `${stateTag} closed .kode-subagents-pill: backdropFilter === 'none'`)
        if (isSnapshot) assert.match(closedPill.bgImg, /blob:/, `${stateTag} closed .kode-subagents-pill: keeps blurred-poster slice`)
        else assert.equal(closedPill.bgImg, 'none', `${stateTag} closed .kode-subagents-pill: no-poster backgroundImage === 'none'`)
        assert.equal(closedPill.zIndex, 'auto', `${stateTag} closed .kode-subagents-pill: z-index === 'auto'`)
        assert.ok(Math.abs(parseCssColor(closedPill.bg).a - 0.96) <= 0.015, `${stateTag} closed .kode-subagents-pill safe base alpha=0.96`)
        assert.equal(closedPill.seam, closedPill.pillBg, `${stateTag} closed .kode-subagents-pill syncs --kode-pill-seam === --kode-pill-bg`)
        await ev(`(() => {
          document.getElementById('subagents-float-host').setAttribute('data-open', '');
          document.body.offsetHeight;
          for (const a of document.getAnimations()) {
            if ('transitionProperty' in a) { try { a.finish(); } catch {} }
          }
        })()`)

        // 2. Non-regression check: div[data-menu-material] & [data-approval-key] retain their existing blur / motion / snapshot rules
        if (mode === 'static') {
          assert.match(styles.ctrlMenuMat.blur, /blur\(28px\)/, `${stateTag}: div[data-menu-material] > .material retains blur(28px) when no snapshot is active`)
          assert.match(styles.ctrlApproval.blur, /blur\(26px\)/, `${stateTag}: [data-approval-key] card retains blur(26px) when no snapshot is active`)
        } else if (isSnapshot) {
          assert.equal(styles.bodyGlassAttr, 'snapshot', `${stateTag}: body enters data-kode-scene-glass="snapshot"`)
          assert.match(styles.bodyPosterVar, /blob:/, `${stateTag}: body carries --kode-glass-blurred-poster blob URL`)
          assert.match(styles.ctrlMenuMat.bgImg, /blob:/, `${stateTag}: div[data-menu-material] > .material receives blurred-poster blob slice`)
          assert.match(styles.ctrlApproval.bgImg, /blob:/, `${stateTag}: [data-approval-key] card receives blurred-poster blob slice`)
          assert.equal(styles.ctrlMenuMat.blur, 'none', `${stateTag}: div[data-menu-material] disables live GPU blur in snapshot`)
          assert.equal(styles.ctrlApproval.blur, 'none', `${stateTag}: [data-approval-key] disables live GPU blur in snapshot`)
        } else {
          assert.equal(styles.ctrlMenuMat.blur, 'none', `${stateTag}: div[data-menu-material] disables live blur in motion-fallback`)
        }

        // 3. Real rendered PNG pixel contrast check while scrolling high-contrast #000000 & #ffffff text bands directly underneath all 3 surfaces!
        // Scroll through 2 offsets (0px and 36px — half a 72px black+white band cycle) so every probe experiences BOTH pure #000000 AND pure #ffffff underlying scrolled bands!
        const badgeKeys = [
          'stat-running', 'stat-awaiting', 'stat-done', 'stat-failed',
          'tag-running', 'tag-awaiting', 'tag-done', 'tag-failed', 'tag-subagent', 'tag-session',
        ]
        const minContrast = {
          spPri: Infinity, spSec: Infinity, spTert: Infinity,
          saPri: Infinity, saSec: Infinity, saTert: Infinity,
          pillPri: Infinity, pillSec: Infinity, pillTert: Infinity,
        }
        const minBadgeContrast = Object.fromEntries(badgeKeys.map(k => [k, Infinity]))
        const scrollPngs = []
        let lastProbes = null
        for (const scrollTop of [0, 36]) {
          const p = await ev(`(() => {
            document.getElementById('scroller').scrollTop = ${scrollTop};
            document.body.offsetHeight;
            for (const a of document.getAnimations()) {
              if ('transitionProperty' in a) { try { a.finish(); } catch {} }
              else { try { a.pause(); a.currentTime = 0; } catch {} }
            }
            const center = id => {
              const r = document.getElementById(id).getBoundingClientRect();
              return { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
            };
            const badges = Object.fromEntries(${JSON.stringify(badgeKeys)}.map(k => [k, {
              ink: center('sw-' + k),
              bg: center('bg-' + k),
            }]));
            return {
              bgSp: center('bg-sp'),
              bgStandalone: center('bg-standalone'),
              bgSaPanel: center('bg-sa-panel'),
              bgSaPill: center('bg-sa-pill'),
              swSpPri: center('sw-sp-pri'),
              swSpSec: center('sw-sp-sec'),
              swSpTert: center('sw-sp-tert'),
              swStandalonePri: center('sw-standalone-pri'),
              swStandaloneSec: center('sw-standalone-sec'),
              swSaPri: center('sw-sa-pri'),
              swSaSec: center('sw-sa-sec'),
              swSaTert: center('sw-sa-tert'),
              swSaHint: center('sw-sa-hint'),
              swPillPri: center('sw-pill-pri'),
              swPillSec: center('sw-pill-sec'),
              swPillTert: center('sw-pill-tert'),
              badges,
            };
          })()`)
          const png = await shotPng()
          scrollPngs.push(png)
          lastProbes = p

          // Sample across vertical span of each surface's bg-probe (which spans across underlying scrolled black/white bands)
          const sampleWorstBg = (probe, inkPx) => {
            let worst = Infinity
            for (let dy = -10; dy <= 10; dy += 4) {
              const bgPx = png.pixel(probe.x, probe.y + dy)
              worst = Math.min(worst, contrastRatio(inkPx, bgPx))
            }
            return worst
          }

          const spPriInk = png.pixel(p.swSpPri.x, p.swSpPri.y)
          const spSecInk = png.pixel(p.swSpSec.x, p.swSpSec.y)
          const spTertInk = png.pixel(p.swSpTert.x, p.swSpTert.y)
          minContrast.spPri = Math.min(minContrast.spPri, sampleWorstBg(p.bgSp, spPriInk), sampleWorstBg(p.bgStandalone, png.pixel(p.swStandalonePri.x, p.swStandalonePri.y)))
          minContrast.spSec = Math.min(minContrast.spSec, sampleWorstBg(p.bgSp, spSecInk), sampleWorstBg(p.bgStandalone, png.pixel(p.swStandaloneSec.x, p.swStandaloneSec.y)))
          minContrast.spTert = Math.min(minContrast.spTert, sampleWorstBg(p.bgSp, spTertInk))

          const saPriInk = png.pixel(p.swSaPri.x, p.swSaPri.y)
          const saSecInk = png.pixel(p.swSaSec.x, p.swSaSec.y)
          const saTertInk = png.pixel(p.swSaTert.x, p.swSaTert.y)
          const saHintInk = png.pixel(p.swSaHint.x, p.swSaHint.y)
          minContrast.saPri = Math.min(minContrast.saPri, sampleWorstBg(p.bgSaPanel, saPriInk))
          minContrast.saSec = Math.min(minContrast.saSec, sampleWorstBg(p.bgSaPanel, saSecInk))
          minContrast.saTert = Math.min(minContrast.saTert, sampleWorstBg(p.bgSaPanel, saTertInk), sampleWorstBg(p.bgSaPanel, saHintInk))

          const pillPriInk = png.pixel(p.swPillPri.x, p.swPillPri.y)
          const pillSecInk = png.pixel(p.swPillSec.x, p.swPillSec.y)
          const pillTertInk = png.pixel(p.swPillTert.x, p.swPillTert.y)
          const samplePillWorst = inkPx => {
            let worst = Infinity
            for (let dx = -10; dx <= 10; dx += 5) {
              for (let dy = -6; dy <= 6; dy += 6) {
                const bgPx = png.pixel(p.bgSaPill.x + dx, p.bgSaPill.y + dy)
                worst = Math.min(worst, contrastRatio(inkPx, bgPx))
              }
            }
            return worst
          }
          minContrast.pillPri = Math.min(minContrast.pillPri, samplePillWorst(pillPriInk))
          minContrast.pillSec = Math.min(minContrast.pillSec, samplePillWorst(pillSecInk))
          minContrast.pillTert = Math.min(minContrast.pillTert, samplePillWorst(pillTertInk))

          for (const k of badgeKeys) {
            const bInk = png.pixel(p.badges[k].ink.x, p.badges[k].ink.y)
            for (const dx of [-3, 0, 3]) {
              const bBg = png.pixel(p.badges[k].bg.x + dx, p.badges[k].bg.y)
              minBadgeContrast[k] = Math.min(minBadgeContrast[k], contrastRatio(bInk, bBg))
            }
          }
        }

        for (const [k, ratio] of Object.entries(minContrast)) {
          assert.ok(ratio >= 4.5, `${stateTag} real PNG pixel contrast [${k}] over scrolling black/white text & worst-case ${worstWall} frame must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`)
        }
        for (const [k, ratio] of Object.entries(minBadgeContrast)) {
          assert.ok(ratio >= 4.5, `${stateTag} real PNG badge contrast [${k}] over scrolling black/white text & worst-case ${worstWall} frame must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`)
        }

        // Scheme 2 zero-bleed proof: in snapshot modes (opaque poster underneath .88/.86 tint), scrolling #000/#fff bands directly underneath produces 0% bleed (scroll pixel delta <= 1 on ALL 4 surfaces AND adjacent pixel gradient <= 1 on flat panel regions)!
        if (isSnapshot && scrollPngs.length === 2 && lastProbes) {
          const [png0, png36] = scrollPngs
          for (const [label, probe, checkGrad] of [
            ['sp', lastProbes.bgSp, true],
            ['standalone', lastProbes.bgStandalone, true],
            ['saPanel', lastProbes.bgSaPanel, true],
            ['saPill', lastProbes.bgSaPill, false],
          ]) {
            let maxScrollDelta = 0
            let maxAdjGrad = 0
            for (let dy = -8; dy <= 8; dy++) {
              const a = png0.pixel(probe.x, probe.y + dy)
              const b = png36.pixel(probe.x, probe.y + dy)
              maxScrollDelta = Math.max(maxScrollDelta, Math.abs(a.r - b.r), Math.abs(a.g - b.g), Math.abs(a.b - b.b))
              if (checkGrad && dy > -8) {
                const prev = png0.pixel(probe.x, probe.y + dy - 1)
                maxAdjGrad = Math.max(maxAdjGrad, Math.abs(a.r - prev.r), Math.abs(a.g - prev.g), Math.abs(a.b - prev.b))
              }
            }
            assert.ok(maxScrollDelta <= 1, `${stateTag} ${label}: 0% scrolling text bleed-through over opaque poster (maxScrollDelta=${maxScrollDelta})`)
            if (checkGrad) {
              assert.ok(maxAdjGrad <= 1, `${stateTag} ${label}: zero sharp underlying text edge bleed (maxAdjGrad=${maxAdjGrad})`)
            }
          }
        }

        measuredMatrix.push({
          state: stateTag,
          badges: Object.fromEntries(Object.entries(minBadgeContrast).map(([k, v]) => [k, Number(v.toFixed(2))])),
          panelBg: styles.asidePanel.bg,
          saPanelBg: styles.saPanel.bg,
          saPillBg: styles.saPill.bg,
          blur: `${styles.asidePanel.blur} / ${styles.saPanel.blur} / ${styles.saPill.blur}`,
          bgImg: `${styles.asidePanel.bgImg} / ${styles.saPanel.bgImg} / ${styles.saPill.bgImg}`,
          spContrast: `${minContrast.spPri.toFixed(2)} / ${minContrast.spSec.toFixed(2)} (tert ${minContrast.spTert.toFixed(2)})`,
          saContrast: `${minContrast.saPri.toFixed(2)} / ${minContrast.saSec.toFixed(2)} (tert ${minContrast.saTert.toFixed(2)})`,
          pillContrast: `${minContrast.pillPri.toFixed(2)} / ${minContrast.pillSec.toFixed(2)} (chev ${minContrast.pillTert.toFixed(2)})`,
        })
      }
    }

    assert.equal(measuredMatrix.length, 8, 'measured all 8 {light, dark} x {static, static-snapshot, motion-fallback, motion-snapshot} states')
    t.diagnostic(JSON.stringify(measuredMatrix.map(r => ({ state: r.state, spContrast: r.spContrast, saContrast: r.saContrast, pillContrast: r.pillContrast }))))

    // 4. Accessibility fallbacks (prefers-reduced-transparency: reduce & prefers-contrast: more) across light/dark x {static, static-snapshot, motion-fallback, motion-snapshot} (P3-1) + solid >=4.5:1 badges
    const badgeElemIds = [
      'b-stat-running', 'b-stat-awaiting', 'b-stat-done', 'b-stat-failed',
      'b-tag-running', 'b-tag-awaiting', 'b-tag-done', 'b-tag-failed', 'b-tag-subagent', 'b-tag-session',
    ]
    const badgeProbeKeys = [
      'stat-running', 'stat-awaiting', 'stat-done', 'stat-failed',
      'tag-running', 'tag-awaiting', 'tag-done', 'tag-failed', 'tag-subagent', 'tag-session',
    ]
    for (const feature of [
      { name: 'prefers-reduced-transparency', value: 'reduce', expectBorder: false },
      { name: 'prefers-contrast', value: 'more', expectBorder: true },
    ]) {
      await cdp('Emulation.setEmulatedMedia', { features: [{ name: feature.name, value: feature.value }] })
      for (const theme of ['light', 'dark']) {
        for (const mode of ['static', 'static-snapshot', 'motion-fallback', 'motion-snapshot']) {
          await ev(`window.__setState({ theme: ${JSON.stringify(theme)}, mode: ${JSON.stringify(mode)}, wallColor: ${JSON.stringify(theme === 'light' ? '#000000' : '#ffffff')}, scrollTop: 18, pillOpen: true })`)
          const a11y = await ev(`(() => {
            const ids = ['aside-panel', 'standalone-panel', 'sa-panel', 'sa-pill'];
            const center = id => {
              const r = document.getElementById(id).getBoundingClientRect();
              return { x: Math.round((r.left + r.right) / 2), y: Math.round((r.top + r.bottom) / 2) };
            };
            return {
              surfaces: Object.fromEntries(ids.map(id => {
                const cs = getComputedStyle(document.getElementById(id));
                return [id, {
                  bg: cs.backgroundColor,
                  bgImg: cs.backgroundImage,
                  blur: cs.backdropFilter,
                  bw: parseFloat(cs.borderTopWidth) || 0,
                  pillSeam: cs.getPropertyValue('--kode-pill-seam').trim(),
                }];
              })),
              badges: Object.fromEntries(${JSON.stringify(badgeElemIds)}.map(id => {
                const cs = getComputedStyle(document.getElementById(id));
                return [id, { bg: cs.backgroundColor, color: cs.color }];
              })),
              badgeProbes: Object.fromEntries(${JSON.stringify(badgeProbeKeys)}.map(k => [k, {
                ink: center('sw-' + k),
                bg: center('bg-' + k),
              }])),
            };
          })()`)
          for (const [id, st] of Object.entries(a11y.surfaces)) {
            assert.equal(st.blur, 'none', `${feature.name} ${theme}/${mode} ${id}: backdropFilter === 'none'`)
            assert.equal(st.bgImg, 'none', `${feature.name} ${theme}/${mode} ${id}: backgroundImage === 'none'`)
            assert.equal(parseCssColor(st.bg).a, 1, `${feature.name} ${theme}/${mode} ${id}: reverts to 100% solid opaque fill (got ${st.bg})`)
            if (feature.expectBorder) {
              assert.equal(st.bw, 1, `${feature.name} ${theme}/${mode} ${id}: enforces 1px solid high-contrast border`)
            }
          }
          assert.equal(parseCssColor(a11y.surfaces['sa-pill'].pillSeam).a, 1, `${feature.name} ${theme}/${mode} sa-pill: --kode-pill-seam is solid opaque`)
          for (const [id, bst] of Object.entries(a11y.badges)) {
            assert.equal(parseCssColor(bst.bg).a, 1, `${feature.name} ${theme}/${mode} ${id}: badge reverts to 100% solid opaque fill (got ${bst.bg})`)
          }
          const a11yPng = await shotPng()
          for (const [k, bp] of Object.entries(a11y.badgeProbes)) {
            const ratio = contrastRatio(a11yPng.pixel(bp.ink.x, bp.ink.y), a11yPng.pixel(bp.bg.x, bp.bg.y))
            assert.ok(ratio >= 4.5, `${feature.name} ${theme}/${mode} real PNG badge contrast [${k}] must be >= 4.5:1 (got ${ratio.toFixed(2)}:1)`)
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
