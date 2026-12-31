import { readSection } from '../scripts/client-section.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { readAgentClientSource } from '../scripts/build-agent-client.js'

const source = await readAgentClientSource()
const stylesSource = readSection('styles.js')
const require = createRequire(import.meta.url)

function extractKodeCss(rawStylesJs) {
  const marker = 'style.textContent = `'
  const start = rawStylesJs.indexOf(marker)
  assert.ok(start >= 0, 'located style.textContent template start')
  const bodyStart = start + marker.length
  const bodyEnd = rawStylesJs.lastIndexOf('`')
  assert.ok(bodyEnd > bodyStart, 'located style.textContent template end')
  return rawStylesJs
    .slice(bodyStart, bodyEnd)
    .replaceAll('${sidebarIconSize}', '16')
    .replaceAll('${automationMask}', '')
    .replaceAll('${pluginMask}', '')
}

// Exact upstream @deepseek-ai/dsh-client-ui-session-panel section header rules
// (loaded dynamically from the installed package when node_modules is present,
// with a verbatim fallback so standalone worktrees also run deterministically).
function loadUpstreamSessionPanelCss() {
  try {
    const upstreamPath = require.resolve('@deepseek-ai/dsh-client-ui-session-panel/client')
    const bundle = readFileSync(upstreamPath, 'utf8')
    const match = bundle.match(/"src\/client\/SessionPanel\.module\.css":\{text:context=>`([\s\S]*?)`\}\}/)
    if (match?.[1]) return match[1]
  } catch {
    // Fall back to the verbatim @deepseek-ai/dsh-client-ui-session-panel@0.2.3-alpha.4 rules below.
  }
  return `
._4AvF3W_panel{width:300px;padding:6px 8px;border-radius:var(--dsw-radius-lg);color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-1);pointer-events:auto;box-sizing:border-box;position:relative}
._4AvF3W_section{--section-head-cursor:auto;--section-grip-opacity:0;--section-trailing-visibility:visible;padding:4px 0 6px;position:relative}
._4AvF3W_section[data-dragging]{opacity:.5}
._4AvF3W_section:not(:has(>._4AvF3W_body>[data-slot]>:not([data-slot-item]:empty))),._4AvF3W_section:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child:empty),._4AvF3W_section:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child>[data-slot-item]:empty):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]>:not([data-slot-item]:empty))){display:none}
._4AvF3W_section:nth-child(n+2 of ._4AvF3W_section:has(>._4AvF3W_head>._4AvF3W_grip):has(>._4AvF3W_body>[data-slot]>:not([data-slot-item]:empty)):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child:empty),:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child>[data-slot-item]:empty):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]>:not([data-slot-item]:empty))))){border-top:.5px solid var(--dsw-alias-border-l2);margin-top:2px;padding-top:8px}
._4AvF3W_head{min-height:24px;cursor:var(--section-head-cursor);align-items:center;gap:8px;padding:0 6px;display:flex;position:relative}
._4AvF3W_section:nth-child(n+2 of ._4AvF3W_section:has(>._4AvF3W_head>._4AvF3W_grip):has(>._4AvF3W_body>[data-slot]>:not([data-slot-item]:empty)):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child:empty),:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child>[data-slot-item]:empty):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]>:not([data-slot-item]:empty))))),._4AvF3W_section:nth-last-child(n+2 of ._4AvF3W_section:has(>._4AvF3W_head>._4AvF3W_grip):has(>._4AvF3W_body>[data-slot]>:not([data-slot-item]:empty)):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child:empty),:has(>._4AvF3W_body>[data-slot]>*>[data-slot]:only-child>[data-slot-item]:empty):not(:has(>._4AvF3W_body>[data-slot]>*>[data-slot]>:not([data-slot-item]:empty))))){--section-head-cursor:grab;--section-grip-opacity:1;--section-trailing-visibility:hidden}
._4AvF3W_title{min-width:0;color:var(--dsw-alias-label-secondary);font:var(--dsw-font-xxs-12);text-overflow:ellipsis;white-space:nowrap;flex:0 auto;margin:0;font-weight:500;overflow:hidden}
._4AvF3W_actions{flex:1 1000 0;justify-content:flex-end;align-items:center;gap:2px;min-width:0;display:inline-flex;overflow:hidden}
._4AvF3W_actions:has(>[data-slot]:empty){display:none}
._4AvF3W_grip{width:24px;height:24px;color:var(--dsw-alias-label-tertiary);opacity:0;pointer-events:none;justify-content:center;align-items:center;display:inline-flex;position:absolute;top:0;right:2px}
._4AvF3W_section[data-dragging] ._4AvF3W_grip{opacity:1}
._4AvF3W_section[data-dragging]>._4AvF3W_head>._4AvF3W_actions{visibility:hidden}
@media (hover:hover){._4AvF3W_head:hover>._4AvF3W_grip{opacity:var(--section-grip-opacity)}._4AvF3W_head:hover:has(>._4AvF3W_grip)>._4AvF3W_actions{visibility:var(--section-trailing-visibility)}}
`
}

