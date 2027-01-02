/**
 * Headless Chrome regression suite for Partner Liquid Glass Topbar under narrow viewports
 * and expanded Floating Right Sidebar (45% / 55% / 600px + AppFrame minmax(0px, rightbarMax) shrink).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as headlessChrome from './headless-chrome.js'
import { readSection } from '../scripts/client-section.js'
import { createPartnerTopbarLayout } from '../src/partner-topbar-layout.js'

const { launchHeadlessChrome, resolveChrome } = headlessChrome
const skipChrome = !resolveChrome()
  ? 'headless Chrome is not installed'
  : launchHeadlessChrome ? false : 'test/headless-chrome.js does not export launchHeadlessChrome()'

const stylesSource = readSection('styles.js')
const agentClientEntry = readFileSync(new URL('../src/agent-client.js', import.meta.url), 'utf8')
const topbarSource = readFileSync(new URL('../src/agent-client/partner-topbar.js', import.meta.url), 'utf8')

function extractPartnerTopbarCss() {
  const marker = '/* Genre II · Liquid Glass floating dual-island partner topbar (partner sessions only). */'
  const start = stylesSource.indexOf(marker)
  assert.ok(start >= 0, 'styles.js contains the Genre II partner topbar CSS section')
  const end = stylesSource.indexOf('\n`\n', start)
  assert.ok(end > start, 'styles.js terminates the template block after the Genre II CSS section')
  return stylesSource.slice(start, end)
}

function extractSceneAndFrameCss() {
  const rightbarMarker = '/* Right Tool Sidebar P0 Top 1:'
  const start = stylesSource.indexOf(rightbarMarker)
  const end = stylesSource.indexOf('/* Genre II · Liquid Glass floating dual-island partner topbar', start)
  assert.ok(start >= 0 && end > start, 'styles.js contains Right Tool Sidebar + Floating Frame CSS')
  return stylesSource.slice(start, end)
}

test('static contract: avatar stays 24x24 across all tiers, left island protects avatar min-width, and parseFloatingRightbarInset respects actual rightbar width', () => {
  const css = extractPartnerTopbarCss()
  assert.match(topbarSource, /const avatarSize = 24\b/, 'PartnerLiquidGlassHeader renders 24px BotAvatar across all width tiers')
  assert.doesNotMatch(topbarSource, /compactAvatar \? 20 : 24/, 'removes 20px avatar downscale in PartnerLiquidGlassHeader')
  assert.match(css, /\.kode-pg-avatar\{[^}]*width:24px;[^}]*height:24px;[^}]*min-width:24px;[^}]*min-height:24px;[^}]*flex:0 0 24px;/, '.kode-pg-avatar locks 24x24 flex:0 0 24px dimensions')
  assert.doesNotMatch(css, /\.kode-pg-avatar\{\s*width:20px;/, 'CSS tiers never shrink .kode-pg-avatar below 24px')
  assert.match(css, /:has\(\[data-kode-partner-topbar\]\)\{[^}]*left:var\(--kode-header-drag-start,256px\);[^}]*margin-inline-start:0;\s*margin-inline-end:0;/, 'resets inherited margin-inline-end on absolute partner header so --kode-float-right-inset is never subtracted twice')
  assert.match(css, /@container kode-pg-bar \(max-width:168px\)/, 'defines progressive @container collapse to compact icon segmented tabs')
  assert.match(agentClientEntry, /function parseFloatingRightbarInset\(frame\)[\s\S]*?getBoundingClientRect\?\.\(\)\.width[\s\S]*?--dsh-sidebar-right-panel-width/, 'parseFloatingRightbarInset prefers actual rendered push panel width over unconstrained rightbarMax')
})

