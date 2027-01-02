import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  diskAgentClient,
  sceneSidebarCss,
  partnerCss,
  settingsCss,
  botProfileSource,
  paPartnerSource,
  paGovernanceSource,
] = await Promise.all([
  readAgentClientSource(),
  readText('../lib/agent-client.js').catch(() => null),
  readText('../src/agent-client/styles-scene-sidebar.css'),
  readText('../src/agent-client/styles-partner.css'),
  readText('../src/agent-client/styles-settings.css'),
  readText('../src/agent-client/bot-profile.js'),
  readText('../src/agent-client/pa-partner.js'),
  readText('../src/agent-client/pa-governance.js'),
])

test('static contracts: styles-scene-sidebar.css hides [data-width-handle] only when partner/PA settings mount inside [data-conversation-content]', () => {
  if (diskAgentClient !== null) {
    assert.equal(diskAgentClient, builtAgentClient, 'lib/agent-client.js must match build:client output')
  }

  const rulePattern = /\[data-conversation-content\]:has\(\.kode-bot-settings-view,\s*\.kode-bot-settings,\s*\.kode-pa-alter\)\s+\[data-width-handle\]\s*\{\s*display:\s*none\s*!important;\s*pointer-events:\s*none\s*!important;\s*\}/
  assert.match(sceneSidebarCss, rulePattern, 'styles-scene-sidebar.css declares minimal width-handle hide rule for partner & PA settings')
  assert.match(builtAgentClient, rulePattern, 'compiled agent-client embeds the width-handle hide rule')

  // Verify DOM mount hooks for Partner Settings and PA Substitute Settings remain aligned with the CSS selector
  assert.match(botProfileSource, /className:\s*'kode-settings-main kode-bot-settings-view'/, 'BotSessionSettingsView mounts .kode-bot-settings-view')
  assert.match(botProfileSource, /className:\s*'kode-settings-page kode-agent-settings kode-bot-settings'/, 'BotSettingsPage mounts .kode-bot-settings')
  assert.match(botProfileSource, /bot\.kind\s*===\s*'pa'\s*\?\s*PaSettingsPane\s*:\s*null/, 'BotSettingsPage delegates PA sessions to PaSettingsPane')
  assert.match(paPartnerSource, /function PaSettingsPane\([\s\S]*?PaAlterPanel/, 'PaSettingsPane mounts PaAlterPanel for PA substitute tabs')
  assert.match(paGovernanceSource, /className:\s*'kode-pa-tab-inner kode-pa-alter'/, 'PaAlterPanel mounts .kode-pa-alter')
})

const skipChrome = process.env.KODE_SKIP_CHROME_TESTS === '1' || !resolveChrome()

test('Headless Chrome: [data-width-handle] is visible, hoverable, and hit-testable in ordinary chat, and display:none + unreachable in partner & PA settings', { skip: skipChrome, timeout: 60000 }, async () => {
  const chrome = await launchHeadlessChrome({
    flags: [
      '--no-sandbox',
      '--disable-gpu',
      '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
    ],
    prefix: 'kode-hide-width-handle-',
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
    const evaluate = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
      assert.equal(res.exceptionDetails, undefined, JSON.stringify(res.exceptionDetails))
      return res.result.value
    }

    // Mirror exact upstream DSH AppFrame + ConversationRoot DOM order and CSS rules
    const html = `<!doctype html><html data-kode-platform="macos" data-kode-embed=""><head><meta charset="utf-8"><style>
      :root {
        --dsw-alias-bg-base: #ffffff;
        --dsw-alias-bg-module-platform: #f5f6f7;
        --dsw-alias-border-l2: rgba(15, 23, 42, 0.10);
        --dsw-alias-border-l3: rgba(15, 23, 42, 0.08);
        --dsw-alias-label-primary: #0f1115;
        --dsw-alias-label-secondary: #52575e;
        --dsw-alias-scrollbar-bg-l1: rgba(15, 23, 42, 0.28);
      }
      * { box-sizing: border-box; }
      html, body, #root, [data-slot="root"] { margin: 0; padding: 0; width: 1440px; height: 800px; overflow: hidden; }
      .AppFrame_frame { position: relative; display: grid; grid-template-columns: 280px minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); width: 100%; height: 100%; overflow: hidden; }
      .AppFrame_sidebarCol { grid-column: 1; grid-row: 1; min-width: 0; }
      .AppFrame_centerCol { grid-column: 2; grid-row: 1; min-width: 0; position: relative; display: flex; flex-direction: column; overflow: hidden; }
      .ConvRoot_root { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; overflow: hidden; }
      .ConvRoot_header { height: 48px; flex: none; }
      .ConvRoot_body {
        --dsh-chat-content-width-resolved: var(--dsh-chat-user-width, clamp(680px, calc(var(--dsh-conversation-column-width) * .64), 880px));
        --dsh-chat-content-width: var(--dsh-chat-content-width-resolved);
        --dsh-composer-side-clearance: 16px;
        --dsh-chat-end-inset: 0px;
        position: relative;
        display: flex;
        flex-direction: column;
        flex: 1;
        min-height: 0;
      }
      .ConvRoot_scrollBody {
        min-height: 0;
        flex: 1;
        display: flex;
        flex-direction: column;
        overflow-y: auto;
      }
      .ConvRoot_viewArea {
        display: flex;
        flex-direction: column;
        flex: 1 0 auto;
      }
      .ConvRoot_widthHandle {
        z-index: 0;
        cursor: col-resize;
        position: absolute;
        top: 0;
        bottom: 0;
      }
      .ConvRoot_widthHandle[data-side="left"] {
        right: calc(50% + var(--dsh-chat-end-inset, 0px) / 2 + var(--dsh-chat-content-width) / 2 + 24px);
        width: min(10px, calc((100% - var(--dsh-chat-end-inset, 0px) - var(--dsh-chat-content-width)) / 2 - 24px - 24px));
      }
      .ConvRoot_widthHandle[data-side="right"] {
        left: calc(50% - var(--dsh-chat-end-inset, 0px) / 2 + var(--dsh-chat-content-width) / 2 + 24px);
        width: min(10px, calc((100% + var(--dsh-chat-end-inset, 0px) - var(--dsh-chat-content-width)) / 2 - 24px - 24px));
      }
      .ConvRoot_widthHandle::after {
        content: "";
        background: linear-gradient(
          to bottom,
          transparent calc(var(--dsh-width-handle-pointer-y, 50%) - 36px),
          var(--dsw-alias-scrollbar-bg-l1) calc(var(--dsh-width-handle-pointer-y, 50%) - 8px),
          var(--dsw-alias-scrollbar-bg-l1) calc(var(--dsh-width-handle-pointer-y, 50%) + 8px),
          transparent calc(var(--dsh-width-handle-pointer-y, 50%) + 36px)
        );
        opacity: 0;
        pointer-events: none;
        border-radius: 2px;
        width: 2px;
        position: absolute;
        top: 0;
        bottom: 0;
      }
      .ConvRoot_widthHandle[data-side="left"]::after { right: 4px; }
      .ConvRoot_widthHandle[data-side="right"]::after { left: 4px; }
      @media (hover: hover) {
        .ConvRoot_widthHandle:hover::after { opacity: 1; }
      }
      ${sceneSidebarCss.replace(/\$\{[^}]+\}/g, '16')}
      ${partnerCss}
      ${settingsCss}
    </style></head><body>
      <div id="root"><div data-slot="root">
        <div id="frame" class="AppFrame_frame">
          <div id="sidebar-col" class="AppFrame_sidebarCol"></div>
          <div id="center-col" class="AppFrame_centerCol">
            <div id="conv-root" class="ConvRoot_root" data-phase="active">
              <header id="header" class="ConvRoot_header" data-window-drag=""></header>
              <div id="conv-content" class="ConvRoot_body" data-conversation-content="" data-content-phase="active"
                style="--dsh-conversation-column-width:1440px;--dsh-conversation-viewport-width:1440px;--kode-float-content-inset:252px;--kode-float-right-inset:0px;">
                <div id="scroll" class="ConvRoot_scrollBody" data-conversation-scroll="">
                  <div id="view-area" class="ConvRoot_viewArea">
                    <div id="chat-view" data-chat-flow="" style="width:760px;margin:0 auto;height:600px;">Ordinary conversation flow</div>
                  </div>
                  <div id="composer-seat" data-composer-seat="" style="height:96px;"></div>
                </div>
                <div data-slot-factory="conversation.widthControls" style="display:contents">
                  <div id="width-left" class="ConvRoot_widthHandle" data-side="left" data-width-handle="left"></div>
                  <div id="width-right" class="ConvRoot_widthHandle" data-side="right" data-width-handle="right"></div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div></div>
      <script>
        window.probeHandles = (probePoints) => {
          const readHandle = (id, pt) => {
            const el = document.getElementById(id);
            const cs = getComputedStyle(el);
            const after = getComputedStyle(el, '::after');
            const r = el.getBoundingClientRect();
            const cx = pt ? pt.x : Math.round(r.left + r.width / 2);
            const cy = pt ? pt.y : Math.round(r.top + r.height / 2);
            const hit = document.elementFromPoint(cx, cy);
            return {
              display: cs.display,
              pointerEvents: cs.pointerEvents,
              cursor: cs.cursor,
              afterOpacity: after.opacity,
              width: Math.round(r.width),
              height: Math.round(r.height),
              center: { x: cx, y: cy },
              hitId: hit ? (hit.id || hit.className || hit.tagName) : null,
              hitsHandle: Boolean(hit && (hit === el || hit.closest?.('[data-width-handle]'))),
            };
          };
          return {
            left: readHandle('width-left', probePoints?.left),
            right: readHandle('width-right', probePoints?.right),
          };
        };
        window.setViewMode = (mode) => {
          const viewArea = document.getElementById('view-area');
          if (mode === 'chat') {
            viewArea.innerHTML = '<div id="chat-view" data-chat-flow="" style="width:760px;margin:0 auto;height:600px;">Ordinary conversation flow</div>';
          } else if (mode === 'partner-settings') {
            viewArea.innerHTML = '<div id="settings-view" class="kode-settings-main kode-bot-settings-view" style="min-height:680px;"><div class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">Partner Settings</div></div>';
          } else if (mode === 'pa-partner-settings') {
            viewArea.innerHTML = '<div id="pa-settings-view" class="kode-settings-main kode-bot-settings-view" style="min-height:680px;"><div class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b"><section class="kode-pa-tab-scroll"><div class="kode-pa-tab-inner kode-pa-alter">PA Substitute Settings</div></section></div></div>';
          } else if (mode === 'pa-alter-standalone') {
            viewArea.innerHTML = '<section id="pa-alter-view" class="kode-pa-tab-scroll" style="min-height:680px;"><div class="kode-pa-tab-inner kode-pa-alter">Standalone PA Alter Settings</div></section>';
          }
        };
      </script>
    </body></html>`

    const moveAndSettle = async ({ x, y }) => {
      await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, pointerType: 'mouse' })
      await evaluate(`new Promise(r => requestAnimationFrame(() => {
        for (const anim of document.getAnimations({ subtree: true })) {
          try { anim.finish() } catch {}
        }
        requestAnimationFrame(r)
      }))`)
    }

    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 800, deviceScaleFactor: 1, mobile: false })
    await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
    await evaluate('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))')
    assert.equal(await evaluate("matchMedia('(hover: hover)').matches"), true, 'desktop hover media query active')

    // 1. Ordinary conversation: [data-width-handle] is visible, hit-testable via elementFromPoint, and responds to hover (<|> indicator opacity -> 1)
    const chatProbe = await evaluate('window.probeHandles()')
    for (const side of ['left', 'right']) {
      assert.equal(chatProbe[side].display, 'block', `ordinary chat ${side} handle is displayed`)
      assert.equal(chatProbe[side].pointerEvents, 'auto', `ordinary chat ${side} handle accepts pointer events`)
      assert.equal(chatProbe[side].cursor, 'col-resize', `ordinary chat ${side} handle exposes col-resize cursor`)
      assert.equal(chatProbe[side].width, 10, `ordinary chat ${side} handle has 10px interactive hit width`)
      assert.ok(chatProbe[side].height >= 700, `ordinary chat ${side} handle spans conversation height`)
      assert.equal(chatProbe[side].hitsHandle, true, `ordinary chat elementFromPoint hits ${side} width handle (got ${chatProbe[side].hitId})`)
    }

    await moveAndSettle(chatProbe.left.center)
    const leftHover = await evaluate('window.probeHandles()')
    assert.equal(leftHover.left.afterOpacity, '1', 'hovering left width handle in ordinary chat reveals ::after drag bar')

    await moveAndSettle(chatProbe.right.center)
    const rightHover = await evaluate('window.probeHandles()')
    assert.equal(rightHover.right.afterOpacity, '1', 'hovering right width handle in ordinary chat reveals ::after drag bar')

    const savedCenters = { left: chatProbe.left.center, right: chatProbe.right.center }

    // 2. Partner settings opened (.kode-bot-settings-view > .kode-bot-settings): both handles are display:none, pointer-events:none, and unreachable by elementFromPoint
    for (const mode of ['partner-settings', 'pa-partner-settings', 'pa-alter-standalone']) {
      await evaluate(`window.setViewMode(${JSON.stringify(mode)})`)
      await evaluate('new Promise(r => requestAnimationFrame(r))')
      await moveAndSettle(savedCenters.left)
      const settingsProbe = await evaluate(`window.probeHandles(${JSON.stringify(savedCenters)})`)
      for (const side of ['left', 'right']) {
        assert.equal(settingsProbe[side].display, 'none', `${mode}: ${side} handle has display: none`)
        assert.equal(settingsProbe[side].pointerEvents, 'none', `${mode}: ${side} handle has pointer-events: none`)
        assert.equal(settingsProbe[side].width, 0, `${mode}: ${side} handle collapses to 0 width`)
        assert.equal(settingsProbe[side].height, 0, `${mode}: ${side} handle collapses to 0 height`)
        assert.equal(settingsProbe[side].hitsHandle, false, `${mode}: elementFromPoint at ${side} flank must NOT hit [data-width-handle] (hit ${settingsProbe[side].hitId})`)
      }
    }

    // 3. Platform & layout mode invariance: drawer sidebar and Windows titlebar modes also hide handles in settings
    await evaluate(`(() => {
      window.setViewMode('partner-settings');
      document.getElementById('frame').setAttribute('data-sidebar-drawer', '');
    })()`)
    const drawerSettingsProbe = await evaluate(`window.probeHandles(${JSON.stringify(savedCenters)})`)
    assert.equal(drawerSettingsProbe.left.display, 'none', 'drawer mode hides left handle in settings')
    assert.equal(drawerSettingsProbe.right.display, 'none', 'drawer mode hides right handle in settings')
    assert.equal(drawerSettingsProbe.left.hitsHandle, false, 'drawer mode elementFromPoint does not hit left handle in settings')
    assert.equal(drawerSettingsProbe.right.hitsHandle, false, 'drawer mode elementFromPoint does not hit right handle in settings')

    await evaluate(`(() => {
      document.getElementById('frame').removeAttribute('data-sidebar-drawer');
      document.documentElement.setAttribute('data-windows-titlebar', '');
    })()`)
    const windowsSettingsProbe = await evaluate(`window.probeHandles(${JSON.stringify(savedCenters)})`)
    assert.equal(windowsSettingsProbe.left.display, 'none', 'windows titlebar mode hides left handle in settings')
    assert.equal(windowsSettingsProbe.right.display, 'none', 'windows titlebar mode hides right handle in settings')
    assert.equal(windowsSettingsProbe.left.hitsHandle, false, 'windows titlebar mode elementFromPoint does not hit left handle in settings')
    assert.equal(windowsSettingsProbe.right.hitsHandle, false, 'windows titlebar mode elementFromPoint does not hit right handle in settings')

    // 4. Returning from Partner Settings back to Ordinary Chat immediately restores both width handles
    await evaluate(`(() => {
      document.documentElement.removeAttribute('data-windows-titlebar');
      window.setViewMode('chat');
    })()`)
    await evaluate('new Promise(r => requestAnimationFrame(r))')
    const restoredProbe = await evaluate('window.probeHandles()')
    for (const side of ['left', 'right']) {
      assert.equal(restoredProbe[side].display, 'block', `restored chat ${side} handle is displayed again`)
      assert.equal(restoredProbe[side].pointerEvents, 'auto', `restored chat ${side} handle accepts pointer events again`)
      assert.equal(restoredProbe[side].width, 10, `restored chat ${side} handle regains 10px width`)
      assert.equal(restoredProbe[side].hitsHandle, true, `restored chat elementFromPoint hits ${side} width handle again`)
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