async function withCdpPage(extraArgs, run) {
  const browser = await launchHeadlessChrome({ flags: [...extraArgs, '--disable-gpu', '--no-sandbox'], prefix: 'kode-board-header-chrome-' })
  let ws
  try {
    const port = browser.port
    const targets = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(10000) }).then(r => r.json())
    const page = targets.find(t => t.type === 'page') ?? targets[0]
    assert.ok(page?.webSocketDebuggerUrl, 'Chrome opened a debuggable page target')
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Chrome DevTools connection timed out')), 10000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Chrome DevTools connection failed')) }, { once: true })
    })
    let nextId = 0
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId
      const receive = event => {
        const msg = JSON.parse(String(event.data))
        if (msg.id !== id) return
        clearTimeout(timer)
        ws.removeEventListener('message', receive)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
      const timer = setTimeout(() => {
        ws.removeEventListener('message', receive)
        reject(new Error(`Chrome DevTools timed out on ${method}`))
      }, 10000)
      ws.addEventListener('message', receive)
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evaluate = async expression => {
      const response = await cdp('Runtime.evaluate', { expression, returnByValue: true })
      assert.equal(response.exceptionDetails, undefined, expression)
      return response.result.value
    }
    return await run({ cdp, evaluate })
  } finally {
    ws?.close()
    await browser.close()
  }
}

/** The section title keeps the full width of its text (nothing squeezes or truncates it) and ends before its action button. */
function assertTitleUnobstructed({ titleRect, titleNaturalWidth, btnRect }, label = 'section title') {
  assert.ok(titleRect.width > 0 && Math.abs(titleRect.width - titleNaturalWidth) <= 0.5 && titleRect.right <= btnRect.left,
    `${label} is unobstructed (width ${titleRect.width} vs text ${titleNaturalWidth}, right ${titleRect.right} <= ${btnRect.left})`)
}

function buildPanelFixtureHtml(kodeCss, upstreamCss) {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --dsw-alias-bg-base: #141518;
    --dsw-alias-bg-layer-1: #1b1d22;
    --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.08);
    --dsw-alias-label-primary: #eef0f2;
    --dsw-alias-label-secondary: #a9b1bd;
    --dsw-alias-label-tertiary: #727b88;
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.1);
    --dsw-alias-state-business-primary: #3d6ff5;
    --dsw-focus-ring-width: 2px;
    --dsw-focus-ring-color: #3d6ff5;
    --dsw-radius-sm: 6px;
    --dsw-radius-lg: 10px;
    --dsw-font-xxs-12: 500 12px/16px -apple-system, BlinkMacSystemFont, sans-serif;
    --dsw-font-xs-13: 400 13px/20px -apple-system, BlinkMacSystemFont, sans-serif;
    --dsh-scrollbar-width: 0px;
    --panel-clear: 40px;
    --panel-edge: 8px;
    --panel-min-width: 300px;
  }
  body { margin: 0; padding: 48px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); font: var(--dsw-font-xs-13); }
  #stage { position: relative; width: 340px; min-height: 360px; }
  /* Place panel in normal flow inside #stage for deterministic hit-testing while keeping upstream widths/padding. */
  aside._4AvF3W_panel { position: relative; top: 0; right: 0; width: 300px; max-height: none; }
