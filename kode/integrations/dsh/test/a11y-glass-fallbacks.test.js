import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readAgentClientSource } from '../scripts/build-agent-client.js'
import { launchHeadlessChrome, resolveChrome } from './headless-chrome.js'

const readText = rel => readFile(new URL(rel, import.meta.url), 'utf8')

const [
  builtAgentClient,
  diskAgentClient,
  builtChatClient,
  builtBrowserClient,
] = await Promise.all([
  readAgentClientSource(),
  readText('../lib/agent-client.js').catch(() => null),
  readText('../packages/chat/client.js'),
  readText('../packages/browser/client.js'),
])

function extractTemplateLiteralAt(source, uniqueCssToken) {
  const tokenIdx = source.indexOf(uniqueCssToken)
  assert.ok(tokenIdx >= 0, `missing unique CSS token: ${uniqueCssToken}`)
  const open = source.lastIndexOf('`', tokenIdx)
  assert.ok(open >= 0, `missing opening backtick before: ${uniqueCssToken}`)
  let pos = open + 1
  while (pos < source.length) {
    if (source[pos] === '\\') {
      pos += 2
      continue
    }
    if (source[pos] === '`') {
      const raw = source.slice(open, pos + 1).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, name) => name.includes('Size') ? '16' : '')
      return new Function(`return ${raw}`)()
    }
    pos += 1
  }
  throw new Error(`unterminated template literal for: ${uniqueCssToken}`)
}

function extractJsonCssConst(bundle, declPrefix) {
  const escaped = declPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = new RegExp(`${escaped}("[^\\n]+")(?=[;\\r\\n])`).exec(bundle)
  assert.ok(match, `missing CSS declaration ${declPrefix}`)
  return JSON.parse(match[1])
}

test('compiled DSH stylesheets include prefers-reduced-transparency and prefers-contrast fallbacks while preserving motion scene rules', () => {
  if (diskAgentClient !== null) {
    assert.equal(diskAgentClient, builtAgentClient, 'lib/agent-client.js must stay in sync with npm run build:client')
  }

  for (const [name, bundle] of [
    ['agent-client', builtAgentClient],
    ['packages/chat/client.js', builtChatClient],
    ['packages/browser/client.js', builtBrowserClient],
  ]) {
    assert.match(
      bundle,
      /@media\s*\(prefers-reduced-transparency:\s*reduce\)/,
      `${name} must compile @media (prefers-reduced-transparency: reduce)`,
    )
    assert.match(
      bundle,
      /@media\s*\(prefers-contrast:\s*more\)/,
      `${name} must compile @media (prefers-contrast: more)`,
    )
  }

  const requiredAgentSelectors = [
    '[data-menu-material]',
    '.kode-preview-glass',
    '.kode-subagents-panel-head',
    '.kode-goal-panel',
    '.kode-bot-settings-topbar',
    '.kode-memory-batch-bar.is-floating',
    '.kode-bot-row.has-banner .kode-pending-badge',
    '.kode-bot-row.has-banner .kode-bot-badge',
    '.kode-settings-mask',
    '.kode-settings-panel',
    '.kode-pa-section',
    '.kode-pa-queue-dock',
    '.kode-pa-composer-shell',
    '.kode-inbox-drawer .drawer-c-top',
    '.kode-setup .mac-window',
    '.kode-audit-select-bar',
    '.kode-activity-drawer',
  ]
  for (const selector of requiredAgentSelectors) {
    assert.ok(builtAgentClient.includes(selector), `compiled agent-client must cover ${selector}`)
  }

  for (const selector of ['.kode-island-hud', '.kode-token-panel', '.bRhRbq_panel', '.eGxaPq_preview', '.kode-history-edit-inline']) {
    assert.ok(builtChatClient.includes(selector), `compiled chat bundle must cover ${selector}`)
  }

  for (const selector of ['.SB_kFW_toolbar', '.SB_kFW_address', '.kode-browser-feedback']) {
    assert.ok(builtBrowserClient.includes(selector), `compiled browser bundle must cover ${selector}`)
  }

  // Existing [data-kode-scene-motion] 94-96% degradation rules must remain intact.
  assert.match(
    builtAgentClient,
    /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\]\s*\.kode-goal-panel\{[^}]*95%,transparent\)[^}]*backdrop-filter:none/,
  )
  assert.match(
    builtAgentClient,
    /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\]\s*\.kode-subagents-panel-head\{[^}]*rgba\(255,255,255,\.18\)[^}]*backdrop-filter:none/,
  )
  assert.match(
    builtAgentClient,
    /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\]\s*\.kode-preview\s+\.kode-preview-glass[\s\S]*?95%,transparent\)[^}]*backdrop-filter:none/,
  )
  assert.match(
    builtAgentClient,
    /\[data-conversation-content\]\[data-kode-scene\]\[data-kode-scene-motion\]\s*\.kode-bot-settings-topbar\{[^}]*94%,transparent\)[^}]*backdrop-filter:none/,
  )
  assert.match(
    builtAgentClient,
    /\.kode-pa-page\[data-kode-scene-motion\]\s*\.kode-pa-section[\s\S]*?backdrop-filter:\s*none/,
  )
})

