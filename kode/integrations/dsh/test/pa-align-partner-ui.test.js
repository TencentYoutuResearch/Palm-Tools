/**
 * PA <-> Partner UI alignment regression suite (PR 6a + PR 6b):
 * - Topbar 100% alignment with PartnerLiquidGlassHeader (PR #495 Option B + PR #498 narrow rightbar fix)
 * - Shared UI primitives (ui-primitives.js) & upstream DSH primitives adoption across PA Settings, Governance, Evolution Cards & Chat
 * - Headless Chrome dark + light verification across narrow viewports with expanded floating rightbar,
 *   Option B poster glass, prefers-reduced-transparency / prefers-contrast solid fallbacks, and 2x Retina captures.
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

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8')
const agentClientEntry = read('../src/agent-client.js')
const paStylesSource = read('../src/agent-client/pa-styles.js')
const paPartnerSource = read('../src/agent-client/pa-partner.js')
const paCockpitSource = read('../src/agent-client/pa-cockpit.js')
const paGovernanceSource = read('../src/agent-client/pa-governance.js')
const paEvolutionSource = read('../src/agent-client/pa-evolution-cards.js')
const paPrivacySource = read('../src/agent-client/pa-privacy.js')
const paTurnsSource = read('../src/agent-client/pa-turns.js')
const paQuoteSource = read('../src/agent-client/pa-quote.js')
const paCollabSource = read('../src/agent-client/pa-collaboration.js')
const stylesSource = readSection('styles.js')

function extractTemplateLiteral(source, startToken) {
  const idx = source.indexOf(startToken)
  assert.ok(idx >= 0, `missing template token: ${startToken}`)
  const open = source.lastIndexOf('`', idx)
  let pos = open + 1
  while (pos < source.length) {
    if (source[pos] === '\\') { pos += 2; continue }
    if (source[pos] === '`') {
      const raw = source.slice(open, pos + 1).replace(/\$\{([a-zA-Z0-9_]+)\}/g, (_, n) => (n.includes('Size') ? '16' : ''))
      return new Function(`return ${raw}`)()
    }
    pos += 1
  }
  throw new Error(`unterminated template literal for ${startToken}`)
}

function parseAlpha(color) {
  const s = String(color || '').trim()
  if (!s || s === 'transparent' || s === 'rgba(0, 0, 0, 0)') return 0
  const slash = /\/\s*([0-9.]+)\s*\)/.exec(s)
  if (slash) return Number(slash[1])
  const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\s*\)$/.exec(s)
  if (rgba) return Number(rgba[1])
  return 1
}

test('static contract: PA topbar removes inline 30x30/rgba overrides, aligns PR #495/#498 CSS rules, and adopts shared UI primitives', () => {
  // 1. Topbar parity in pa-partner.js, pa-privacy.js, pa-cockpit.js, pa-styles.js
  assert.doesNotMatch(paPartnerSource, /width:\s*30,\s*height:\s*30/, 'PaSessionTransportAdapter removes hardcoded 30x30 inline style so @container tiers shrink cleanly')
  assert.doesNotMatch(paPartnerSource, /rgba\(155,\s*112,\s*244/, 'PaSessionTransportAdapter removes inline purple rgba override')
  assert.match(paPartnerSource, /hasSceneHint\s*=\s*false/, 'PaSessionTransportAdapter accepts hasSceneHint')
  assert.match(paPartnerSource, /title:\s*panelTitle/, 'PaSessionTransportAdapter utilities button sets title alongside aria-label')
  assert.doesNotMatch(paPartnerSource, /,\s*'☰'\s*\)/, 'PaSessionTransportAdapter replaces raw hamburger glyph with SVG icon')
  assert.match(paCockpitSource, /hasSceneHint:\s*paHasScene/, 'KodePaPage forwards hasSceneHint to PaSessionTransportAdapter')
  assert.match(paCockpitSource, /'data-kode-topbar':\s*'partner'/, 'KodePaPage marks data-kode-topbar="partner"')

  assert.doesNotMatch(paPrivacySource, /width:\s*30,\s*height:\s*30/, 'SessionPaPrivacyAction removes hardcoded inline 30x30 style')
  assert.match(paPrivacySource, /kode-pg-glass-btn kode-pa-privacy-pill/, 'SessionPaPrivacyAction adopts partner glass button class')

  assert.match(paStylesSource, /\.kode-pg-avatar\s*>\s*\.kode-pa-avatar-orb,\s*\.kode-pg-avatar\s*>\s*\.kode-pa-avatar-frame\s*\{[^}]*width:\s*24px\s*!important;[^}]*height:\s*24px\s*!important;[^}]*border-radius:\s*50%\s*!important;/, 'locks PA topbar avatar to 24x24 circle')
  assert.match(paStylesSource, /margin-inline-start:\s*0;\s*margin-inline-end:\s*0;/, 'resets margin-inline-end to prevent rightbar inset double-subtraction')
  assert.match(paStylesSource, /body\[data-kode-scene-glass="snapshot"\]\s+\.kode-pa-page\s+\.kode-pg-island:not\(\.kode-pg-tools\)/, 'applies Option B poster glass snapshot to PA topbar islands')
  assert.match(paStylesSource, /body\[data-kode-scene-glass="fallback"\]\s+\.kode-pa-page\s+\.kode-pg-island:not\(\.kode-pg-tools\)/, 'applies Option B safe fallback to PA topbar islands')
  assert.match(paStylesSource, /@container kode-pg-bar \(max-width:\s*168px\)/, 'defines @container icon fallback for trajectory tab in PA topbar')
  assert.match(paStylesSource, /\.kode-bot-settings\[data-partner-workbench="b"\]\s+\.kode-pa-section/, 'aligns PA sections to Plan B partner workbench surface')

  // 2. PR 6b shared UI primitives & upstream DSH primitives adoption across PA files
  for (const prim of ['KodeTag', 'KodeSegmentedChoice', 'KodeBanner', 'KodeFilterChips', 'KodeIconButton', 'KodeEmptyState', 'KodeInlineAlert', 'Button', 'SelectField']) {
    assert.match(paPartnerSource, new RegExp(`\\b${prim}\\b`), `pa-partner.js adopts ${prim}`)
  }
  for (const prim of ['KodeTag', 'KodeSegmentedChoice', 'KodeBanner', 'KodeInlineAlert', 'KodeInlineConfirm', 'KodeIconButton', 'KodeEmptyState', 'Button', 'Input']) {
    assert.match(paGovernanceSource, new RegExp(`\\b${prim}\\b`), `pa-governance.js adopts ${prim}`)
  }
  for (const prim of ['KodeTag', 'KodeSegmentedChoice', 'KodeBanner', 'KodeEmptyState', 'Button', 'Checkbox']) {
    assert.match(paEvolutionSource, new RegExp(`\\b${prim}\\b`), `pa-evolution-cards.js adopts ${prim}`)
  }
  for (const prim of ['KodeInlineAlert', 'KodeEmptyState', 'KodeIconButton', 'Button']) {
    assert.match(paCockpitSource, new RegExp(`\\b${prim}\\b`), `pa-cockpit.js adopts ${prim}`)
  }
  assert.match(paTurnsSource, /\bKodeIconButton\b[\s\S]*\bKodeTag\b[\s\S]*\bKodeInlineAlert\b/, 'pa-turns.js adopts KodeIconButton, KodeTag, KodeInlineAlert')
  assert.match(paQuoteSource, /\bKodeIconButton\b/, 'pa-quote.js adopts KodeIconButton')
  assert.match(paCollabSource, /\bKodeTag\b/, 'pa-collaboration.js adopts KodeTag')
  assert.match(paEvolutionSource, /@media \(prefers-contrast: more\)/, 'pa-evolution-cards.js enforces prefers-contrast solid fallbacks')

  // 3. Respect ratchet maxLines for pa-cockpit.js
  const cockpitLines = paCockpitSource.split('\n').length - Number(paCockpitSource.endsWith('\n'))
  assert.ok(cockpitLines <= 1648, `pa-cockpit.js (${cockpitLines} lines) stays within ratchet maxLines 1648`)
})

test('headless Chrome: PA topbar narrow-rightbar matrix, Option B glass, a11y fallbacks, and Plan B workbench in dark + light themes with 2x Retina screenshots', { skip: skipChrome, timeout: 90000 }, async t => {
  const syncFnStart = agentClientEntry.indexOf('  function parseFloatingSidebarExpandedWidth(')
  const syncFnEnd = agentClientEntry.indexOf('  return { inject:', syncFnStart)
  assert.ok(syncFnStart >= 0 && syncFnEnd > syncFnStart)
  const syncFnSource = agentClientEntry.slice(syncFnStart, syncFnEnd)

  const baseStylesCss = extractTemplateLiteral(stylesSource, '.kode-ui-tag{')
  const paCss = extractTemplateLiteral(paStylesSource, '--pa-canvas: var(--dsw-alias-bg-base')
  const evoCss = extractTemplateLiteral(paEvolutionSource, '--kode-pa-glass-card:')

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
    --dsw-alias-bg-base: #ffffff;
    --dsw-alias-bg-layer-1: #ffffff;
    --dsw-alias-bg-layer-2: #f8fafc;
    --dsw-alias-bg-module-platform: #f1f5f9;
    --dsw-specific-sidebar-fill: #f8fafc;
    --dsw-specific-input-major: #ffffff;
    --dsw-specific-bubble: #eef3fc;
    --dsw-alias-label-primary: #0f172a;
    --dsw-alias-label-secondary: #334155;
    --dsw-alias-label-tertiary: #64748b;
    --dsw-alias-label-caption: #64748b;
    --dsw-alias-border-l1: rgba(15, 23, 42, 0.10);
    --dsw-alias-border-l2: rgba(15, 23, 42, 0.12);
    --dsw-alias-border-l3: rgba(15, 23, 42, 0.08);
    --dsw-alias-border-l4: rgba(15, 23, 42, 0.16);
    --dsw-alias-state-business-primary: #2563eb;
    --dsw-alias-state-warn-primary: #d97706;
    --dsw-alias-state-error-primary: #dc2626;
    --dsw-alias-state-success-primary: #16a34a;
    --dsw-alias-appearance-selected-border: #334155;
    --dsw-radius-xs: 4px;
    --dsw-radius-sm: 6px;
    --dsw-radius-md: 10px;
    --dsw-radius-lg: 12px;
    --dsw-radius-xl: 16px;
    --kode-glass-blurred-poster: linear-gradient(135deg, #bfdbfe 0%, #ddd6fe 52%, #fbcfe8 100%);
  }
  body[data-ds-dark-theme] {
    --dsw-alias-bg-base: #0f172a;
    --dsw-alias-bg-layer-1: #161b26;
    --dsw-alias-bg-layer-2: #1e2433;
    --dsw-alias-bg-module-platform: #1e2433;
    --dsw-specific-sidebar-fill: #111827;
    --dsw-specific-input-major: #1a2030;
    --dsw-specific-bubble: #232a3d;
    --dsw-alias-label-primary: #f8fafc;
    --dsw-alias-label-secondary: #cbd5e1;
    --dsw-alias-label-tertiary: #94a3b8;
    --dsw-alias-label-caption: #94a3b8;
    --dsw-alias-border-l1: rgba(255, 255, 255, 0.10);
    --dsw-alias-border-l2: rgba(255, 255, 255, 0.14);
    --dsw-alias-border-l3: rgba(255, 255, 255, 0.09);
    --dsw-alias-border-l4: rgba(255, 255, 255, 0.20);
    --dsw-alias-state-business-primary: #60a5fa;
    --dsw-alias-appearance-selected-border: #cbd5e1;
    --kode-glass-blurred-poster: linear-gradient(135deg, #1d4ed8 0%, #4338ca 52%, #6d28d9 100%);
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
  [data-global-panel] { width: 100%; height: 100%; display: flex; flex-direction: column; }
  [data-sidebar-right-panel="push"] {
    position: absolute; top: 0; right: 0; bottom: 0;
    width: var(--dsh-sidebar-right-panel-width, 0px);
    height: 100%; display: flex; flex-direction: column;
  }
  [data-sidebar-right-panel="push"]:not([data-sidebar-right-open]) { width: 0; overflow: hidden; pointer-events: none; }
  [data-dockkit-surface], [data-dockkit-host="dock"] { width: 100%; height: 100%; display: flex; flex-direction: column; }
  [data-dockkit-pane] { flex: 1; min-height: 0; display: flex; flex-direction: column; }
  [data-dockkit-strip] { height: 38px; display: flex; align-items: center; justify-content: space-between; padding: 0 12px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
  [data-dockkit-pane-body] { flex: 1; min-height: 0; padding: 12px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
  .sb-mock-header { padding: 10px 12px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); display: flex; align-items: center; justify-content: space-between; }
  .mock-scene { background: linear-gradient(135deg, #c7d2fe 0%, #ddd6fe 50%, #fbcfe8 100%); }
  body[data-ds-dark-theme] .mock-scene { background: linear-gradient(135deg, #1e3a8a 0%, #4338ca 50%, #581c87 100%); }
  .mock-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 28px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; font-weight: 500; cursor: pointer; }
  .mock-btn.is-primary { background: var(--dsw-alias-state-business-primary); color: #ffffff; border-color: transparent; }
  ${baseStylesCss}
  ${paCss}
  ${evoCss}
</style>
</head>
<body data-ds-dark-theme="" data-kode-scene-glass="snapshot">
  <div id="root"><div data-slot="root">
    <div id="frame" class="AppFrame_frame">
      <div id="sidebar-col" class="AppFrame_sidebarCol">
        <div data-slot="sidebar">
          <div class="Sidebar_root">
            <div class="sb-mock-header"><span>Kode · PA</span><button type="button" data-sidebar-toggle="">◧</button></div>
          </div>
        </div>
      </div>
      <div id="center-col" class="AppFrame_centerCol">
        <div id="gp" data-global-panel="">
          <div id="pa-page" class="kode-pa-page" data-kode-topbar="partner">
            <header id="pa-header" class="kode-pa-glass-header" data-window-drag="">
              <div id="pg-bar" class="kode-pg-bar" data-kode-partner-topbar="" data-kode-scene-hint="" data-width-tier="full" data-partner-session="main">
                <div id="pg-left" class="kode-pg-island kode-pg-left" data-window-drag-exclude="">
                  <span id="pg-avatar" class="kode-pg-avatar" title="Kira">
                    <span class="kode-pa-avatar-orb" style="width:24px;height:24px;border-radius:6.5px">✦</span>
                  </span>
                  <nav id="pg-identity" class="kode-pg-identity" aria-label="Kira">
                    <span class="kode-pg-crumb-seg is-current"><span id="pg-name" class="kode-pg-name">Kira</span></span>
                  </nav>
                  <div id="pg-seg" class="kode-pg-seg" role="tablist" data-conversation-tabs="">
                    <button type="button" role="tab" class="kode-pg-seg-btn is-active" data-view-id="chat" aria-label="对话" title="对话">对话</button>
                    <button type="button" role="tab" class="kode-pg-seg-btn" data-view-id="kode-bot-settings" aria-label="伙伴设置" title="伙伴设置">伙伴设置</button>
                  </div>
                </div>
                <div id="pg-spacer" class="kode-pg-drag-spacer" data-window-drag="" aria-hidden="true"></div>
                <div class="kode-pg-right-wrap">
                  <div id="pg-tools" class="kode-pg-island kode-pg-tools" data-window-drag-exclude="" data-fold-mode="none" data-overflow-open="false">
                    <div id="pg-tray" class="kode-pg-tools-tray" data-tray-mode="none" data-tray-open="false">
                      <span class="kode-pg-slot kode-pg-slot-actions">
                        <button id="pa-incog-btn" type="button" class="kode-pg-glass-btn kode-pa-incognito-action" data-pa-action="incognito-toggle" aria-label="无痕会话" title="无痕会话" aria-pressed="false">
                          <svg class="kode-pg-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M2 2l12 12"/><path d="M3 8s2-4 5-4 5 4 5 4-2 4-5 4-5-4-5-4z"/></svg>
                        </button>
                      </span>
                      <span id="pg-util-group" class="kode-pg-utilities-group" data-utilities-folded="false" data-utilities-open="false">
                        <span class="kode-pg-slot kode-pg-slot-utilities">
                          <button id="pa-board-btn" type="button" class="kode-pg-glass-btn" aria-label="伙伴看板" title="伙伴看板" aria-pressed="false">
                            <svg class="kode-pg-ic" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45"><rect x="2.2" y="2.7" width="11.6" height="10.6" rx="2"/><path d="M10 2.7v10.6"/></svg>
                          </button>
                        </span>
                      </span>
                    </div>
                    <button id="pg-overflow" type="button" class="kode-pg-glass-btn kode-pg-overflow-btn" data-kode-pg-overflow="" aria-label="更多工具" title="更多工具" style="display:none">≡</button>
                    <button id="pg-more" type="button" class="kode-pg-glass-btn kode-pg-more-btn" data-kode-pg-more="" aria-label="更多视图与插件" title="更多视图与插件">⋯</button>
                  </div>
                </div>
              </div>
            </header>
            <div class="kode-pa-body" style="flex-direction:row">
              <section id="pa-scroll" class="kode-pa-tab-scroll kode-pa-bot-settings-scroll mock-scene" data-kode-scene="aurora">
                <div class="kode-settings-page kode-agent-settings kode-bot-settings" data-partner-workbench="b">
                  <header class="kode-bot-settings-topbar">
                    <div class="kode-bot-brand-left">
                      <span class="kode-bot-wb-avatar"><span class="kode-pa-avatar-orb" style="width:36px;height:36px;border-radius:10px">✦</span></span>
                      <div class="kode-bot-brand-meta">
                        <div class="kode-bot-brand-title">
                          <h2>Kira</h2>
                          <span class="kode-ui-tag kode-ui-tag--kind kode-ui-tag--xs" data-tone="outline">PA 替身</span>
                          <span class="kode-ui-tag kode-ui-tag--info kode-ui-tag--xs" data-tone="info">主动托管</span>
                        </div>
                        <span class="kode-bot-brand-sub">跨设备伙伴协调与治理设置</span>
                      </div>
                    </div>
                  </header>
                  <div class="kode-settings-nav-row">
                    <nav class="kode-settings-nav kode-bot-settings-nav" aria-label="设置分类">
                      <button type="button" aria-current="page">伙伴看板</button>
                      <button type="button">身份与准则</button>
                      <button type="button">外观</button>
                      <button type="button">运行时</button>
                      <button type="button">委派</button>
                      <button type="button">记忆</button>
                    </nav>
                  </div>
                  <section class="kode-settings-section kode-bot-settings-pane">
                    <div class="kode-pa-board-root" data-pa-partner-board="1">
                      <div class="kode-pa-fleet-health">
                        <div class="kode-pa-health-kpi"><span class="kode-pa-health-label">舰队健康度</span><div class="kode-pa-health-val">100% <span class="kode-pa-health-sub">3/3 正常</span></div></div>
                        <div class="kode-pa-health-kpi"><span class="kode-pa-health-label">在途子任务</span><div class="kode-pa-health-val">2 <span class="kode-pa-health-sub">1 项待确认</span></div></div>
                        <div class="kode-pa-health-kpi"><span class="kode-pa-health-label">配额 / 劣化告警</span><div class="kode-pa-health-val">0 <span class="kode-pa-health-sub">路由健康</span></div></div>
                        <div class="kode-pa-health-kpi"><span class="kode-pa-health-label">闲置伙伴治理</span><div class="kode-pa-health-val">1 <span class="kode-pa-health-sub">Docs-Bot</span></div></div>
                      </div>
                      <div id="pa-lock-banner" class="kode-ui-banner kode-ui-banner--info kode-pa-lock-banner" data-tone="info" data-pa-lock-banner="1" role="status">
                        <div class="kode-ui-banner-body">
                          <div class="kode-ui-banner-copy">
                            <strong class="kode-ui-banner-title">底层文件直写已封锁 · SOP / DoD 处于受保护只读状态</strong>
                            <p class="kode-ui-banner-desc">AGENT.md 与 SOP.md 已启用 0444 只读锁；所有变更必须经进化提案留痕并受 7 天试用保护。</p>
                          </div>
                        </div>
                        <div class="kode-ui-banner-action">
                          <button type="button" class="mock-btn">查看 AGENT.md (v4)</button>
                          <button type="button" class="mock-btn">查看 SOP.md (v2)</button>
                        </div>
                      </div>
                      <div class="kode-pa-board-toolbar">
                        <div class="kode-ui-filter-chips kode-pa-device-pills" role="group" aria-label="跨设备伙伴状态">
                          <button type="button" class="kode-ui-filter-chip kode-ui-filter-chip--active" aria-pressed="true"><span class="kode-ui-filter-chip-label">全部设备 (2)</span></button>
                          <button type="button" class="kode-ui-filter-chip" aria-pressed="false"><span class="kode-ui-filter-chip-label"><span class="kode-pa-dot-mini"></span> Mac Studio</span></button>
                        </div>
                        <div class="kode-ui-segmented kode-ui-segmented--sm kode-pa-segmented" role="radiogroup" aria-label="伙伴看板">
                          <button type="button" role="radio" aria-checked="true" class="is-active">全部</button>
                          <button type="button" role="radio" aria-checked="false">进行中</button>
                          <button type="button" role="radio" aria-checked="false">待命</button>
                        </div>
                      </div>
                      <article id="pa-evo-card" class="kode-pa-evo-card" data-kind="tune_delegation_role" data-tone="warn" data-risk="l2" data-state="pending">
                        <div class="kode-pa-evo-topband"></div>
                        <div class="kode-pa-evo-head">
                          <div class="kode-pa-evo-head-left">
                            <div class="kode-pa-evo-icon is-warn">⚡</div>
                            <div class="kode-pa-evo-titles">
                              <div class="kode-pa-evo-kicker"><span>委派路由调优</span><span>·</span><code>frontend · Mac Studio</code></div>
                              <h3 class="kode-pa-evo-title">切换前端 UI 委派路由至高速模型</h3>
                            </div>
                          </div>
                          <div class="kode-pa-evo-head-tags">
                            <span id="pa-tag-sample" class="kode-ui-tag kode-ui-tag--version kode-ui-tag--xs kode-ui-tag--mono kode-pa-tag is-mono">tune_delegation_role</span>
                            <span class="kode-ui-tag kode-ui-tag--info kode-ui-tag--xs kode-pa-tag is-accent">L2 预审拍板</span>
                          </div>
                        </div>
                        <div class="kode-pa-evo-body">
                          <div class="kode-pa-diff-route">
                            <div class="kode-pa-diff-side is-old"><span class="kode-pa-diff-label">当前劣化路由</span><span class="kode-pa-diff-val">codex / legacy-v1</span></div>
                            <div class="kode-pa-diff-arrow">→</div>
                            <div class="kode-pa-diff-side"><span class="kode-pa-diff-label">推荐切换目标</span><span class="kode-pa-diff-val"><span class="kode-ui-tag kode-ui-tag--success kode-ui-tag--xs kode-pa-tag is-ok">推荐</span> antigravity / neon</span></div>
                          </div>
                        </div>
                        <div class="kode-pa-evo-foot">
                          <span class="kode-pa-evo-foot-note">批准后生成版本快照并受 7 天试用保护</span>
                          <div class="kode-pa-evo-actions">
                            <button type="button" class="mock-btn">驳回</button>
                            <button type="button" class="mock-btn is-primary">批准并开启 7 天试用</button>
                          </div>
                        </div>
                      </article>
                    </div>
                  </section>
                </div>
              </section>
            </div>
          </div>
        </div>
      </div>
      <div id="rightbar-col" class="AppFrame_rightbarCol" data-rightbar-col="">
        <div data-sidebar-right-session="sess-pa">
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

    window.__setState = ({ dark, vw, leftOpen, rightWidth }) => {
      document.body.toggleAttribute('data-ds-dark-theme', Boolean(dark));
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
      if (rightWidth > 0) {
        frame.removeAttribute('data-rightbar-collapsed');
        frame.style.gridTemplateColumns = \`\${sbTrack}px minmax(0px, 1fr) minmax(0px, \${rightWidth}px)\`;
        panel.setAttribute('data-sidebar-right-open', '');
        panel.style.setProperty('--dsh-sidebar-right-panel-width', \`\${rightWidth}px\`);
      } else {
        frame.setAttribute('data-rightbar-collapsed', '');
        frame.style.gridTemplateColumns = \`\${sbTrack}px minmax(0px, 1fr) 0px\`;
        panel.removeAttribute('data-sidebar-right-open');
        panel.style.setProperty('--dsh-sidebar-right-panel-width', '0px');
      }
      document.body.offsetHeight;
      for (const a of document.getAnimations()) a.finish();
      syncTier();
    };

    window.__measure = () => {
      for (const a of document.getAnimations()) a.finish();
      syncTier();
      document.body.offsetHeight;
      const rect = id => {
        const el = document.getElementById(id);
        const r = el.getBoundingClientRect();
        return { left: +r.left.toFixed(1), top: +r.top.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1), width: +r.width.toFixed(1), height: +r.height.toFixed(1) };
      };
      const header = document.getElementById('pa-header');
      const leftEl = document.getElementById('pg-left');
      const toolsEl = document.getElementById('pg-tools');
      const toolsBefore = getComputedStyle(toolsEl, '::before');
      const leftCs = getComputedStyle(leftEl);
      const evoCs = getComputedStyle(document.getElementById('pa-evo-card'));
      const lockCs = getComputedStyle(document.getElementById('pa-lock-banner'));
      const tagCs = getComputedStyle(document.getElementById('pa-tag-sample'));
      const incogEl = document.getElementById('pa-incog-btn');
      const boardEl = document.getElementById('pa-board-btn');
      const avatarOrb = document.querySelector('#pg-avatar > .kode-pa-avatar-orb');
      const orbRect = avatarOrb.getBoundingClientRect();
      const frame = document.getElementById('frame');
      const rightOpen = !frame.hasAttribute('data-rightbar-collapsed');
      const scroll = document.getElementById('pa-scroll');
      return {
        tier: bar.getAttribute('data-width-tier'),
        rightOpen,
        sidebar: rect('sidebar-col'),
        header: rect('pa-header'),
        leftIsland: rect('pg-left'),
        rightIsland: rect('pg-tools'),
        avatar: rect('pg-avatar'),
        avatarOrb: { width: +orbRect.width.toFixed(1), height: +orbRect.height.toFixed(1), radius: getComputedStyle(avatarOrb).borderRadius },
        rbPane: rect('rb-pane'),
        incogBtn: { w: +incogEl.getBoundingClientRect().width.toFixed(1), h: +incogEl.getBoundingClientRect().height.toFixed(1), title: incogEl.getAttribute('title'), ariaLabel: incogEl.getAttribute('aria-label') },
        boardBtn: { w: +boardEl.getBoundingClientRect().width.toFixed(1), h: +boardEl.getBoundingClientRect().height.toFixed(1), title: boardEl.getAttribute('title'), ariaLabel: boardEl.getAttribute('aria-label') },
        headerOverflowX: +(header.scrollWidth - header.clientWidth).toFixed(1),
        leftOverflowX: +(leftEl.scrollWidth - leftEl.clientWidth).toFixed(1),
        toolsOverflowX: +(toolsEl.scrollWidth - toolsEl.clientWidth).toFixed(1),
        workbenchOverflowX: +(scroll.scrollWidth - scroll.clientWidth).toFixed(1),
        leftIslandStyle: { bg: leftCs.backgroundColor, bgImg: leftCs.backgroundImage, backdrop: leftCs.backdropFilter || leftCs.webkitBackdropFilter || 'none' },
        toolsBeforeStyle: { bg: toolsBefore.backgroundColor, bgImg: toolsBefore.backgroundImage, backdrop: toolsBefore.backdropFilter || toolsBefore.webkitBackdropFilter || 'none' },
        evoStyle: { bg: evoCs.backgroundColor, backdrop: evoCs.backdropFilter || evoCs.webkitBackdropFilter || 'none' },
        lockStyle: { bg: lockCs.backgroundColor, backdrop: lockCs.backdropFilter || lockCs.webkitBackdropFilter || 'none' },
        tagStyle: { bg: tagCs.backgroundColor, color: tagCs.color },
      };
    };
  </script>
</body>
</html>`

  const chrome = await launchHeadlessChrome({ flags: ['--no-sandbox', '--disable-gpu'], prefix: 'kode-pa-align-' })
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
    if (out.exceptionDetails) throw new Error(out.exceptionDetails.exception?.description || out.exceptionDetails.text)
    return out.result?.value
  }
  const settle = () => evalJs('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(r))))')

  await cdp('Page.enable')
  await cdp('Page.setDocumentContent', { frameId: pageTarget.id, html })
  await settle()

  const matrix = [
    { vw: 1280, vh: 820, leftOpen: true, rightWidth: 0, capture: true },
    { vw: 1280, vh: 820, leftOpen: true, rightWidth: 420, capture: false },
    { vw: 1024, vh: 768, leftOpen: true, rightWidth: 500, capture: false },
    { vw: 900, vh: 700, leftOpen: true, rightWidth: 420, capture: false },
    { vw: 900, vh: 700, leftOpen: false, rightWidth: 500, capture: false },
  ]

  const screenshotPaths = {}
  for (const dark of [true, false]) {
    const theme = dark ? 'dark' : 'light'
    for (const c of matrix) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: c.vw, height: c.vh, deviceScaleFactor: 2, mobile: false })
      await evalJs(`window.__setState(${JSON.stringify({ dark, vw: c.vw, leftOpen: c.leftOpen, rightWidth: c.rightWidth })})`)
      await settle()
      const m = await evalJs('window.__measure()')
      const label = `${theme} ${c.vw}x${c.vh} left=${c.leftOpen ? 'open' : 'closed'} rb=${c.rightWidth}`

      // 1. Fixed 24x24 circular unclipped avatar
      assert.equal(m.avatar.width, 24, `${label}: .kode-pg-avatar locked to 24px width`)
      assert.equal(m.avatar.height, 24, `${label}: .kode-pg-avatar locked to 24px height`)
      assert.equal(m.avatarOrb.width, 24, `${label}: PA orb locked to 24px inside topbar`)
      assert.equal(m.avatarOrb.height, 24, `${label}: PA orb height locked to 24px`)
      assert.equal(m.avatarOrb.radius, '50%', `${label}: PA orb is circular inside .kode-pg-avatar`)
      assert.ok(m.avatar.left >= m.leftIsland.left + 2 && m.avatar.right <= m.leftIsland.right - 2, `${label}: avatar stays unclipped inside left island`)

      // 2. Dual-island clearance & zero overlap with sidebars (no double rightbar subtraction)
      assert.ok(m.leftIsland.right <= m.rightIsland.left - 4, `${label}: leftIsland (${m.leftIsland.right}) clears rightIsland (${m.rightIsland.left})`)
      assert.ok(m.leftIsland.left >= m.sidebar.right, `${label}: leftIsland (${m.leftIsland.left}) clears left sidebar (${m.sidebar.right})`)
      if (m.rightOpen) {
        assert.ok(m.rightIsland.right <= m.rbPane.left, `${label}: rightIsland (${m.rightIsland.right}) stays left of floating rightbar (${m.rbPane.left})`)
        // Header right edge aligns with floating rightbar left edge (not double-subtracted!)
        assert.ok(Math.abs(m.header.right - m.rbPane.left) <= 16, `${label}: header.right (${m.header.right}) aligns cleanly to rightbar (${m.rbPane.left}) without double subtraction`)
      }

      // 3. Zero horizontal overflow & both title + aria-label on icon buttons
      assert.ok(m.headerOverflowX <= 1, `${label}: 0 header overflow (${m.headerOverflowX})`)
      assert.ok(m.leftOverflowX <= 1, `${label}: 0 leftIsland overflow (${m.leftOverflowX})`)
      assert.ok(m.toolsOverflowX <= 1, `${label}: 0 tools overflow (${m.toolsOverflowX})`)
      assert.ok(m.workbenchOverflowX <= 1, `${label}: 0 workbench overflow (${m.workbenchOverflowX})`)
      assert.ok(m.incogBtn.title && m.incogBtn.ariaLabel, `${label}: incognito button has title & aria-label`)
      assert.ok(m.boardBtn.title && m.boardBtn.ariaLabel, `${label}: panel button has title & aria-label`)

      // 4. Option B poster glass (0 live GPU blur)
      assert.equal(m.leftIslandStyle.backdrop, 'none', `${label}: leftIsland uses 0 live GPU blur`)
      assert.equal(m.toolsBeforeStyle.backdrop, 'none', `${label}: tools::before uses 0 live GPU blur`)
      assert.match(m.leftIslandStyle.bgImg, /linear-gradient/, `${label}: leftIsland paints Option B poster-slice tint`)
      assert.match(m.toolsBeforeStyle.bgImg, /linear-gradient/, `${label}: tools::before paints Option B poster-slice tint`)
      assert.equal(m.evoStyle.backdrop, 'none', `${label}: evo card uses 0 live GPU blur`)

      // 5. Capture 2x Retina screenshots for dark + light (wide + narrow rightbar composite)
      if (c.capture) {
        const { data: wideB64 } = await cdp('Page.captureScreenshot', { format: 'png' })
        // Also capture narrow rightbar expanded state
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1024, height: 768, deviceScaleFactor: 2, mobile: false })
        await evalJs(`window.__setState(${JSON.stringify({ dark, vw: 1024, leftOpen: true, rightWidth: 460 })})`)
        await settle()
        const narrowM = await evalJs('window.__measure()')
        assert.ok(narrowM.avatar.width === 24 && narrowM.leftIsland.right <= narrowM.rightIsland.left - 4 && narrowM.rightIsland.right <= narrowM.rbPane.left)
        const { data: narrowB64 } = await cdp('Page.captureScreenshot', {
          format: 'png',
          clip: { x: 0, y: 0, width: 1024, height: 92, scale: 1 },
        })
        const outFile = process.platform === 'win32'
          ? join(tmpdir(), `pa-align-partner-ui-${theme}-2x.png`)
          : `/tmp/pa-align-partner-ui-${theme}-2x.png`
        writeFileSync(outFile, Buffer.from(wideB64, 'base64'))
        const stripFile = process.platform === 'win32'
          ? join(tmpdir(), `pa-align-partner-ui-${theme}-narrow-2x.png`)
          : `/tmp/pa-align-partner-ui-${theme}-narrow-2x.png`
        writeFileSync(stripFile, Buffer.from(narrowB64, 'base64'))
        screenshotPaths[theme] = { full: outFile, narrow: stripFile }
      }
    }

    // 6. Accessibility solid 100% opaque fallbacks (prefers-reduced-transparency & prefers-contrast)
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 820, deviceScaleFactor: 1, mobile: false })
    await evalJs(`window.__setState(${JSON.stringify({ dark, vw: 1280, leftOpen: true, rightWidth: 0 })})`)
    for (const feature of [
      { name: 'prefers-reduced-transparency', value: 'reduce' },
      { name: 'prefers-contrast', value: 'more' },
    ]) {
      await cdp('Emulation.setEmulatedMedia', { features: [feature] })
      await settle()
      const a11y = await evalJs('window.__measure()')
      assert.equal(a11y.leftIslandStyle.backdrop, 'none', `${theme} ${feature.name}: leftIsland backdrop-filter none`)
      assert.equal(a11y.leftIslandStyle.bgImg, 'none', `${theme} ${feature.name}: leftIsland strips poster background-image`)
      assert.equal(parseAlpha(a11y.leftIslandStyle.bg), 1, `${theme} ${feature.name}: leftIsland 100% solid opaque (${a11y.leftIslandStyle.bg})`)
      assert.equal(a11y.toolsBeforeStyle.bgImg, 'none', `${theme} ${feature.name}: tools::before strips poster background-image`)
      assert.equal(parseAlpha(a11y.toolsBeforeStyle.bg), 1, `${theme} ${feature.name}: tools::before 100% solid opaque (${a11y.toolsBeforeStyle.bg})`)
      assert.equal(parseAlpha(a11y.evoStyle.bg), 1, `${theme} ${feature.name}: evo card 100% solid opaque (${a11y.evoStyle.bg})`)
      assert.equal(parseAlpha(a11y.lockStyle.bg), 1, `${theme} ${feature.name}: governance banner 100% solid opaque (${a11y.lockStyle.bg})`)
    }
    await cdp('Emulation.setEmulatedMedia', { features: [] })
  }

  t.diagnostic(JSON.stringify(screenshotPaths))
})