</style>
<style id="kode-css">${kodeCss}</style>
<style id="upstream-css">${upstreamCss}</style>
</head>
<body>
  <button id="outside-focus" type="button" style="position:fixed;left:4px;top:4px;width:20px;height:20px">x</button>
  <div id="stage">
    <aside id="dsh-session-panel-s1" class="_4AvF3W_panel" data-session-panel="docked" aria-label="会话面板">
      <section class="_4AvF3W_section" data-session-panel-section="environment" aria-labelledby="title-env">
        <div class="_4AvF3W_head">
          <h2 id="title-env" class="_4AvF3W_title">环境</h2>
          <div class="_4AvF3W_actions"><div data-slot="conversation.session.panel.section.actions" style="display:contents"></div></div>
        </div>
        <div class="_4AvF3W_body">
          <div data-slot="conversation.session.panel.section" style="display:contents">
            <div data-slot-item="" style="display:contents"><div data-session-panel-row="">~/kode</div></div>
          </div>
        </div>
      </section>

      <section id="board-section" class="_4AvF3W_section" data-session-panel-section="kode-bot-board" aria-labelledby="title-board">
        <div id="board-head" class="_4AvF3W_head" draggable="true">
          <h2 id="title-board" class="_4AvF3W_title">伙伴看板</h2>
          <div id="board-actions" class="_4AvF3W_actions">
            <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section.actions" style="display:contents">
              <div class="kode-board-head-controls" data-kode-board-head="">
                <span id="board-dots" class="kode-board-dots" aria-hidden="true">
                  <span class="kode-board-dot-chip is-amber" title="待处理 1"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">1</span></span>
                  <span class="kode-board-dot-chip is-blue" title="进行中 1"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">1</span></span>
                  <span class="kode-board-dot-chip is-violet" title="计划 1"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">1</span></span>
                </span>
                <button id="board-filter" type="button" class="kode-board-filter-trigger is-slate" aria-label="按看板状态筛选：全部 3" aria-haspopup="menu" aria-expanded="false" data-state="closed" draggable="false" data-bot-board-filter="all">
                  <span class="kode-board-trigger-text">全部 3</span>
                  <span class="kode-board-trigger-caret" aria-hidden="true">▾</span>
                </button>
                <button id="board-btn" type="button" class="kode-section-icon-button" draggable="false" title="打开完整看板" aria-label="打开完整看板">
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" aria-hidden="true">
                    <rect x="3.5" y="4" width="17" height="16" rx="2.5"></rect>
                    <line x1="9.2" y1="4" x2="9.2" y2="20"></line>
                    <line x1="14.8" y1="4" x2="14.8" y2="20"></line>
                  </svg>
                </button>
              </div>
            </div>
          </div>
          <span id="board-grip" class="_4AvF3W_grip" aria-hidden="true" data-session-panel-grip="">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="6" cy="4" r="1.2"/><circle cx="10" cy="4" r="1.2"/><circle cx="6" cy="8" r="1.2"/><circle cx="10" cy="8" r="1.2"/><circle cx="6" cy="12" r="1.2"/><circle cx="10" cy="12" r="1.2"/></svg>
          </span>
        </div>
        <div class="_4AvF3W_body">
          <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section" style="display:contents">
            <div data-plugin="@kode/dsh" data-slot-item="" style="display:contents">
              <div class="kode-session-bot-board" data-bot-board-filter="all"><div class="kode-session-bot-list"><div data-session-panel-row="">待办任务 1</div></div></div>
            </div>
          </div>
        </div>
      </section>

      <section id="tapd-section" class="_4AvF3W_section" data-session-panel-section="kode-tapd-links" aria-labelledby="title-tapd">
        <div id="tapd-head" class="_4AvF3W_head" draggable="true">
          <h2 id="title-tapd" class="_4AvF3W_title">TAPD</h2>
          <div id="tapd-actions" class="_4AvF3W_actions">
            <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section.actions" style="display:contents">
              <div class="kode-board-head-controls" data-kode-board-head="">
                <span id="tapd-dots" class="kode-board-dots" aria-hidden="true">
                  <span class="kode-board-dot-chip is-blue" title="任务 2"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">2</span></span>
                  <span class="kode-board-dot-chip is-rose" title="缺陷 3"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">3</span></span>
                  <span class="kode-board-dot-chip is-green" title="需求 1"><i class="kode-board-dot-mark"></i><span class="kode-board-dot-num">1</span></span>
                </span>
                <button id="tapd-filter" type="button" class="kode-board-filter-trigger is-slate" aria-label="按类型筛选：全部 6" aria-haspopup="menu" aria-expanded="false" data-state="closed" draggable="false" data-tapd-filter="all">
                  <span class="kode-board-trigger-text">全部 6</span>
                  <span class="kode-board-trigger-caret" aria-hidden="true">▾</span>
                </button>
              </div>
            </div>
          </div>
          <span id="tapd-grip" class="_4AvF3W_grip" aria-hidden="true" data-session-panel-grip="">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="6" cy="4" r="1.2"/><circle cx="10" cy="4" r="1.2"/><circle cx="6" cy="8" r="1.2"/><circle cx="10" cy="8" r="1.2"/></svg>
          </span>
        </div>
        <div class="_4AvF3W_body">
          <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section" style="display:contents">
            <div data-plugin="@kode/dsh" data-slot-item="" style="display:contents">
              <div class="kode-session-bot-board" data-tapd-filter="all"><div class="kode-session-bot-list"><div data-session-panel-row="">#1084 顶栏双岛圆角统一</div></div></div>
            </div>
          </div>
        </div>
      </section>

      <section id="connectors-section" class="_4AvF3W_section" data-session-panel-section="kode-bot-connectors" aria-labelledby="title-connectors">
        <div id="connectors-head" class="_4AvF3W_head" draggable="true">
          <h2 id="title-connectors" class="_4AvF3W_title">连接器</h2>
          <div id="connectors-actions" class="_4AvF3W_actions">
            <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section.actions" style="display:contents">
              <button id="connectors-btn" type="button" class="kode-section-icon-button" draggable="false" title="管理连接器" aria-label="管理连接器">
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><circle cx="8" cy="8" r="3"/></svg>
              </button>
            </div>
          </div>
          <span id="connectors-grip" class="_4AvF3W_grip" aria-hidden="true" data-session-panel-grip="">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="6" cy="4" r="1.2"/><circle cx="10" cy="4" r="1.2"/><circle cx="6" cy="8" r="1.2"/><circle cx="10" cy="8" r="1.2"/></svg>
          </span>
        </div>
        <div class="_4AvF3W_body">
          <div data-plugin="@kode/dsh" data-slot="conversation.session.panel.section" style="display:contents">
            <div data-plugin="@kode/dsh" data-slot-item="" style="display:contents">
              <div class="kode-session-bot-connectors"><span>GitHub</span></div>
            </div>
          </div>
        </div>
      </section>

      <section id="subagents-section" class="_4AvF3W_section" data-session-panel-section="subagents" aria-labelledby="title-subagents">
        <div id="subagents-head" class="_4AvF3W_head" draggable="true">
          <h2 id="title-subagents" class="_4AvF3W_title">Subagent</h2>
          <div id="subagents-actions" class="_4AvF3W_actions">
            <div data-slot="conversation.session.panel.section.actions" style="display:contents">
              <span id="subagents-count">进行中 2</span>
            </div>
          </div>
          <span id="subagents-grip" class="_4AvF3W_grip" aria-hidden="true" data-session-panel-grip="">
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="6" cy="4" r="1.2"/><circle cx="10" cy="4" r="1.2"/></svg>
          </span>
        </div>
        <div class="_4AvF3W_body">
          <div data-slot="conversation.session.panel.section" style="display:contents">
            <div data-slot-item="" style="display:contents"><div data-session-panel-row="">worker-1</div></div>
          </div>
        </div>
      </section>
    </aside>
  </div>
  <script>
    window.__boardClicks = 0
    window.__headDragStarts = 0
    const boardHead = document.getElementById('board-head')
    const boardBtn = document.getElementById('board-btn')
    const boardFilter = document.getElementById('board-filter')
    const tapdFilter = document.getElementById('tapd-filter')
    const connectorsBtn = document.getElementById('connectors-btn')
    for (const btn of [boardBtn, boardFilter, tapdFilter, connectorsBtn]) {
      btn.addEventListener('dragstart', event => { event.preventDefault(); event.stopPropagation() })
    }
    boardBtn.addEventListener('click', () => { window.__boardClicks += 1 })
    boardHead.addEventListener('dragstart', () => { window.__headDragStarts += 1 })

    window.__measure = prefix => {
      const head = document.getElementById(prefix + '-head')
      const title = head.querySelector('h2')
      const actions = document.getElementById(prefix + '-actions')
      const btn = document.getElementById(prefix + '-btn') || document.getElementById(prefix + '-count') || document.getElementById(prefix + '-filter')
      const filter = document.getElementById(prefix + '-filter')
      const dots = document.getElementById(prefix + '-dots')
      const grip = document.getElementById(prefix + '-grip')
      const box = el => {
        const r = el.getBoundingClientRect()
        return {
          left: +r.left.toFixed(2),
          top: +r.top.toFixed(2),
          right: +r.right.toFixed(2),
          bottom: +r.bottom.toFixed(2),
          width: +r.width.toFixed(2),
          height: +r.height.toFixed(2),
          cx: +(r.left + r.width / 2).toFixed(2),
          cy: +(r.top + r.height / 2).toFixed(2),
        }
      }
      // Width the title text takes on one line when nothing squeezes or truncates it, measured
      // on a copy of the title outside the flex flow. The title box must equal it whatever the
      // glyphs weigh: the ubuntu CI image has no CJK font and draws 伙伴看板 as four narrow boxes.
      const naturalTextWidth = el => {
        const probe = el.cloneNode(true)
        probe.style.cssText = 'position:absolute;visibility:hidden;width:max-content;max-width:none;overflow:visible'
        el.parentNode.appendChild(probe)
        const width = probe.getBoundingClientRect().width
        probe.remove()
        return +width.toFixed(2)
      }
      const actionsCs = getComputedStyle(actions)
      const btnCs = getComputedStyle(btn)
      const filterCs = filter ? getComputedStyle(filter) : null
      const dotsCs = dots ? getComputedStyle(dots) : null
      const gripCs = getComputedStyle(grip)
      const btnBox = box(btn)
      const filterBox = filter ? box(filter) : null
      const dotsBox = dots ? box(dots) : null
      const gripBox = box(grip)
      const hitBtn = btnBox.width > 0 && btnBox.height > 0 ? document.elementFromPoint(btnBox.cx, btnBox.cy) : null
      const hitFilter = filterBox && filterBox.width > 0 && filterBox.height > 0 ? document.elementFromPoint(filterBox.cx, filterBox.cy) : null
      const hitGrip = gripBox.width > 0 && gripBox.height > 0 ? document.elementFromPoint(gripBox.cx, gripBox.cy) : null
      return {
        hovered: head.matches(':hover'),
        focusWithin: head.matches(':focus-within'),
        headRect: box(head),
        titleRect: box(title),
        titleNaturalWidth: naturalTextWidth(title),
        actionsRect: box(actions),
        btnRect: btnBox,
        filterRect: filterBox,
        dotsRect: dotsBox,
        gripRect: gripBox,
        actionsStyle: {
          opacity: actionsCs.opacity,
          visibility: actionsCs.visibility,
          pointerEvents: actionsCs.pointerEvents,
          position: actionsCs.position,
        },
        btnStyle: {
          opacity: btnCs.opacity,
          visibility: btnCs.visibility,
          pointerEvents: btnCs.pointerEvents,
        },
        filterStyle: filterCs ? {
          opacity: filterCs.opacity,
          visibility: filterCs.visibility,
          pointerEvents: filterCs.pointerEvents,
          color: filterCs.color,
          backgroundColor: filterCs.backgroundColor,
        } : null,
        dotsStyle: dotsCs ? {
          opacity: dotsCs.opacity,
          maxWidth: dotsCs.maxWidth,
        } : null,
        gripStyle: {
          display: gripCs.display,
          opacity: gripCs.opacity,
          visibility: gripCs.visibility,
          pointerEvents: gripCs.pointerEvents,
          position: gripCs.position,
        },
        hitBtnId: hitBtn?.closest('button')?.id ?? hitBtn?.id ?? null,
        hitFilterId: hitFilter?.closest('button')?.id ?? hitFilter?.id ?? null,
        hitGripId: hitGrip?.closest('button')?.id ?? hitGrip?.id ?? null,
      }
    }
  </script>