const CHROME_PATH = resolveChrome()

test('headless Chrome Emulation.setEmulatedMedia disables blur/translucent glass and enforces solid >=4.5:1 high-contrast chrome across light and dark themes', { skip: !CHROME_PATH }, async () => {
  const agentCss = [
    extractTemplateLiteralAt(builtAgentClient, '.kode-preview .kode-preview-glass{'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-bot-settings-topbar{'),
    extractTemplateLiteralAt(builtAgentClient, '--pa-canvas: var(--dsw-alias-bg-base'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-inbox-drawer .drawer-c-top'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-setup .mac-window'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-audit-select-bar{'),
    extractTemplateLiteralAt(builtAgentClient, '.kode-activity-drawer{'),
  ].join('\n')
  const builtUsageIslandCss = extractJsonCssConst(builtChatClient, 'const usageIslandStyle = ')
  const chatStatCss = extractJsonCssConst(builtChatClient, 'const css$4 = ')
  const chatTurnNavCss = extractJsonCssConst(builtChatClient, 'const css$17 = ')
  const chatHistoryEditCss = extractTemplateLiteralAt(builtChatClient, '.kode-history-edit-inline{')
  const chatWorkbenchTailCss = extractTemplateLiteralAt(builtChatClient, '.kode-background-tasks{')
  const browserCss = extractJsonCssConst(builtBrowserClient, 'Browser.module.css.mjs\n\t\tconst css = ')

  // Authentic semantic tokens from @deepseek-ai/dsh-client-ui-theme (light + dark + darwin vibrancy).
  const themeTokensCss = `
    :root, body {
      --dsw-static-neutral-00: rgb(255, 255, 255);
      --dsw-static-neutral-100: rgb(245, 246, 247);
      --dsw-alias-bg-canvas: rgb(255, 255, 255);
      --dsw-alias-bg-base: rgb(255, 255, 255);
      --dsw-alias-bg-layer-1: rgb(255, 255, 255);
      --dsw-alias-bg-layer-2: rgb(255, 255, 255);
      --dsw-alias-bg-surface-l1: rgb(255, 255, 255);
      --dsw-alias-bg-module-platform: rgb(245, 246, 247);
      --dsw-alias-settings-card-fill: rgb(248, 250, 253);
      --dsw-alias-settings-card-stroke: rgba(15, 17, 21, 0.08);
      --dsw-specific-input-major: rgb(255, 255, 255);
      --dsw-specific-bubble: rgb(245, 246, 247);
      --dsw-specific-sidebar-fill: rgb(249, 250, 251);
      --dsw-alias-interactive-bg-hover: rgba(15, 17, 21, 0.05);
      --dsw-alias-interactive-bg-hover-solid: rgb(238, 240, 243);
      --dsw-alias-label-primary: rgb(15, 17, 21);
      --dsw-alias-label-secondary: rgb(97, 102, 107);
      --dsw-alias-label-tertiary: rgb(129, 133, 140);
      --dsw-alias-label-quaternary: rgb(180, 184, 190);
      --dsw-alias-label-caption: rgb(152, 162, 179);
      --dsw-alias-border-l: rgba(15, 17, 21, 0.08);
      --dsw-alias-border-l1: rgba(15, 17, 21, 0.12);
      --dsw-alias-border-l2: rgba(15, 17, 21, 0.08);
      --dsw-alias-border-l3: rgba(15, 17, 21, 0.06);
      --dsw-alias-appearance-selected-border: rgb(97, 102, 107);
      --dsw-alias-state-business-primary: rgb(59, 113, 232);
      --dsw-alias-state-success-primary: rgb(22, 163, 74);
      --dsw-alias-state-warning-primary: rgb(217, 119, 6);
      --dsw-alias-state-error-primary: rgb(220, 38, 38);
      --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0.24);
      --dsw-alias-bg-mask-3: rgba(0, 0, 0, 0.48);
      --dsw-mask-blur: blur(4px);
      --dsw-specific-menu: rgba(252, 253, 254, 0.84);
      --dsw-menu-surface-fill: rgba(252, 253, 254, 0.70);
      --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
      --dsw-composer-side-clearance: 16px;
      --dsw-composer-dock-inset: 12px;
      --dsw-composer-card-max-width: 780px;
      --dsh-composer-side-clearance: 16px;
      --dsh-composer-dock-inset: 12px;
      --dsh-composer-card-max-width: 780px;
      --dsw-radius-sm: 6px;
      --dsw-radius-md: 10px;
      --dsw-radius-lg: 12px;
      --dsw-radius-panel: 18px;
      --dsw-font-xxs-12: 400 12px/18px -apple-system, BlinkMacSystemFont, sans-serif;
      --dsw-font-xxxs-11: 400 11px/16px -apple-system, BlinkMacSystemFont, sans-serif;
      --dsw-font-xs-13: 400 13px/20px -apple-system, BlinkMacSystemFont, sans-serif;
      background: var(--dsw-alias-bg-base);
      color: var(--dsw-alias-label-primary);
      font-family: -apple-system, BlinkMacSystemFont, sans-serif;
    }
    html[data-platform='darwin'] body {
      --dsw-specific-menu: rgba(252, 253, 254, 0.82);
      --dsw-menu-surface-fill: rgba(252, 253, 254, 0.70);
      --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
    }
    body[data-ds-dark-theme] {
      --dsw-alias-bg-canvas: rgb(21, 21, 23);
      --dsw-alias-bg-base: rgb(21, 21, 23);
      --dsw-alias-bg-layer-1: rgb(29, 30, 34);
      --dsw-alias-bg-layer-2: rgb(35, 36, 40);
      --dsw-alias-bg-surface-l1: rgb(35, 36, 40);
      --dsw-alias-bg-module-platform: rgb(43, 44, 49);
      --dsw-alias-settings-card-fill: rgb(35, 36, 40);
      --dsw-alias-settings-card-stroke: rgba(255, 255, 255, 0.10);
      --dsw-specific-input-major: rgb(29, 30, 34);
      --dsw-specific-bubble: rgb(43, 44, 49);
      --dsw-specific-sidebar-fill: rgb(25, 26, 29);
      --dsw-alias-interactive-bg-hover: rgba(255, 255, 255, 0.07);
      --dsw-alias-interactive-bg-hover-solid: rgb(52, 54, 60);
      --dsw-alias-label-primary: rgb(248, 250, 255);
      --dsw-alias-label-secondary: rgb(207, 211, 214);
      --dsw-alias-label-tertiary: rgb(142, 147, 156);
      --dsw-alias-label-quaternary: rgb(96, 101, 110);
      --dsw-alias-label-caption: rgb(125, 132, 144);
      --dsw-alias-border-l: rgba(255, 255, 255, 0.10);
      --dsw-alias-border-l1: rgba(255, 255, 255, 0.14);
      --dsw-alias-border-l2: rgba(255, 255, 255, 0.10);
      --dsw-alias-border-l3: rgba(255, 255, 255, 0.07);
      --dsw-alias-appearance-selected-border: rgb(151, 157, 166);
      --dsw-alias-state-business-primary: rgb(85, 150, 255);
      --dsw-alias-state-success-primary: rgb(78, 209, 126);
      --dsw-alias-state-warning-primary: rgb(247, 173, 49);
      --dsw-alias-state-error-primary: rgb(239, 68, 68);
      --dsw-alias-bg-mask-1: rgba(0, 0, 0, 0.40);
      --dsw-alias-bg-mask-3: rgba(0, 0, 0, 0.62);
      --dsw-specific-menu: rgba(48, 49, 54, 0.78);
      --dsw-menu-surface-fill: rgba(48, 49, 54, 0.64);
      --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
    }
    html[data-platform='darwin'] body[data-ds-dark-theme] {
      --dsw-specific-menu: rgba(48, 49, 54, 0.78);
      --dsw-menu-surface-fill: rgba(48, 49, 54, 0.64);
      --dsw-menu-backdrop-filter: blur(40px) saturate(150%);
    }
    [data-menu-material] {
      background: var(--dsw-menu-surface-fill);
      backdrop-filter: var(--dsw-menu-backdrop-filter);
      -webkit-backdrop-filter: var(--dsw-menu-backdrop-filter);
      color: var(--dsw-alias-label-primary);
      padding: 8px 12px;
      border-radius: 10px;
    }
  `

  const html = `<!doctype html>
<html data-platform="darwin">
<head>
<meta charset="utf-8" />
<style>${themeTokensCss}</style>
<style>${agentCss}</style>
<style>${builtUsageIslandCss}\n${chatWorkbenchTailCss}\n${chatHistoryEditCss}\n${chatStatCss}\n${chatTurnNavCss}</style>
<style>${browserCss}</style>
</head>
<body>
  <div id="menu-surface" data-menu-material="true">Menu Action</div>

  <div id="scene-root" data-slot="root">
    <div id="conv" data-conversation-content="true" data-kode-scene="aurora">
      <div class="kode-preview kode-preview-tab">
        <div id="preview-glass" class="kode-preview-glass">
          <span class="kode-preview-name">preview.html</span>
          <div class="kode-preview-actions"><button id="preview-btn" type="button">Open</button></div>
        </div>
      </div>

      <div class="kode-subagents-dock" data-open="true">
        <button id="subagents-pill" class="kode-subagents-pill" data-pill-state="running" type="button">
          <span class="kode-subagents-pill-content"><span class="kode-subagents-pill-label">2 running</span></span>
        </button>
        <div id="subagents-panel" class="kode-subagents-panel" data-agg="running">
          <div id="subagents-head" class="kode-subagents-panel-head">
            <span id="subagents-title" class="kode-subagents-panel-title">Active subagents</span>
          </div>
          <div class="kode-subagents-panel-body">
            <div class="kode-subagents-group"><div class="kode-subagents-group-head"><h4 id="subagents-group-h4">Workers</h4></div></div>
          </div>
        </div>
      </div>

      <div class="kode-goal-bar" data-goal-status="active">
        <div id="goal-panel" class="kode-goal-panel">
          <span id="goal-status" class="kode-goal-status">Active goal</span>
          <button id="goal-btn" class="kode-goal-objective" type="button">Ship a11y fallbacks</button>
        </div>
      </div>

      <div id="bot-topbar" class="kode-bot-settings-topbar">
        <div class="kode-bot-brand-left"><div class="kode-bot-brand-meta"><div class="kode-bot-brand-title"><h2 id="bot-topbar-title">Partner</h2></div><p id="bot-topbar-sub" class="kode-bot-brand-sub">Settings</p></div></div>
      </div>

      <div id="bot-topbar-banner" class="kode-bot-settings-topbar has-banner is-gradient" style="--kode-bot-banner-bg: linear-gradient(90deg, rgba(59, 113, 232, 0.22), transparent)">
        <div class="kode-bot-brand-left"><div class="kode-bot-brand-meta"><p id="bot-banner-sub" class="kode-bot-brand-sub">Banner Settings</p></div></div>
      </div>

      <div id="user-bubble" data-kode-user-bubble="true">User prompt</div>
    </div>
  </div>

  <div class="kode-memory-page">
    <div id="mem-batch-bar" class="kode-memory-batch-bar is-floating">
      <span id="mem-batch-label" class="kode-memory-check">3 selected</span>
    </div>
  </div>

  <div class="kode-bots-list is-sections">
    <div class="kode-bot-line" data-bot-state="running">
      <div class="kode-bot-row has-banner">
        <span id="bot-badge" class="kode-bot-badge">2</span>
        <span id="pending-badge" class="kode-pending-badge">Review</span>
      </div>
      <button id="bot-pin" class="kode-bot-pin" type="button">P</button>
    </div>
  </div>

  <div class="kode-settings-overlay" style="position:relative;height:140px">
    <div id="settings-mask" class="kode-settings-mask"></div>
    <div id="settings-panel" class="kode-settings-panel" style="height:120px;width:480px">
      <div class="kode-settings-nav-title">Settings</div>
      <div id="settings-header" class="kode-settings-shell-header">
        <button id="settings-back-btn" class="kode-settings-back-btn" type="button">Back</button>
      </div>
      <div class="kode-settings-rail"><div id="settings-rail-label" class="kode-settings-rail-group-label">General</div></div>
      <div class="kode-settings-shell-options"><div id="settings-subtabs" class="kode-settings-subtabs"><button class="kode-settings-subtab" aria-selected="true" type="button">General</button></div></div>
    </div>
  </div>

  <div id="pa-page" class="kode-pa-page" style="position:relative;min-height:220px">
    <div id="pa-topbar" class="kode-pa-topbar"><span>Kira</span></div>
    <section id="pa-section" class="kode-pa-section"><span id="pa-muted-copy" class="kode-pa-inbox-summary">Cognitive profile summary</span></section>
    <div id="pa-chat" class="kode-pa-chat-panel" data-kode-scene="aurora">
      <div id="pa-composer" class="kode-pa-composer-shell">
        <button id="pa-incognito-btn" class="kode-pa-incognito-btn" type="button">Incognito</button>
        <button id="pa-send-btn" class="kode-pa-send-btn" type="button">↑</button>
      </div>
    </div>
    <div id="pa-queue-dock" class="kode-pa-queue-dock"><span id="pa-queue-text">1 queued task</span></div>
  </div>

  <div id="audit-bar" class="kode-audit-select-bar"><span id="audit-bar-text" class="kode-audit-select-text">2 findings</span></div>
  <aside id="activity-drawer" class="kode-activity-drawer" style="position:relative;height:80px"><div id="activity-drawer-head" class="kode-activity-drawer-head"><h2 id="activity-drawer-title" class="kode-activity-drawer-title">Activity</h2></div></aside>

  <div id="inbox-drawer" class="kode-inbox-drawer" style="position:relative">
    <div id="inbox-top" class="drawer-c-top">
      <span class="drawer-heading">Inbox</span>
      <div class="inbox-filters"><button id="inbox-filter-btn" type="button">All</button></div>
    </div>
  </div>

  <div class="kode-setup" style="position:relative;height:240px">
    <div id="setup-window" class="mac-window" style="height:220px;width:480px">
      <div class="mac-body"><h1 id="setup-title" class="win-title">Welcome</h1><p id="setup-sub" class="win-sub">Configure Kode</p></div>
      <div id="setup-footer" class="mac-footer">
        <button id="setup-quiet" class="link-quiet" type="button">Skip</button>
        <button id="setup-primary" class="btn-primary" type="button">Continue</button>
      </div>
    </div>
  </div>

  <div id="token-rail" class="kode-token-rail" data-dsh="true" style="position:relative;height:180px;transform:none;left:0">
    <button id="token-notch" class="kode-token-notch" type="button"><span class="kode-island-host">Kode</span></button>
    <div id="token-panel" class="kode-token-panel" style="position:relative;left:0;translate:none">
      <header><strong id="token-panel-title">Usage</strong><button id="token-info-btn" class="kode-token-info-btn" type="button">i</button></header>
      <div class="kode-token-filters"><button id="token-filter-btn" type="button"><span>Claude</span></button></div>
    </div>
    <div id="island-hud" class="kode-island-hud" style="position:relative">
      <div id="island-hud-title" class="kode-island-hud-title">2026-12-31</div>
      <div id="island-hud-line" class="kode-island-hud-line">128.4k tokens</div>
    </div>
  </div>

  <div id="chat-stat-panel" class="bRhRbq_panel" style="position:relative">
    <div id="chat-stat-title" class="bRhRbq_title"><span>Turn usage</span><span>4.2k</span></div>
    <div id="chat-stat-rule" class="bRhRbq_titleRule"></div>
    <dl id="chat-stat-details" class="bRhRbq_details"><dt>Prompt</dt><dd>3.1k</dd></dl>
  </div>

  <form id="history-edit" class="kode-history-edit-inline"><span id="history-edit-note" class="kode-history-edit-note">Continue from here</span></form>

  <div id="browser-root" class="SB_kFW_root" style="height:120px;position:relative">
    <div id="browser-toolbar" class="SB_kFW_toolbar">
      <button id="browser-tool" class="SB_kFW_tool" type="button">R</button>
      <div class="SB_kFW_addressBox"><input id="browser-address" class="SB_kFW_address SB_kFW_addressUnknown" value="https://example.com" readonly /></div>
    </div>
    <div id="browser-feedback" class="kode-browser-feedback" style="background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)">Copied</div>
  </div>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-a11y-glass-' })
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
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id)
        pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message))
        else resolve(msg.result)
      }
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++
      pending.set(id, { resolve, reject })
      ws.send(JSON.stringify({ id, method, params }))
    })
    const evalJson = async expression => {
      const res = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Runtime.evaluate failed')
      }
      return res.result.value
    }

    await cdp('Page.enable')
    await cdp('Runtime.enable')
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1800, deviceScaleFactor: 2, mobile: false })
    const { frameTree } = await cdp('Page.getFrameTree')
    await cdp('Page.setDocumentContent', { frameId: frameTree.frame.id, html })

    const setThemeAndMotion = (dark, motion) => evalJson(`(() => {
      if (${dark}) {
        document.body.setAttribute('data-ds-dark-theme', 'true')
        document.documentElement.setAttribute('data-theme', 'dark')
        document.getElementById('token-rail').removeAttribute('data-theme')
      } else {
        document.body.removeAttribute('data-ds-dark-theme')
        document.documentElement.setAttribute('data-theme', 'light')
        document.getElementById('token-rail').setAttribute('data-theme', 'light')
      }
      const conv = document.getElementById('conv')
      const paPage = document.getElementById('pa-page')
      const paChat = document.getElementById('pa-chat')
      if (${motion}) {
        document.body.setAttribute('data-kode-scene-motion', '')
        conv.setAttribute('data-kode-scene-motion', 'true')
        paPage.setAttribute('data-kode-scene-motion', 'true')
        paChat.setAttribute('data-kode-scene-motion', 'true')
      } else {
        document.body.removeAttribute('data-kode-scene-motion')
        conv.removeAttribute('data-kode-scene-motion')
        paPage.removeAttribute('data-kode-scene-motion')
        paChat.removeAttribute('data-kode-scene-motion')
      }
      return true
    })()`)

    const inspectSurface = () => evalJson(`(() => {
      document.body.offsetHeight
      for (const anim of document.getAnimations()) {
        if ('transitionProperty' in anim) anim.finish()
      }
      function parseRgba(str) {
        const srgb = /color\\(srgb\\s+([^\\s/)]+)\\s+([^\\s/)]+)\\s+([^\\s/)]+)(?:\\s*\\/\\s*([^\\s)]+))?\\)/.exec(str || '')
        if (srgb) {
          return {
            r: Number(srgb[1]) * 255,
            g: Number(srgb[2]) * 255,
            b: Number(srgb[3]) * 255,
            a: srgb[4] !== undefined ? Number(srgb[4]) : 1,
          }
        }
        const m = /rgba?\\(([^)]+)\\)/.exec(str || '')
        if (!m) return null
        const parts = m[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
        return { r: parts[0], g: parts[1], b: parts[2], a: parts.length >= 4 ? parts[3] : 1 }
      }
      function chan(c) {
        const s = c / 255
        return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4)
      }
      function luminance(rgb) {
        return 0.2126 * chan(rgb.r) + 0.7152 * chan(rgb.g) + 0.0722 * chan(rgb.b)
      }
      function contrastRatio(fg, bg) {
        const l1 = Math.max(luminance(fg), luminance(bg))
        const l2 = Math.min(luminance(fg), luminance(bg))
        return (l1 + 0.05) / (l2 + 0.05)
      }
      function effectiveBg(el) {
        let cur = el
        while (cur && cur.nodeType === 1) {
          const parsed = parseRgba(getComputedStyle(cur).backgroundColor)
          if (parsed && parsed.a > 0) return parsed
          cur = cur.parentElement
        }
        return { r: 255, g: 255, b: 255, a: 1 }
      }
      function read(id) {
        const el = document.getElementById(id)
        const cs = getComputedStyle(el)
        const beforeCs = id === 'menu-surface' ? getComputedStyle(el, '::before') : null
        const bg = parseRgba(cs.backgroundColor)
        const fg = parseRgba(cs.color)
        const ebg = effectiveBg(el)
        const topB = parseFloat(cs.borderTopWidth) || 0
        const botB = parseFloat(cs.borderBottomWidth) || 0
        const leftB = parseFloat(cs.borderLeftWidth) || 0
        const bColor = topB > 0 ? parseRgba(cs.borderTopColor) : botB > 0 ? parseRgba(cs.borderBottomColor) : parseRgba(cs.borderLeftColor)
        return {
          backdropFilter: cs.backdropFilter,
          webkitBackdropFilter: cs.webkitBackdropFilter || 'none',
          beforeBackdropFilter: beforeCs ? beforeCs.backdropFilter : 'none',
          backgroundColor: cs.backgroundColor,
          bgAlpha: bg ? bg.a : 0,
          bgLum: bg ? luminance(bg) : 0,
          color: cs.color,
          opacity: Number(cs.opacity),
          contrast: fg && ebg ? contrastRatio(fg, ebg) : 0,
          maxBorderWidth: Math.max(topB, botB, leftB),
          borderTopWidth: topB,
          borderBottomWidth: botB,
          borderStyle: topB > 0 ? cs.borderTopStyle : botB > 0 ? cs.borderBottomStyle : cs.borderLeftStyle,
          borderAlpha: bColor ? bColor.a : 0,
        }
      }
      const ids = [
        'menu-surface', 'preview-glass', 'preview-btn', 'subagents-pill', 'subagents-panel', 'subagents-head',
        'subagents-title', 'subagents-group-h4', 'goal-panel', 'goal-status', 'bot-topbar', 'bot-topbar-title',
        'bot-topbar-sub', 'bot-topbar-banner', 'bot-banner-sub', 'user-bubble', 'mem-batch-bar', 'mem-batch-label',
        'bot-badge', 'pending-badge', 'bot-pin', 'settings-mask', 'settings-panel', 'settings-header',
        'settings-back-btn', 'settings-rail-label', 'settings-subtabs', 'pa-topbar', 'pa-section', 'pa-muted-copy',
        'pa-composer', 'pa-incognito-btn', 'pa-send-btn', 'pa-queue-dock', 'pa-queue-text', 'audit-bar', 'audit-bar-text',
        'activity-drawer', 'activity-drawer-head', 'activity-drawer-title', 'inbox-drawer', 'inbox-top',
        'inbox-filter-btn', 'setup-window', 'setup-title', 'setup-sub', 'setup-footer', 'setup-quiet',
        'setup-primary', 'token-notch', 'token-panel', 'token-panel-title', 'token-info-btn', 'token-filter-btn',
        'island-hud', 'island-hud-title', 'island-hud-line', 'chat-stat-panel', 'chat-stat-title', 'chat-stat-rule',
        'chat-stat-details', 'history-edit', 'history-edit-note', 'browser-toolbar', 'browser-tool',
        'browser-address', 'browser-feedback',
      ]
      return {
        reducedTransparency: matchMedia('(prefers-reduced-transparency: reduce)').matches,
        moreContrast: matchMedia('(prefers-contrast: more)').matches,
        nodes: Object.fromEntries(ids.map(id => [id, read(id)])),
      }
    })()`)

    const blurGlassIds = [
      'preview-glass', 'goal-panel', 'bot-topbar',
      'mem-batch-bar', 'bot-badge', 'pending-badge', 'settings-mask',
      'pa-queue-dock', 'setup-window', 'chat-stat-panel',
    ]
    const l2ZeroBlurIds = ['subagents-panel', 'subagents-pill', 'subagents-head', 'pa-section', 'inbox-top', 'pa-composer', 'token-notch', 'token-panel', 'island-hud']
    const opaqueGlassIds = [
      'menu-surface', 'preview-glass', 'subagents-panel', 'subagents-pill', 'subagents-head', 'goal-panel', 'bot-topbar',
      'bot-topbar-banner', 'mem-batch-bar', 'bot-badge', 'pending-badge', 'bot-pin',
      'pa-section', 'pa-composer', 'pa-queue-dock', 'inbox-top', 'setup-window',
      'setup-footer', 'token-notch', 'token-panel', 'token-info-btn', 'island-hud', 'chat-stat-panel',
    ]

    // 1. Baseline (no-preference): normal blur is active (on ::before/.material for menu-surface so host is not a Backdrop Root),
    //    L2 surfaces keep zero blur, and [data-kode-scene-motion] disables live blur.
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    await setThemeAndMotion(false, false)
    const baseline = await inspectSurface()
    assert.equal(baseline.reducedTransparency, false)
    assert.equal(baseline.moreContrast, false)
    assert.equal(baseline.nodes['menu-surface'].backdropFilter, 'none', 'baseline menu-surface host avoids Backdrop Root')
    assert.notEqual(baseline.nodes['menu-surface'].beforeBackdropFilter, 'none', 'baseline menu-surface ::before/.material keeps normal backdrop-filter')
    for (const id of blurGlassIds) {
      assert.notEqual(baseline.nodes[id].backdropFilter, 'none', `baseline ${id} should keep normal backdrop-filter`)
    }
    for (const id of l2ZeroBlurIds) {
      assert.equal(baseline.nodes[id].backdropFilter, 'none', `baseline L2 ${id} keeps zero backdrop-filter`)
    }

    await setThemeAndMotion(false, true)
    const motionBaseline = await inspectSurface()
    for (const id of ['goal-panel', 'preview-glass', 'bot-topbar', 'pa-queue-dock', 'setup-window']) {
      assert.equal(motionBaseline.nodes[id].backdropFilter, 'none', `motion scene ${id} disables blur`)
      assert.ok(
        motionBaseline.nodes[id].bgAlpha >= 0.88 && motionBaseline.nodes[id].bgAlpha <= 0.97,
        `motion scene ${id} preserves 90-96% translucent fill (got alpha=${motionBaseline.nodes[id].bgAlpha})`,
      )
    }
    assert.equal(motionBaseline.nodes['pa-composer'].backdropFilter, 'none', 'motion scene pa-composer uses zero blur')
    assert.ok(
      Math.abs(motionBaseline.nodes['pa-composer'].bgAlpha - 0.48) <= 0.02,
      `motion scene pa-composer keeps #0 pure transparent light tint ~0.48 (got alpha=${motionBaseline.nodes['pa-composer'].bgAlpha})`,
    )
    for (const id of l2ZeroBlurIds) {
      assert.equal(motionBaseline.nodes[id].backdropFilter, 'none', `motion scene L2 ${id} keeps zero blur`)
    }

    // 2. prefers-reduced-transparency: reduce across Light & Dark themes (both without and with motion scene).
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'reduce' },
        { name: 'prefers-contrast', value: 'no-preference' },
      ],
    })
    const lumByTheme = {}
    for (const dark of [false, true]) {
      for (const motion of [false, true]) {
        await setThemeAndMotion(dark, motion)
        const snap = await inspectSurface()
        const tag = `${dark ? 'dark' : 'light'}${motion ? '+motion' : ''}`
        assert.equal(snap.reducedTransparency, true, `${tag}: media query should match`)
        for (const id of blurGlassIds) {
          assert.equal(snap.nodes[id].backdropFilter, 'none', `${tag} ${id}: backdropFilter must be none`)
          assert.equal(snap.nodes[id].webkitBackdropFilter, 'none', `${tag} ${id}: webkitBackdropFilter must be none`)
        }
        for (const id of opaqueGlassIds) {
          assert.equal(
            snap.nodes[id].bgAlpha,
            1,
            `${tag} ${id}: background must be solid opaque token (got ${snap.nodes[id].backgroundColor})`,
          )
        }
        assert.ok(snap.nodes['settings-mask'].bgAlpha >= 0.45, `${tag} settings-mask should use solid-grade scrim mask`)
        if (!motion) lumByTheme[dark ? 'dark' : 'light'] = snap.nodes
      }
    }
    // Verify semantic tokens adapt cleanly between light and dark themes (no hardcoded light/dark breakage).
    for (const id of ['menu-surface', 'preview-glass', 'subagents-head', 'goal-panel', 'bot-topbar', 'pa-section', 'inbox-top', 'island-hud', 'chat-stat-panel']) {
      assert.ok(
        lumByTheme.light[id].bgLum > 0.75 && lumByTheme.dark[id].bgLum < 0.08,
        `${id} must switch between light solid token (lum=${lumByTheme.light[id].bgLum.toFixed(3)}) and dark solid token (lum=${lumByTheme.dark[id].bgLum.toFixed(3)})`,
      )
    }

    // 3. prefers-contrast: more across Light & Dark themes (blur off + solid 1px borders + >=4.5:1 WCAG contrast).
    await cdp('Emulation.setEmulatedMedia', {
      features: [
        { name: 'prefers-reduced-transparency', value: 'no-preference' },
        { name: 'prefers-contrast', value: 'more' },
      ],
    })

    const borderIds = [
      'menu-surface', 'preview-glass', 'preview-btn', 'subagents-pill', 'subagents-panel', 'subagents-head',
      'goal-panel', 'bot-topbar', 'bot-topbar-banner', 'user-bubble', 'mem-batch-bar', 'bot-badge',
      'pending-badge', 'bot-pin', 'settings-panel', 'settings-header', 'settings-back-btn', 'settings-subtabs',
      'pa-topbar', 'pa-section', 'pa-composer', 'pa-incognito-btn', 'pa-send-btn', 'pa-queue-dock', 'audit-bar',
      'activity-drawer', 'activity-drawer-head', 'inbox-drawer',
      'inbox-top', 'inbox-filter-btn', 'setup-window', 'setup-footer', 'setup-quiet', 'setup-primary',
      'token-notch', 'token-panel', 'token-info-btn', 'token-filter-btn', 'island-hud', 'chat-stat-panel',
      'chat-stat-rule', 'history-edit', 'browser-toolbar', 'browser-address', 'browser-feedback',
    ]
    const contrastIds = [
      'menu-surface', 'preview-btn', 'subagents-pill', 'subagents-title', 'subagents-group-h4',
      'goal-status', 'bot-topbar-title', 'bot-topbar-sub', 'bot-banner-sub', 'user-bubble',
      'mem-batch-label', 'bot-badge', 'pending-badge', 'settings-back-btn', 'settings-rail-label',
      'pa-muted-copy', 'pa-send-btn', 'pa-queue-text', 'audit-bar-text', 'activity-drawer-title',
      'inbox-filter-btn', 'setup-title', 'setup-sub',
      'setup-quiet', 'setup-primary', 'token-panel-title', 'token-info-btn', 'token-filter-btn',
      'island-hud-title', 'island-hud-line', 'chat-stat-title', 'chat-stat-details',
      'history-edit-note', 'browser-tool', 'browser-address', 'browser-feedback',
    ]

    for (const [reducedTrans, motion] of [['no-preference', false], ['reduce', true]]) {
      await cdp('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-reduced-transparency', value: reducedTrans },
          { name: 'prefers-contrast', value: 'more' },
        ],
      })
      for (const dark of [false, true]) {
        await setThemeAndMotion(dark, motion)
        const snap = await inspectSurface()
        const tag = `${dark ? 'dark' : 'light'}+contrast${reducedTrans === 'reduce' ? '+reducedTrans' : ''}${motion ? '+motion' : ''}`
        assert.equal(snap.moreContrast, true, `${tag}: prefers-contrast: more should match`)

        for (const id of blurGlassIds) {
          assert.equal(snap.nodes[id].backdropFilter, 'none', `${tag} ${id}: backdropFilter must be none`)
          assert.equal(snap.nodes[id].webkitBackdropFilter, 'none', `${tag} ${id}: webkitBackdropFilter must be none`)
        }
        for (const id of opaqueGlassIds) {
          assert.equal(snap.nodes[id].bgAlpha, 1, `${tag} ${id}: background must be opaque`)
        }
        for (const id of borderIds) {
          assert.equal(snap.nodes[id].maxBorderWidth, 1, `${tag} ${id}: expected crisp 1px border (got ${snap.nodes[id].maxBorderWidth}px)`)
          assert.equal(snap.nodes[id].borderStyle, 'solid', `${tag} ${id}: expected solid border`)
          assert.ok(snap.nodes[id].borderAlpha >= 0.45, `${tag} ${id}: border color must be high-contrast non-translucent (alpha=${snap.nodes[id].borderAlpha})`)
        }
        for (const id of contrastIds) {
          assert.equal(snap.nodes[id].opacity, 1, `${tag} ${id}: opacity must be 1 for legible contrast`)
          assert.ok(
            snap.nodes[id].contrast >= 4.5,
            `${tag} ${id}: expected WCAG contrast >= 4.5:1, got ${snap.nodes[id].contrast.toFixed(2)}:1 (fg=${snap.nodes[id].color}, bg=${snap.nodes[id].backgroundColor})`,
          )
        }
      }
    }
  } finally {
    try { ws?.close() } catch {}
    await chrome.close()
  }
})