test('headless Chrome: full viewport x left-sidebar x rightbar (45% / 55% / 600px + AppFrame resize shrink) matrix preserves >=24px unclipped avatar and zero island/sidebar overlap', { skip: skipChrome, timeout: 90000 }, async t => {
  const syncFnStart = agentClientEntry.indexOf('  function parseFloatingSidebarExpandedWidth(')
  const syncFnEnd = agentClientEntry.indexOf('  return { inject:', syncFnStart)
  assert.ok(syncFnStart >= 0 && syncFnEnd > syncFnStart, 'extracts installFloatingSidebarWidthSync from agent-client.js')
  const syncFnSource = agentClientEntry.slice(syncFnStart, syncFnEnd)

  const frameCss = extractSceneAndFrameCss()
  const partnerCss = extractPartnerTopbarCss()

  const html = `<!doctype html>
<html data-kode-embed="1" data-kode-platform="macos">
<head>
<meta charset="utf-8">
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
  }
  :root, body {
    --dsw-alias-bg-base: #0f172a;
    --dsw-alias-bg-layer-1: #1e293b;
    --dsw-alias-bg-layer-2: #1e293b;
    --dsw-alias-bg-module-platform: #1e293b;
    --dsw-specific-sidebar-fill: #111827;
    --dsw-alias-label-primary: #f8fafc;
    --dsw-alias-label-secondary: #cbd5e1;
    --dsw-alias-label-tertiary: #94a3b8;
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.09);
  }
  #root, [data-slot="root"] { width: 100%; height: 100%; overflow: hidden; }
  .AppFrame_frame {
    position: relative; display: grid;
    grid-template-columns: 280px minmax(0, 1fr) 0px;
    grid-template-rows: minmax(0, 1fr);
    width: 100%; height: 100%; overflow: hidden;
  }
  .AppFrame_sidebarCol { grid-column: 1; grid-row: 1; min-width: 0; }
  .AppFrame_centerCol { grid-column: 2; grid-row: 1; min-width: 0; position: relative; display: flex; flex-direction: column; overflow: hidden; }
  .AppFrame_rightbarCol { grid-column: 3; grid-row: 1; min-width: 0; position: relative; }
  [data-phase] { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
  [data-conversation-content] {
    position: relative; flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden;
    background: linear-gradient(135deg, #1d4ed8 0%, #4338ca 48%, #6d28d9 100%);
  }
  [data-conversation-scroll] { position: relative; z-index: 1; flex: 1; min-height: 0; overflow-y: auto; }
  [data-sidebar-right-panel="push"] {
    position: absolute; top: 0; right: 0; bottom: 0;
    width: var(--dsh-sidebar-right-panel-width, 0px);
    height: 100%; display: flex; flex-direction: column;
  }
  [data-sidebar-right-panel="push"]:not([data-sidebar-right-open]) {
    width: 0; overflow: hidden; pointer-events: none;
  }
  [data-dockkit-surface], [data-dockkit-host="dock"] {
    width: 100%; height: 100%; display: flex; flex-direction: column;
  }
  [data-dockkit-pane] { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  [data-dockkit-strip] {
    height: 38px; display: flex; align-items: center; justify-content: space-between;
    padding: 0 12px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary);
  }
  [data-dockkit-pane-body] {
    flex: 1; min-height: 0; padding: 12px; font-size: 12px; color: var(--dsw-alias-label-secondary);
  }
  .sb-mock-header {
    padding: 10px 12px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary);
    display: flex; align-items: center; justify-content: space-between;
  }
  .avatar-inner {
    width: 24px; height: 24px; border-radius: 50%;
    background: radial-gradient(circle at 32% 28%, #fde047 0%, #f97316 55%, #7c3aed 100%);
    display: flex; align-items: center; justify-content: center;
    color: #fff; font-size: 11px; font-weight: 700;
  }
  .kode-slot-btn {
    display: inline-flex; align-items: center; justify-content: center;
    border: 0; padding: 0 5px; font: inherit; font-size: 11.5px; cursor: pointer;
  }
  ${frameCss}
  ${partnerCss}
</style>
</head>
<body data-ds-dark-theme="">
  <div id="root"><div data-slot="root">
    <div id="frame" class="AppFrame_frame">
      <div id="sidebar-col" class="AppFrame_sidebarCol">
        <div data-slot="sidebar">
          <div class="Sidebar_root">
            <div class="sb-mock-header"><span>Kode</span><button type="button" data-sidebar-toggle="">◧</button></div>
          </div>
        </div>
      </div>
      <div id="center-col" class="AppFrame_centerCol">
        <div id="phase" data-phase="active" data-kode-topbar="partner">
          <div data-slot="conversation.header" style="display:contents">
            <header id="partner-header" data-window-drag="">
              <div data-conversation-header-leading=""><div data-slot="conversation.header.leading" style="display:contents"></div></div>
              <div data-slot="conversation.session.header" style="display:contents">
                <div id="pg-bar" class="kode-pg-bar" data-kode-partner-topbar="" data-width-tier="full" data-partner-session="main">
                  <div id="pg-left" class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                    <span id="pg-avatar" class="kode-pg-avatar" title="小研 · 架构搭档"><span class="avatar-inner">研</span></span>
                    <nav id="pg-identity" class="kode-pg-identity" aria-label="小研 · 架构搭档">
                      <span class="kode-pg-crumb-seg is-current">
                        <span id="pg-name" class="kode-pg-name">小研 · 架构搭档</span>
                      </span>
                    </nav>
                    <span id="pg-status" class="kode-pg-status" data-tone="running">运行中</span>
                    <div id="pg-seg" class="kode-pg-seg" role="tablist" data-conversation-tabs="">
                      <button type="button" role="tab" class="kode-pg-seg-btn is-active" data-view-id="chat" aria-label="对话">对话</button>
                      <button type="button" role="tab" class="kode-pg-seg-btn" data-view-id="kode-bot-settings" aria-label="设置">设置</button>
                    </div>
                  </div>
                  <div id="pg-spacer" class="kode-pg-drag-spacer" data-window-drag="" aria-hidden="true"></div>
                  <div class="kode-pg-right-wrap">
                    <div id="pg-tools" class="kode-pg-island kode-pg-tools" data-window-drag-exclude="" data-fold-mode="none" data-overflow-open="false">
                      <div id="pg-tray" class="kode-pg-tools-tray" data-tray-mode="none" data-tray-open="false">
                        <span class="kode-pg-slot kode-pg-slot-actions">
                          <button type="button" class="kode-slot-btn" data-slot-id="subagents">2</button>
                          <button type="button" class="kode-slot-btn" data-slot-id="terminal">&gt;_</button>
                        </span>
                        <span id="pg-util-group" class="kode-pg-utilities-group" data-utilities-folded="false" data-utilities-open="false">
                          <span class="kode-pg-slot kode-pg-slot-utilities">
                            <button type="button" class="kode-slot-btn" data-slot-id="session-panel">P</button>
                          </span>
                          <span class="kode-pg-slot kode-pg-slot-corner" data-conversation-header-corner="">
                            <button type="button" class="kode-slot-btn" data-slot-id="sidebar-right">◨</button>
                          </span>
                        </span>
                      </div>
                      <button id="pg-overflow" type="button" class="kode-pg-glass-btn kode-pg-overflow-btn" data-kode-pg-overflow="" style="display:none">≡</button>
                      <button id="pg-more" type="button" class="kode-pg-glass-btn kode-pg-more-btn" data-slot-id="entry-customization" data-kode-pg-more="">⋯</button>
                    </div>
                  </div>
                </div>
              </div>
            </header>
          </div>
          <div id="conv" data-conversation-content="" data-content-phase="active" data-kode-scene="aurora">
            <div data-conversation-scroll=""></div>
          </div>
        </div>
      </div>
      <div id="rightbar-col" class="AppFrame_rightbarCol" data-rightbar-col="">
        <div data-sidebar-right-session="sess-active">
          <div id="rightbar-panel" data-sidebar-right-panel="push" data-sidebar-right-open="">
            <div data-dockkit-surface="">
              <div data-dockkit-host="dock" data-dockkit-column="0">
                <section id="rb-pane" data-dockkit-pane="p1" data-dockkit-column="0">
                  <div data-dockkit-strip="p1"><span>Files · Terminal</span><span>⤢  ◨</span></div>
                  <div data-dockkit-pane-body="">Right Tool Sidebar</div>
                </section>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div></div>
  <script>
    ${syncFnSource}
    const L = (${createPartnerTopbarLayout.toString()})();
    installFloatingSidebarWidthSync({ effect(fn) { return fn() } });

    const bar = document.getElementById('pg-bar');
    const syncTier = width => {
      const w = Math.round(width || bar.getBoundingClientRect().width || 0);
      if (w <= 0) return;
      const tier = L.widthTier(w);
      const fold = L.foldMode(tier);
      const trayMode = fold.foldActions && fold.foldUtilities ? 'all' : (fold.foldUtilities ? 'utilities' : 'none');
      const hasFold = Boolean(fold.foldActions || fold.foldUtilities);
      bar.setAttribute('data-width-tier', tier);
      document.getElementById('pg-tools').setAttribute('data-fold-mode', trayMode);
      document.getElementById('pg-tray').setAttribute('data-tray-mode', trayMode);
      document.getElementById('pg-util-group').setAttribute('data-utilities-folded', trayMode === 'utilities' ? 'true' : 'false');
      document.getElementById('pg-overflow').style.display = hasFold ? '' : 'none';
    };
    const ro = new ResizeObserver(entries => {
      for (const e of entries) {
        const box = Array.isArray(e.borderBoxSize) ? e.borderBoxSize[0] : e.borderBoxSize;
        syncTier(box?.inlineSize ?? e.contentRect?.width ?? 0);
      }
    });
    ro.observe(bar, { box: 'border-box' });

    window.__applyMatrixState = ({ vw, leftOpen, rightSpec, mode }) => {
      const frame = document.getElementById('frame');
      const sbRoot = frame.querySelector('[data-slot="sidebar"] > div');
      const panel = document.getElementById('rightbar-panel');
      if (leftOpen) {
        frame.removeAttribute('data-sidebar-collapsed');
        sbRoot.classList.remove('Sidebar_collapsed');
      } else {
        frame.setAttribute('data-sidebar-collapsed', '');
        sbRoot.classList.add('Sidebar_collapsed');
      }
      const sbTrack = leftOpen ? 280 : 0;
      const requestedRight = rightSpec === '45%' ? Math.round(vw * 0.45)
        : rightSpec === '55%' ? Math.round(vw * 0.55)
        : Number(rightSpec);

      if (mode === 'appframe') {
        // Real upstream AppFrame.tsx + columns.ts contract:
        // gridTemplateColumns carries unconstrained rightbarMax (up to 0.7 * vw),
        // while SidebarPanel receives clamped normal.rightbar (protecting CENTER_MIN = 400).
        const rightbarMax = Math.min(Math.round(vw * 0.7), Math.max(300, requestedRight));
        const available = vw - sbTrack - 400;
        const normalRight = available < 300 ? 0 : Math.min(available, rightbarMax);
        if (normalRight === 0) {
          frame.setAttribute('data-rightbar-collapsed', '');
          frame.style.gridTemplateColumns = \`\${sbTrack}px minmax(0px, 1fr) minmax(0px, 0px)\`;
          panel.removeAttribute('data-sidebar-right-open');
          panel.style.setProperty('--dsh-sidebar-right-panel-width', '0px');
        } else {
          frame.removeAttribute('data-rightbar-collapsed');
          frame.style.gridTemplateColumns = \`\${sbTrack}px minmax(400px, 1fr) minmax(0px, \${rightbarMax}px)\`;
          panel.setAttribute('data-sidebar-right-open', '');
          panel.style.setProperty('--dsh-sidebar-right-panel-width', \`\${normalRight}px\`);
        }
      } else {
        // Direct unconstrained rightbar stress mode: force rightbar open at requestedRight
        // even on narrow 900x700 with left sidebar open!
        frame.removeAttribute('data-rightbar-collapsed');
        frame.style.gridTemplateColumns = \`\${sbTrack}px minmax(0px, 1fr) minmax(0px, \${requestedRight}px)\`;
        panel.setAttribute('data-sidebar-right-open', '');
        panel.style.setProperty('--dsh-sidebar-right-panel-width', \`\${requestedRight}px\`);
      }
      document.body.offsetHeight;
      for (const a of document.getAnimations()) a.finish();
      syncTier();
    };

    window.__measureTopbar = () => {
      for (const a of document.getAnimations()) a.finish();
      syncTier();
      document.body.offsetHeight;
      const rect = id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return {
          left: +r.left.toFixed(1),
          top: +r.top.toFixed(1),
          right: +r.right.toFixed(1),
          bottom: +r.bottom.toFixed(1),
          width: +r.width.toFixed(1),
          height: +r.height.toFixed(1),
        };
      };
      const header = document.getElementById('partner-header');
      const leftEl = document.getElementById('pg-left');
      const toolsEl = document.getElementById('pg-tools');
      const frame = document.getElementById('frame');
      const rightOpen = !frame.hasAttribute('data-rightbar-collapsed');
      const visibleControls = [...header.querySelectorAll('button, .kode-pg-avatar')].filter(el => {
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0.5 && r.height > 0.5 && r.top >= -5 && r.left >= -5;
      });
      const controlOverlaps = [];
      for (let i = 0; i < visibleControls.length; i++) {
        for (let j = i + 1; j < visibleControls.length; j++) {
          if (visibleControls[i].contains(visibleControls[j]) || visibleControls[j].contains(visibleControls[i])) continue;
          const a = visibleControls[i].getBoundingClientRect();
          const b = visibleControls[j].getBoundingClientRect();
          const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (dx > 0.5 && dy > 0.5) {
            controlOverlaps.push({ a: visibleControls[i].id || visibleControls[i].className, b: visibleControls[j].id || visibleControls[j].className, dx: +dx.toFixed(1) });
          }
        }
      }
      return {
        tier: document.getElementById('pg-bar').getAttribute('data-width-tier'),
        rightInsetVar: frame.style.getPropertyValue('--kode-float-right-inset'),
        rightOpen,
        sidebar: rect('sidebar-col'),
        header: rect('partner-header'),
        bar: rect('pg-bar'),
        leftIsland: rect('pg-left'),
        rightIsland: rect('pg-tools'),
        avatar: rect('pg-avatar'),
        rbPanel: rect('rightbar-panel'),
        rbPane: rect('rb-pane'),
        headerOverflowX: +(header.scrollWidth - header.clientWidth).toFixed(1),
        leftOverflowX: +(leftEl.scrollWidth - leftEl.clientWidth).toFixed(1),
        toolsOverflowX: +(toolsEl.scrollWidth - toolsEl.clientWidth).toFixed(1),
        controlOverlaps,
      };
    };
  </script>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-topbar-narrow-rb-' })
  t.after(() => chrome.close())
  const targets = await fetch(`http://127.0.0.1:${chrome.port}/json/list`).then(r => r.json())
  const pageTarget = targets.find(item => item.type === 'page' && item.webSocketDebuggerUrl) ?? targets[0]
  assert.ok(pageTarget?.webSocketDebuggerUrl)
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true })
    ws.addEventListener('error', reject, { once: true })
  })
  t.after(() => ws.close())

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
  const evalJs = async expression => {
    const out = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (out.exceptionDetails) {
      throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    }
    return out.result?.value
  }
  const settle = () => evalJs('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))')

  await cdp('Page.enable')
  await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
  await settle()

  const viewports = [
    [1440, 900],
    [1280, 800],
    [1024, 768],
    [900, 700],
  ]
  const leftStates = [true, false]
  const rightSpecs = ['45%', '55%', 600]
  const visualStrips = []
  const matrixSummary = []

  for (const mode of ['appframe', 'direct']) {
    for (const [vw, vh] of viewports) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 2, mobile: false })
      for (const leftOpen of leftStates) {
        for (const rightSpec of rightSpecs) {
          const label = `${mode} ${vw}x${vh} left=${leftOpen ? 'open' : 'closed'} right=${rightSpec}`
          await evalJs(`window.__applyMatrixState(${JSON.stringify({ vw, leftOpen, rightSpec, mode })})`)
          await settle()
          const m = await evalJs('window.__measureTopbar()')

          // 1. Avatar >= 24x24 and 100% unclipped inside left island
          assert.ok(m.avatar.width >= 24 && m.avatar.height >= 24, `${label}: avatar must stay >=24x24 unclipped (got ${JSON.stringify(m.avatar)})`)
          assert.ok(m.avatar.left >= m.leftIsland.left + 2, `${label}: avatar left (${m.avatar.left}) stays inside leftIsland (${m.leftIsland.left})`)
          assert.ok(m.avatar.right <= m.leftIsland.right - 2, `${label}: avatar right (${m.avatar.right}) stays unclipped inside leftIsland (${m.leftIsland.right})`)

          // 2. Left and right islands never collide (clear gap >= 4px)
          assert.ok(
            m.leftIsland.right <= m.rightIsland.left - 4,
            `${label}: leftIsland.right (${m.leftIsland.right}) must be <= rightIsland.left - 4 (${m.rightIsland.left - 4})`,
          )

          // 3. Left island clears left floating sidebar
          assert.ok(
            m.leftIsland.left >= m.sidebar.right,
            `${label}: leftIsland.left (${m.leftIsland.left}) must clear sidebar.right (${m.sidebar.right})`,
          )

          // 4. Right island and left sidebar never overlap open floating rightbar
          if (m.rightOpen) {
            assert.ok(
              m.sidebar.right <= m.rbPane.left - 8,
              `${label}: left sidebar (${m.sidebar.right}) and floating rightbar (${m.rbPane.left}) must not overlap`,
            )
            assert.ok(
              m.rightIsland.right <= m.rbPane.left,
              `${label}: rightIsland.right (${m.rightIsland.right}) must stay left of floating rightbar (${m.rbPane.left})`,
            )
          }

          // 5. Zero horizontal overflow or control overlap
          assert.ok(m.headerOverflowX <= 1, `${label}: header has 0 horizontal overflow (delta=${m.headerOverflowX})`)
          assert.ok(m.leftOverflowX <= 1, `${label}: leftIsland has 0 horizontal overflow (delta=${m.leftOverflowX})`)
          assert.ok(m.toolsOverflowX <= 1, `${label}: rightIsland has 0 horizontal overflow (delta=${m.toolsOverflowX})`)
          assert.deepEqual(m.controlOverlaps, [], `${label}: 0 overlapping controls`)

          matrixSummary.push({
            mode,
            vp: `${vw}x${vh}`,
            left: leftOpen ? 'open' : 'closed',
            right: String(rightSpec),
            hdrW: m.header.width,
            avW: m.avatar.width,
            lLeft: m.leftIsland.left,
            lRight: m.leftIsland.right,
            rLeft: m.rightIsland.left,
            gap: +(m.rightIsland.left - m.leftIsland.right).toFixed(1),
            sbR: m.sidebar.right,
            rbL: m.rightOpen ? m.rbPane.left : null,
            tier: m.tier,
          })

          // Collect key narrow visual proof strips for /tmp/topbar-rightbar-narrow-check.png
          const shouldCapture = (
            (mode === 'appframe' && vw === 1280 && leftOpen && rightSpec === '55%')
            || (mode === 'appframe' && vw === 1024 && leftOpen && rightSpec === 600)
            || (mode === 'direct' && vw === 1024 && leftOpen && rightSpec === '55%')
            || (mode === 'direct' && vw === 900 && leftOpen && rightSpec === '45%')
            || (mode === 'direct' && vw === 900 && leftOpen && rightSpec === '55%')
            || (mode === 'direct' && vw === 900 && !leftOpen && rightSpec === 600)
          )
          if (shouldCapture) {
            const { data } = await cdp('Page.captureScreenshot', {
              format: 'png',
              clip: { x: 0, y: 0, width: vw, height: 84, scale: 1 },
            })
            visualStrips.push({
              title: `${label}  |  header=${m.header.width}px  avatar=${m.avatar.width}x${m.avatar.height}  gap=${+(m.rightIsland.left - m.leftIsland.right).toFixed(1)}px  tier=${m.tier}`,
              vw,
              b64: data,
            })
          }
        }
      }
    }
  }

  // Dynamic resize regression: open rightbar at 1728x1080 (rightbarMax=778px in gridTemplateColumns),
  // then shrink window to 1024x768 WITHOUT mutating gridTemplateColumns string (only --dsh-sidebar-right-panel-width & ResizeObserver update).
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1728, height: 1080, deviceScaleFactor: 1, mobile: false })
  await evalJs(`(() => {
    const frame = document.getElementById('frame');
    const panel = document.getElementById('rightbar-panel');
    frame.removeAttribute('data-sidebar-collapsed');
    frame.removeAttribute('data-rightbar-collapsed');
    frame.style.gridTemplateColumns = '280px minmax(400px, 1fr) minmax(0px, 778px)';
    panel.setAttribute('data-sidebar-right-open', '');
    panel.style.setProperty('--dsh-sidebar-right-panel-width', '778px');
  })()`)
  await settle()

  await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 1, mobile: false })
  await evalJs(`(() => {
    // Upstream AppFrame keeps gridTemplateColumns rightbarMax=717/600 while SidebarPanel clamps width to 1024 - 280 - 400 = 344px
    document.getElementById('rightbar-panel').style.setProperty('--dsh-sidebar-right-panel-width', '344px');
  })()`)
  await settle()
  const shrunk = await evalJs('window.__measureTopbar()')
  assert.equal(shrunk.rightInsetVar, 'calc(344px + 8px)', 'shrinking window updates --kode-float-right-inset to actual 344px panel width instead of stale 778px rightbarMax')
  assert.equal(shrunk.header.width, 1024 - 256 - 352, 'partner header spans full 416px center clearance after window shrink')
  assert.ok(shrunk.avatar.width >= 24 && shrunk.leftIsland.right <= shrunk.rightIsland.left - 4)

  // Render composite visual inspection sheet to /tmp/topbar-rightbar-narrow-check.png
  const sheetWidth = 1320
  const sheetHeight = 36 + visualStrips.length * 116
  await cdp('Emulation.setDeviceMetricsOverride', { width: sheetWidth, height: sheetHeight, deviceScaleFactor: 2, mobile: false })
  const sheetHtml = `<!doctype html><html><head><meta charset="utf-8"><style>
    body { margin: 0; padding: 16px 20px; background: #090d16; color: #e2e8f0; font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
    .row { margin-bottom: 14px; }
    .cap { margin-bottom: 4px; color: #93c5fd; font-weight: 600; }
    img { display: block; height: 84px; width: auto; max-width: 100%; border-radius: 8px; border: 1px solid rgba(255,255,255,.16); }
  </style></head><body>
    ${visualStrips.map(s => `<div class="row"><div class="cap">${s.title}</div><img src="data:image/png;base64,${s.b64}"></div>`).join('')}
  </body></html>`
  await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html: sheetHtml })
  await settle()
  const { data: sheetPngB64 } = await cdp('Page.captureScreenshot', { format: 'png' })
  const outPath = process.platform === 'win32'
    ? join(tmpdir(), 'topbar-rightbar-narrow-check.png')
    : '/tmp/topbar-rightbar-narrow-check.png'
  writeFileSync(outPath, Buffer.from(sheetPngB64, 'base64'))
  t.diagnostic(JSON.stringify(matrixSummary))
})