</body>
</html>`
}

test('BotSessionBoardAction and styles.js define side-by-side hover-revealed section header action group without CSS module hashes', () => {
  const boardActionSlice = source.slice(
    source.indexOf('  function BotSessionBoardAction('),
    source.indexOf('  function BotSessionConnectorsSection('),
  )
  assert.match(boardActionSlice, /className: 'kode-section-icon-button', title: '打开完整看板', 'aria-label': '打开完整看板'/)
  assert.match(boardActionSlice, /draggable: false, onDragStart: event => \{ event\.preventDefault\(\); event\.stopPropagation\(\) \}/,
    'clicking the board action icon inside a draggable section header never hijacks into section drag')

  const connectorsActionSlice = source.slice(
    source.indexOf('  function BotSessionConnectorsAction('),
    source.indexOf('  // The bot\'s subtasks'),
  )
  assert.match(connectorsActionSlice, /className: 'kode-section-icon-button', title: '管理连接器', 'aria-label': '管理连接器'/)
  assert.match(connectorsActionSlice, /draggable: false, onDragStart: event => \{ event\.preventDefault\(\); event\.stopPropagation\(\) \}/)

  const css = extractKodeCss(stylesSource)
  assert.doesNotMatch(css, /_4AvF3W_/, 'styles.js never hardcodes upstream SessionPanel CSS-module hashes')
  assert.match(css, /\[data-session-panel\] \[data-session-panel-section\]>:first-child:has\(\.kode-section-icon-button\):not\(:has\(\.kode-board-head-controls\)\)>\[data-session-panel-grip\]\{position:static;/)
  assert.match(css, /\[data-session-panel\] \[data-session-panel-section\]>:first-child:has\(\.kode-board-head-controls\)>\[data-session-panel-grip\]\{position:static;/)
  assert.match(css, /@media\(hover:hover\)\{[\s\S]*?:is\(:hover,:focus-within,:has\(\[aria-expanded=true\],\[data-state=open\]\)\)>:has\(\.kode-section-icon-button\)\{opacity:1;pointer-events:auto\}/)
  assert.match(css, /@media\(hover:hover\)\{[\s\S]*?:is\(:hover,:focus-within,:has\(\[aria-expanded=true\],\[data-state=open\]\)\) \.kode-board-head-controls>\.kode-section-icon-button\{width:22px;margin-left:4px;opacity:1;pointer-events:auto\}/)
  assert.match(css, /@media\(hover:none\)\{[\s\S]*?\[data-session-panel-grip\]\{display:none\}/)
})

test('headless Chrome (@media(hover:hover)): Plan C header filter stays flush-right at rest, yields cleanly on hover/focus-within/menu-open with zero overlap for both 伙伴看板 and TAPD, and survives 280px two-digit stress', async t => {
  const chrome = resolveChrome()
  if (!chrome) { t.skip('headless Chrome is not installed'); return }

  const kodeCss = extractKodeCss(stylesSource)
  const upstreamCss = loadUpstreamSessionPanelCss()
  const html = buildPanelFixtureHtml(kodeCss, upstreamCss)

  await withCdpPage([
    '--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4',
  ], async ({ cdp, evaluate }) => {
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 640, height: 640, deviceScaleFactor: 2, mobile: false })
    // Use reduced motion during geometry/opacity snapshots so transitions settle synchronously.
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    assert.equal(await evaluate("matchMedia('(hover: hover)').matches"), true, 'desktop hover media query active')

    // Move pointer far outside the panel to establish clean non-hover rest state.
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    const restBoard = await evaluate("window.__measure('board')")
    const restTapd = await evaluate("window.__measure('tapd')")
    const restConnectors = await evaluate("window.__measure('connectors')")
    const restSubagents = await evaluate("window.__measure('subagents')")

    assert.equal(restBoard.hovered, false)
    assert.equal(restBoard.focusWithin, false)
    // Plan C at rest: filter trigger + micro-dots stay visible flush right while action icon & grip collapse to 0px width.
    assert.equal(restBoard.actionsStyle.opacity, '1', 'Plan C header controls container stays visible at rest')
    assert.equal(restBoard.filterStyle.opacity, '1', 'Plan C filter trigger is visible at rest')
    assert.equal(restBoard.dotsStyle.opacity, '1', 'Plan C non-zero micro-dots are visible at rest')
    assert.equal(restBoard.btnStyle.opacity, '0', 'board action icon is hidden at rest under @media(hover:hover)')
    assert.equal(restBoard.btnStyle.pointerEvents, 'none', 'hidden board action takes no stray pointer hits at rest')
    assert.equal(restBoard.btnRect.width, 0, 'hidden board action collapses to 0px at rest so trigger sits flush right')
    assert.equal(restBoard.gripStyle.opacity, '0', 'drag grip is hidden at rest')
    assert.equal(restBoard.gripRect.width, 0, 'drag grip collapses to 0px at rest so trigger sits flush right')
    assert.equal(restBoard.gripStyle.position, 'static', 'drag grip sits in flex flow instead of overlapping via position:absolute')
    assert.ok(restBoard.headRect.right - restBoard.filterRect.right <= 8,
      `at rest, Plan C filter trigger sits flush right (${restBoard.headRect.right} - ${restBoard.filterRect.right})`)
    assert.ok(restBoard.titleRect.right <= restBoard.dotsRect.left && restBoard.dotsRect.right <= restBoard.filterRect.left,
      'at rest, title -> micro-dots -> filter trigger have zero overlap')
    assert.equal(restBoard.hitFilterId, 'board-filter', 'hit-test at filter trigger hits #board-filter cleanly')
    assertTitleUnobstructed({ ...restBoard, btnRect: restBoard.dotsRect })
    // TAPD Plan C at rest:
    assert.equal(restTapd.filterStyle.opacity, '1', 'TAPD Plan C filter trigger is visible at rest')
    assert.equal(restTapd.gripRect.width, 0, 'TAPD drag grip collapses to 0px at rest')
    assert.ok(restTapd.headRect.right - restTapd.filterRect.right <= 8, 'TAPD trigger sits flush right at rest')
    assert.equal(restConnectors.actionsStyle.opacity, '0', 'connectors icon-only header remains hidden at rest')
    assert.equal(restSubagents.actionsStyle.visibility, 'visible', 'native read-only subagent count remains visible at rest')

    // Hover over the board section header via real CDP pointer move:
    // action icon (22px) + drag grip (20px) expand on the right, micro-dots fold, filter trigger yields cleanly left!
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: restBoard.headRect.left + 20,
      y: restBoard.headRect.cy,
    })
    const hoverBoard = await evaluate("window.__measure('board')")
    assert.equal(hoverBoard.hovered, true)
    assert.equal(hoverBoard.actionsStyle.visibility, 'visible', 'upstream visibility:hidden is defeated for Plan C header')
    assert.equal(hoverBoard.filterStyle.opacity, '1', 'filter trigger stays visible on hover')
    assert.equal(hoverBoard.dotsStyle.opacity, '0', 'auxiliary micro-dots fold away on hover so trigger yields cleanly')
    assert.equal(hoverBoard.btnStyle.opacity, '1', 'board action icon reveals on header hover')
    assert.equal(hoverBoard.btnStyle.pointerEvents, 'auto')
    assert.equal(hoverBoard.gripStyle.opacity, '1', 'drag grip reveals alongside board action on header hover')
    assert.ok(hoverBoard.btnRect.width >= 22 && hoverBoard.gripRect.width >= 20, 'both hover controls expand to full layout boxes')
    assert.ok(hoverBoard.filterRect.left < restBoard.filterRect.left - 20,
      `filter trigger yields smoothly left on hover (${restBoard.filterRect.left} -> ${hoverBoard.filterRect.left})`)
    assert.ok(hoverBoard.titleRect.right <= hoverBoard.filterRect.left,
      `zero overlap between title and yielded filter (${hoverBoard.titleRect.right} <= ${hoverBoard.filterRect.left})`)
    assert.ok(hoverBoard.filterRect.right <= hoverBoard.btnRect.left,
      `zero overlap between filter and board action (${hoverBoard.filterRect.right} <= ${hoverBoard.btnRect.left})`)
    assert.ok(hoverBoard.btnRect.right <= hoverBoard.gripRect.left,
      `zero overlap between board action and grip (${hoverBoard.btnRect.right} <= ${hoverBoard.gripRect.left})`)
    assert.ok(Math.abs(hoverBoard.titleRect.cy - hoverBoard.filterRect.cy) <= 0.5
      && Math.abs(hoverBoard.filterRect.cy - hoverBoard.btnRect.cy) <= 0.5
      && Math.abs(hoverBoard.btnRect.cy - hoverBoard.gripRect.cy) <= 0.5,
      `all 4 header items share strict horizontal centerline (${hoverBoard.titleRect.cy}, ${hoverBoard.filterRect.cy}, ${hoverBoard.btnRect.cy}, ${hoverBoard.gripRect.cy})`)
    assert.ok(hoverBoard.filterRect.left >= hoverBoard.headRect.left && hoverBoard.gripRect.right <= hoverBoard.headRect.right + 0.5,
      'all controls stay within the header bounds')
    assert.equal(hoverBoard.hitFilterId, 'board-filter', 'hit-test at yielded filter hits #board-filter')
    assert.equal(hoverBoard.hitBtnId, 'board-btn', 'hit-test at action icon center hits #board-btn')
    assert.equal(hoverBoard.hitGripId, 'board-head', 'hit-test at grip center passes through to draggable #board-head, never #board-btn')

    // Real CDP mouse click on the revealed board action icon triggers the click handler and does not start a drag.
    await cdp('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x: hoverBoard.btnRect.cx,
      y: hoverBoard.btnRect.cy,
      button: 'left',
      clickCount: 1,
    })
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: hoverBoard.btnRect.cx,
      y: hoverBoard.btnRect.cy,
      button: 'left',
      clickCount: 1,
    })
    assert.equal(await evaluate('window.__boardClicks'), 1, 'clicking the board action button invokes its click handler')
    assert.equal(await evaluate('window.__headDragStarts'), 0, 'clicking the board action button never starts a section drag')

    // Hover over TAPD header: TAPD filter stays visible (defeating upstream visibility:hidden) and yields left for grip!
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: restTapd.headRect.left + 20,
      y: restTapd.headRect.cy,
    })
    const hoverTapd = await evaluate("window.__measure('tapd')")
    assert.equal(hoverTapd.actionsStyle.visibility, 'visible', 'TAPD Plan C filter defeats upstream visibility:hidden on hover')
    assert.equal(hoverTapd.gripStyle.opacity, '1', 'TAPD drag grip reveals on hover')
    assert.ok(hoverTapd.filterRect.right <= hoverTapd.gripRect.left,
      `TAPD filter yields cleanly left of drag grip (${hoverTapd.filterRect.right} <= ${hoverTapd.gripRect.left})`)
    assert.ok(Math.abs(hoverTapd.titleRect.cy - hoverTapd.filterRect.cy) <= 0.5 && Math.abs(hoverTapd.filterRect.cy - hoverTapd.gripRect.cy) <= 0.5,
      'TAPD title, filter, and grip share exact centerline')

    // Dropdown open + switch to 计划 (Iris Violet, distinct from 全部 Slate) + 280px narrow two-digit stress!
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    const slateBg = restBoard.filterStyle.backgroundColor
    const slateInk = restBoard.filterStyle.color
    const planOpen = await evaluate(`(() => {
      const panel = document.querySelector('[data-session-panel]')
      panel.style.width = '280px'
      const btn = document.getElementById('board-filter')
      btn.setAttribute('aria-expanded', 'true')
      btn.setAttribute('data-state', 'open')
      btn.className = 'kode-board-filter-trigger is-violet'
      btn.setAttribute('data-bot-board-filter', 'waiting')
      btn.innerHTML = '<span class="kode-board-trigger-dot is-violet"></span><span class="kode-board-trigger-text">进行中 12</span><span class="kode-board-trigger-caret">▾</span>'
      return window.__measure('board')
    })()`)
    assert.notEqual(planOpen.filterStyle.color, slateInk, '计划 Iris Violet ink differs distinctly from 全部 Slate ink')
    assert.notEqual(planOpen.filterStyle.backgroundColor, slateBg, '计划 Iris Violet tint differs distinctly from 全部 Slate tint')
    assert.equal(planOpen.btnStyle.opacity, '1', 'while dropdown is open, header stays yielded cleanly without jumping')
    assert.ok(planOpen.titleRect.right <= planOpen.filterRect.left
      && planOpen.filterRect.right <= planOpen.btnRect.left
      && planOpen.btnRect.right <= planOpen.gripRect.left,
      `280px narrow two-digit open-dropdown stress has 0 overlap: title=${planOpen.titleRect.right} <= filter=${planOpen.filterRect.left}..${planOpen.filterRect.right} <= btn=${planOpen.btnRect.left}..${planOpen.btnRect.right} <= grip=${planOpen.gripRect.left}`)
    await evaluate(`(() => {
      const panel = document.querySelector('[data-session-panel]')
      panel.style.width = '300px'
      const btn = document.getElementById('board-filter')
      btn.setAttribute('aria-expanded', 'false')
      btn.setAttribute('data-state', 'closed')
      btn.className = 'kode-board-filter-trigger is-slate'
      btn.innerHTML = '<span class="kode-board-trigger-text">全部 3</span><span class="kode-board-trigger-caret">▾</span>'
    })()`)

    // Keyboard :focus-within (without pointer :hover): move pointer away, focus #board-btn.
    await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 })
    await evaluate("document.getElementById('board-btn').focus()")
    const focusBoard = await evaluate("window.__measure('board')")
    assert.equal(focusBoard.hovered, false, 'header is not pointer-hovered')
    assert.equal(focusBoard.focusWithin, true, 'header has :focus-within')
    assert.equal(focusBoard.btnStyle.opacity, '1', 'board action icon reveals on keyboard :focus-within')
    assert.equal(focusBoard.actionsStyle.visibility, 'visible')
    assert.equal(focusBoard.gripStyle.opacity, '1', 'drag grip also reveals on :focus-within')
    assert.ok(focusBoard.filterRect.right <= focusBoard.btnRect.left && focusBoard.btnRect.right <= focusBoard.gripRect.left,
      `zero boundingClientRect overlap on :focus-within: filter.right=${focusBoard.filterRect.right} <= btn.left=${focusBoard.btnRect.left}, btn.right=${focusBoard.btnRect.right} <= grip.left=${focusBoard.gripRect.left}`)

    // Dragging state: upstream hides actions, grip shows cleanly without overlap.
    await evaluate("document.getElementById('outside-focus').focus(); document.getElementById('board-section').setAttribute('data-dragging', '')")
    const dragBoard = await evaluate("window.__measure('board')")
    assert.equal(dragBoard.actionsStyle.visibility, 'hidden', 'dragging hides section actions cleanly')
    assert.equal(dragBoard.gripStyle.opacity, '1', 'dragging keeps drag grip visible')
    assert.ok(dragBoard.gripRect.width >= 20, 'dragging expands drag grip box')
    await evaluate("document.getElementById('board-section').removeAttribute('data-dragging')")

    // Clear focus and verify connectors header hover + native subagents header hover.
    await evaluate("document.getElementById('outside-focus').focus()")
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: restConnectors.headRect.cx,
      y: restConnectors.headRect.cy,
    })
    const hoverConnectors = await evaluate("window.__measure('connectors')")
    assert.equal(hoverConnectors.actionsStyle.opacity, '1')
    assert.equal(hoverConnectors.actionsStyle.visibility, 'visible')
    assert.equal(hoverConnectors.gripStyle.opacity, '1')
    assert.ok(hoverConnectors.btnRect.right <= hoverConnectors.gripRect.left,
      `connectors action and grip have zero overlap (${hoverConnectors.btnRect.right} <= ${hoverConnectors.gripRect.left})`)

    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: restSubagents.headRect.cx,
      y: restSubagents.headRect.cy,
    })
    const hoverSubagents = await evaluate("window.__measure('subagents')")
    assert.equal(hoverSubagents.actionsStyle.visibility, 'hidden',
      'native read-only count section still swaps trailing counts for the drag grip on hover')
    assert.equal(hoverSubagents.gripStyle.opacity, '1')

    // Baseline check: disabling Kode CSS reproduces the original overlap + visibility:hidden bug.
    await evaluate("document.getElementById('kode-css').sheet.disabled = true")
    await cdp('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x: restBoard.headRect.left + 20,
      y: restBoard.headRect.cy,
    })
    const unfixedBoard = await evaluate("window.__measure('board')")
    assert.equal(unfixedBoard.gripStyle.position, 'absolute')
    assert.equal(unfixedBoard.actionsStyle.visibility, 'hidden', 'without Kode fix, upstream hides board header controls on hover')
  })
})

test('headless Chrome (@media(hover:none)): touch devices keep Plan C filter trigger and board action visible, flush right, and directly tappable', async t => {
  const chrome = resolveChrome()
  if (!chrome) { t.skip('headless Chrome is not installed'); return }

  const kodeCss = extractKodeCss(stylesSource)
  const upstreamCss = loadUpstreamSessionPanelCss()
  const html = buildPanelFixtureHtml(kodeCss, upstreamCss)

  await withCdpPage([
    '--blink-settings=primaryHoverType=1,availableHoverTypes=1,primaryPointerType=2,availablePointerTypes=2',
  ], async ({ cdp, evaluate }) => {
    await cdp('Page.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 390, height: 640, deviceScaleFactor: 2, mobile: true })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    assert.equal(await evaluate("matchMedia('(hover: none)').matches"), true, 'touch hover:none media query active')
    const touchBoard = await evaluate("window.__measure('board')")
    assert.equal(touchBoard.actionsStyle.opacity, '1', 'board action remains visible on touch devices')
    assert.equal(touchBoard.btnStyle.opacity, '1', 'board action icon stays visible on touch devices')
    assert.equal(touchBoard.filterStyle.opacity, '1', 'Plan C filter trigger stays visible on touch devices')
    assert.equal(touchBoard.actionsStyle.visibility, 'visible')
    assert.equal(touchBoard.btnStyle.pointerEvents, 'auto')
    assert.equal(touchBoard.gripStyle.display, 'none', 'hover-only drag grip takes no dead space on touch devices')
    assert.equal(touchBoard.gripRect.width, 0)
    assert.ok(touchBoard.filterRect.right <= touchBoard.btnRect.left,
      `touch filter trigger and board action have zero overlap (${touchBoard.filterRect.right} <= ${touchBoard.btnRect.left})`)
    assert.ok(touchBoard.headRect.right - touchBoard.btnRect.right <= 8,
      `board action sits flush at the header end (${touchBoard.headRect.right} - ${touchBoard.btnRect.right})`)
    assert.equal(touchBoard.hitBtnId, 'board-btn', 'touch tap target hits #board-btn directly')
    assert.equal(touchBoard.hitFilterId, 'board-filter', 'touch tap target hits #board-filter directly')
  })
})
