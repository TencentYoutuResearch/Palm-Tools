  const PA_STYLES = `
  :root {
    --pa-canvas: var(--dsw-alias-bg-base, #FFFFFF);
    --pa-sidebar: var(--dsw-alias-bg-base, #F9FAFB);
    --pa-surface: var(--dsw-specific-input-major, #FFFFFF);
    --pa-subtle: var(--dsw-specific-bubble, #F5F6F8);
    --pa-subtle-hover: #ECEFF4;
    --pa-user-bubble: var(--dsw-specific-bubble, #EEF3FC);
    --pa-ink: var(--dsw-alias-label-primary, #0F1115);
    --pa-ink-2: var(--dsw-alias-label-secondary, #52575E);
    --pa-muted: var(--dsw-alias-label-tertiary, #81858C);
    --pa-faint: var(--dsw-alias-label-caption, #98A2B3);
    --pa-border: var(--dsw-alias-border-l2, rgba(15, 17, 21, 0.08));
    --pa-border-strong: var(--dsw-alias-border-l3, rgba(15, 17, 21, 0.14));
    --pa-divider: var(--dsw-alias-border-l1, rgba(15, 17, 21, 0.07));
    --pa-primary: var(--dsw-alias-label-primary, #0F1115);
    --pa-on-primary: #FFFFFF;
    --pa-accent: var(--dsw-alias-state-business-primary, #3B66F5);
    --pa-accent-ink: #FFFFFF;
    --pa-accent-soft: rgba(59, 102, 245, 0.10);
    --pa-accent-border: var(--dsw-alias-border-l4, rgba(59, 102, 245, 0.22));
    --pa-nebula-glow: rgba(59, 102, 245, 0.24);
    --pa-dot-online: #3B66F5;
    --pa-dot-amber: #D97706;
    --pa-dot-neutral: #81858C;
    --pa-card-shadow: var(--dsw-elevation-soft, 0 1px 2px rgba(15, 23, 42, 0.04));
    --pa-composer-shadow: var(--dsw-elevation-soft, 0 2px 12px rgba(15, 23, 42, 0.05), 0 0 0 1px rgba(15, 17, 21, 0.10));
    --pa-composer-focus: 0 4px 18px rgba(65, 118, 230, 0.10), 0 0 0 1.5px rgba(65, 118, 230, 0.34);
    --pa-popover-shadow: var(--dsw-elevation-panel, 0 10px 28px rgba(15, 23, 42, 0.12), 0 0 0 1px rgba(15, 17, 21, 0.08));
    --pa-font: var(--dsw-font-family, -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif);
    --pa-mono: var(--ds-font-family-code, "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace);
  }

  body[data-ds-dark-theme] {
    --pa-canvas: var(--dsw-alias-bg-base, #151517);
    --pa-sidebar: var(--dsw-alias-bg-base, #1B1B1C);
    --pa-surface: var(--dsw-specific-input-major, #1D1E22);
    --pa-subtle: var(--dsw-specific-bubble, #232428);
    --pa-subtle-hover: #2B2D33;
    --pa-user-bubble: var(--dsw-specific-bubble, #2C2C2E);
    --pa-ink: var(--dsw-alias-label-primary, #F5F6F8);
    --pa-ink-2: var(--dsw-alias-label-secondary, #A3A9B5);
    --pa-muted: var(--dsw-alias-label-tertiary, #747B88);
    --pa-faint: var(--dsw-alias-label-caption, #5F687A);
    --pa-border: var(--dsw-alias-border-l2, rgba(255, 255, 255, 0.08));
    --pa-border-strong: var(--dsw-alias-border-l3, rgba(255, 255, 255, 0.14));
    --pa-divider: var(--dsw-alias-border-l1, rgba(255, 255, 255, 0.07));
    --pa-primary: var(--dsw-alias-label-primary, #F5F6F8);
    --pa-on-primary: #111214;
    --pa-accent: var(--dsw-alias-state-business-primary, #8AB4F8);
    --pa-accent-ink: #0A1633;
    --pa-accent-soft: rgba(138, 180, 248, 0.14);
    --pa-accent-border: var(--dsw-alias-border-l4, rgba(138, 180, 248, 0.28));
    --pa-nebula-glow: rgba(138, 180, 248, 0.34);
    --pa-dot-online: #8AB4F8;
    --pa-dot-amber: #F5B942;
    --pa-dot-neutral: #6E7480;
    --pa-card-shadow: var(--dsw-elevation-soft, 0 1px 2px rgba(0, 0, 0, 0.30));
    --pa-composer-shadow: var(--dsw-elevation-soft, 0 4px 18px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(255, 255, 255, 0.11));
    --pa-composer-focus: 0 6px 22px rgba(0, 0, 0, 0.40), 0 0 0 1.5px rgba(122, 170, 255, 0.38);
    --pa-popover-shadow: var(--dsw-elevation-panel, 0 12px 32px rgba(0, 0, 0, 0.50), 0 0 0 1px rgba(255, 255, 255, 0.10));
  }

  .kode-pa-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  .kode-pa-page {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    min-height: 0;
    width: 100%;
    background: var(--pa-canvas);
    color: var(--pa-ink);
    font-family: var(--pa-font);
    font-size: var(--dsh-content-font-size, 14px);
    line-height: 1.55;
    overflow: hidden;
    --kode-pg-header-height: 62px;
    --kode-pg-header-pad-top: 11px;
    --kode-pg-header-pad-inline: 16px;
    --kode-pg-header-pad-bottom: 9px;
    --kode-pg-scroll-top: 66px;
    --kode-pg-scroll-pad-top: 72px;
    --kode-pg-header-bg: linear-gradient(to bottom, color-mix(in srgb, var(--dsw-alias-bg-base, #ffffff) 48%, transparent) 0%, color-mix(in srgb, var(--dsw-alias-bg-base, #ffffff) 10%, transparent) 72%, transparent 100%);
  }
  body[data-ds-dark-theme] .kode-pa-page {
    --kode-pg-header-bg: linear-gradient(to bottom, color-mix(in srgb, var(--dsw-alias-bg-base, #111520) 52%, transparent) 0%, color-mix(in srgb, var(--dsw-alias-bg-base, #111520) 12%, transparent) 72%, transparent 100%);
  }
  .kode-pa-page:has([data-kode-scene]),
  .kode-pa-page:has([data-kode-scene-hint]),
  body[data-ds-dark-theme] .kode-pa-page:has([data-kode-scene]),
  body[data-ds-dark-theme] .kode-pa-page:has([data-kode-scene-hint]) {
    --kode-pg-header-bg: transparent;
  }
  .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="compact"]),
  .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="narrow"]),
  .kode-pa-page:has(> .kode-pg-bar[data-width-tier="compact"]),
  .kode-pa-page:has(> .kode-pg-bar[data-width-tier="narrow"]) {
    --kode-pg-header-height: 56px;
    --kode-pg-header-pad-top: 10px;
    --kode-pg-header-pad-inline: 10px;
    --kode-pg-header-pad-bottom: 8px;
    --kode-pg-scroll-top: 60px;
    --kode-pg-scroll-pad-top: 66px;
  }
  .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="ultra"]),
  .kode-pa-page:has(> .kode-pg-bar[data-width-tier="ultra"]) {
    --kode-pg-header-height: 54px;
    --kode-pg-header-pad-top: 10px;
    --kode-pg-header-pad-inline: 8px;
    --kode-pg-header-pad-bottom: 8px;
    --kode-pg-scroll-top: 58px;
    --kode-pg-scroll-pad-top: 64px;
  }
  html[data-kode-platform=macos] .kode-pa-page {
    --kode-pg-header-pad-top: 8px;
    --kode-pg-header-pad-bottom: 14px;
  }
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="compact"]),
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="narrow"]),
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pa-glass-header .kode-pg-bar[data-width-tier="ultra"]),
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pg-bar[data-width-tier="compact"]),
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pg-bar[data-width-tier="narrow"]),
  html[data-kode-platform=macos] .kode-pa-page:has(> .kode-pg-bar[data-width-tier="ultra"]) {
    --kode-pg-header-pad-top: 8px;
    --kode-pg-header-pad-bottom: 12px;
  }
  .kode-pa-page > .kode-pa-glass-header,
  .kode-pa-page > .kode-pg-bar {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    margin-inline-start: 0;
    margin-inline-end: 0;
    z-index: 25;
    flex: none;
    display: flex;
    align-items: center;
    gap: 8px;
    box-sizing: border-box;
    height: var(--kode-pg-header-height, 62px);
    min-height: var(--kode-pg-header-height, 62px);
    padding: var(--kode-pg-header-pad-top, 11px) var(--kode-pg-header-pad-inline, 16px) var(--kode-pg-header-pad-bottom, 9px);
    border-bottom: 0;
    overflow: visible;
    pointer-events: none;
    -webkit-app-region: drag;
    background: var(--kode-pg-header-bg, transparent);
  }
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] .kode-pa-page > :is(.kode-pa-glass-header, .kode-pg-bar) {
    left: var(--kode-header-drag-start, 256px);
    right: min(var(--kode-float-right-inset, 0px), max(0px, calc(100% - var(--kode-header-drag-start, 256px) - 140px)));
    margin-inline-start: 0;
    margin-inline-end: 0;
    border-top-left-radius: 0;
    padding-inline-start: 0;
  }
  /* Inside the host panel wrapper, styles-scene-sidebar.css already reserves padding-inline-end: var(--kode-float-right-inset, 0px); keep right: 0 & margin-inline-end: 0 so rightbar inset is never subtracted twice. */
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] > :not([data-phase]) .kode-pa-page > :is(.kode-pa-glass-header, .kode-pg-bar) {
    left: var(--kode-header-drag-start, 256px);
    right: 0;
    margin-inline-start: 0;
    margin-inline-end: 0;
    border-top-left-radius: 0;
    padding-inline-start: 0;
  }
  html:not([data-windows-titlebar]) [data-slot="root"] > [class$="_frame"]:not([data-sidebar-drawer]):has(> [class$="_sidebarCol"]) > [class$="_centerCol"] .kode-pa-page :is(.kode-pa-chat-scroll, .kode-pa-composer-dock, .kode-pa-tab-scroll, .kode-pa-body > .kode-settings-page, .kode-pa-incognito-banner) {
    padding-inline-start: calc(var(--kode-float-content-inset, 252px) + 24px);
  }
  html[data-kode-platform=macos] [data-slot="root"] > [class$="_frame"][data-sidebar-drawer] > [class$="_centerCol"] .kode-pa-page > :is(.kode-pa-glass-header, .kode-pg-bar) {
    left: 0;
    right: 0;
    margin-inline-start: 0;
    margin-inline-end: 0;
    padding-inline-start: max(var(--kode-pg-header-pad-inline, 16px), var(--dsh-frame-leading-clearance, 0px));
  }
  /* PA topbar avatar & action parity with PartnerLiquidGlassHeader (PR #495 Option B + PR #498):
     lock 24x24 circular avatar, uniform borderless glass buttons, Option B poster-slice glass, and @container progressive collapse. */
  .kode-pg-avatar > .kode-pa-avatar-orb,
  .kode-pg-avatar > .kode-pa-avatar-frame {
    width: 24px !important;
    height: 24px !important;
    border-radius: 50% !important;
    border: 0;
    box-shadow: none;
  }
  .kode-pg-slot .kode-pa-privacy-pill,
  .kode-pg-glass-btn.kode-pa-incognito-action {
    border: 0;
    border-radius: var(--kode-float-radius-btn, 999px);
    corner-shape: round;
    padding: 0 7px;
  }
  .kode-pg-slot .kode-pa-privacy-pill.is-active,
  .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
  .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
  .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
    background: rgba(124, 58, 237, 0.16);
    color: #5b21b6;
  }
  body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill.is-active,
  body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
  body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
  body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
    background: rgba(167, 139, 250, 0.22);
    color: #e9d5ff;
  }
  html body[data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-island:not(.kode-pg-tools),
  html body[data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-tools::before,
  html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-island:not(.kode-pg-tools),
  html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-tools::before {
    background-color: transparent;
    background-image: linear-gradient(var(--kode-float-island-bg, rgba(255, 255, 255, .56)), var(--kode-float-island-bg, rgba(255, 255, 255, .56))), var(--kode-glass-blurred-poster, linear-gradient(var(--kode-float-island-fallback-bg, rgba(250, 252, 255, .92)), var(--kode-float-island-fallback-bg, rgba(250, 252, 255, .92))));
    background-position: 0 0, var(--kode-gp-x, 0px) var(--kode-gp-y, 0px);
    background-size: 100% 100%, var(--kode-gp-vw, 100vw) var(--kode-gp-vh, 100vh);
    background-repeat: no-repeat, no-repeat;
    background-origin: border-box;
    background-blend-mode: normal, normal;
    border-color: var(--kode-float-border, rgba(15, 23, 42, .11));
    box-shadow: 0 8px 22px rgba(15, 23, 42, .09), var(--kode-float-highlight);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-island:not(.kode-pg-tools),
  html body[data-ds-dark-theme][data-kode-scene-glass="snapshot"] .kode-pa-page .kode-pg-tools::before {
    box-shadow: 0 8px 24px rgba(0, 0, 0, .32), var(--kode-float-highlight);
  }
  html body[data-kode-scene-glass="fallback"] .kode-pa-page .kode-pg-island:not(.kode-pg-tools),
  html body[data-kode-scene-glass="fallback"] .kode-pa-page .kode-pg-tools::before,
  html body[data-ds-dark-theme][data-kode-scene-glass="fallback"] .kode-pa-page .kode-pg-island:not(.kode-pg-tools),
  html body[data-ds-dark-theme][data-kode-scene-glass="fallback"] .kode-pa-page .kode-pg-tools::before {
    background: var(--kode-float-island-fallback-bg, rgba(250, 252, 255, .92));
    background-image: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  @container kode-pg-bar (max-width: 168px) {
    .kode-pa-page .kode-pg-bar .kode-pg-seg-btn.kode-pg-seg-btn[data-view-id="trajectory"] {
      --kode-pg-seg-icon: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='black' stroke-width='1.55' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='8' cy='8' r='5.8'/%3E%3Cpath d='M8 4.8v3.4l2.2 1.4'/%3E%3C/svg%3E");
    }
  }
  /* Plan B Partner Settings Workbench harmony for PA Settings Pane & Governance (PR 6b) */
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-tab-scroll {
    padding: 0;
    overflow: visible;
  }
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-alter.kode-pa-tab-inner {
    max-width: none;
    gap: 16px;
  }
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-section {
    padding: 14px 16px;
    border-radius: 13px;
    border: 1px solid var(--kode-bot-well-border, var(--pa-border));
    background: var(--kode-bot-well-plain-bg, var(--pa-surface));
    box-shadow: none;
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  [data-kode-scene] .kode-bot-settings[data-partner-workbench="b"] .kode-pa-section {
    background: var(--kode-bot-well-bg, var(--kode-l2-card-bg));
    border-color: var(--kode-bot-well-border, var(--kode-float-border));
  }
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-health-kpi,
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-partner-card,
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-habit-list,
  .kode-bot-settings[data-partner-workbench="b"] .kode-pa-ledger-card {
    border-radius: 13px;
    border: 1px solid var(--kode-bot-well-border, var(--kode-pa-glass-border));
    background: var(--kode-bot-well-plain-bg, var(--kode-pa-glass-card));
    box-shadow: none;
  }
  [data-kode-scene] .kode-bot-settings[data-partner-workbench="b"] .kode-pa-health-kpi,
  [data-kode-scene] .kode-bot-settings[data-partner-workbench="b"] .kode-pa-partner-card,
  [data-kode-scene] .kode-bot-settings[data-partner-workbench="b"] .kode-pa-habit-list,
  [data-kode-scene] .kode-bot-settings[data-partner-workbench="b"] .kode-pa-ledger-card {
    background: var(--kode-bot-well-bg, var(--kode-pa-glass-card));
  }
  .kode-pa-page :is(.kode-ui-banner, .kode-ui-alert, .kode-ui-confirm, .kode-ui-empty) {
    box-sizing: border-box;
  }
  /* Preserve upstream SegmentedControl 4px track padding even under --sm so .indicator aligns 1:1 with [role="tab"]. */
  .kode-pa-page .kode-ui-segmented.kode-ui-segmented--sm[role="tablist"] {
    padding: 4px;
  }
  .kode-pa-page .kode-pa-notice.kode-ui-alert {
    padding: 8px 13px;
    border-radius: 10px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
  }
  .kode-pa-page .kode-pa-notice.kode-ui-alert[data-tone="warning"] {
    border-color: var(--pa-accent-border);
    background: var(--pa-accent-soft);
  }
  .kode-pa-runtime-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 10px;
    padding: 12px 0;
  }
  .kode-pa-page:has(> :is(.kode-pa-glass-header, .kode-pg-bar)) > .kode-pa-incognito-banner {
    margin-top: var(--kode-pg-header-height, 62px);
  }
  .kode-pa-page:has(> :is(.kode-pa-glass-header, .kode-pg-bar)) > .kode-pa-notice {
    margin-top: calc(var(--kode-pg-header-height, 62px) + 6px);
  }
  .kode-pa-page:has(> .kode-pa-incognito-banner) > .kode-pa-notice {
    margin-top: 8px;
  }
  .kode-pa-page:has(> .kode-pa-incognito-banner, > .kode-pa-notice) .kode-pa-chat-scroll {
    padding-top: 16px;
  }
  .kode-pa-body > .kode-settings-page {
    padding-top: calc(var(--kode-pg-scroll-top, 66px) + 8px);
  }
  .kode-pa-body > aside[data-session-panel] {
    margin-top: var(--kode-pg-scroll-top, 66px);
  }
  .kode-pa-page * { box-sizing: border-box; }
  .kode-pa-page button, .kode-pa-page input, .kode-pa-page textarea, .kode-pa-page select {
    font-family: inherit;
  }

  /* Plan A: Native Isomorphic Top Header Bar (PA | 对话 | 收件箱 (N) | 伙伴 | 记忆 ... 已连 N 台设备) */
  .kode-pa-topbar {
    flex: none;
    height: 48px;
    padding: 0 20px;
    border-bottom: .5px solid var(--pa-divider);
    background: var(--pa-canvas);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 16px;
    min-width: 0;
  }
  .kode-pa-topbar-left {
    display: flex;
    align-items: center;
    gap: 14px;
    min-width: 0;
    flex: 1 1 auto;
    height: 100%;
  }
  .kode-pa-brand {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 13.5px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--pa-ink);
    white-space: nowrap;
    flex: none;
  }
  .kode-pa-brand svg {
    width: 16px;
    height: 16px;
    color: var(--pa-accent);
    flex: none;
  }
  .kode-pa-tabs {
    display: inline-flex;
    align-items: stretch;
    height: 100%;
    gap: 6px;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .kode-pa-tabs::-webkit-scrollbar { display: none; }
  .kode-pa-tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 0 10px;
    border: 0;
    background: transparent;
    color: var(--pa-muted);
    font-size: 13px;
    font-weight: 450;
    cursor: pointer;
    white-space: nowrap;
    transition: color 120ms ease;
  }
  .kode-pa-tab:hover { color: var(--pa-ink); }
  .kode-pa-tab[aria-selected="true"] {
    color: var(--pa-ink);
    font-weight: 600;
  }
  .kode-pa-tab[aria-selected="true"]::after {
    content: "";
    position: absolute;
    left: 8px;
    right: 8px;
    bottom: 0;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--pa-accent);
  }
  .kode-pa-tab-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 17px;
    height: 17px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }
  .kode-pa-topbar-right {
    display: flex;
    align-items: center;
    gap: 10px;
    flex: none;
    min-width: 0;
  }
  .kode-pa-device-summary {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--pa-muted);
    white-space: nowrap;
  }
  .kode-pa-incognito-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 28px;
    padding: 0 10px;
    border-radius: 8px;
    border: .5px solid var(--pa-border);
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }
  .kode-pa-incognito-btn > svg {
    display: block;
    flex: none;
    width: 14px;
    height: 14px;
  }
  .kode-pa-incognito-btn > span {
    display: inline-flex;
    align-items: center;
    line-height: 1;
  }
  .kode-pa-incognito-btn:hover:not(:disabled) {
    background: var(--pa-subtle);
    border-color: var(--pa-border-strong);
    color: var(--pa-ink);
    box-shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
  }
  .kode-pa-incognito-btn:disabled {
    opacity: 0.48;
    cursor: default;
  }

  .kode-pa-notice {
    flex: none;
    max-width: 760px;
    width: calc(100% - 36px);
    margin: 10px auto 0;
    padding: 8px 13px;
    border-radius: 10px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    color: var(--pa-ink-2);
    font-size: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .kode-pa-notice[data-tone="warn"] {
    border-color: var(--pa-accent-border);
    background: var(--pa-accent-soft);
    color: var(--pa-ink);
  }

  /* Main Tab Panel Container */
  .kode-pa-body {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--pa-canvas);
  }

  /* Tab 1: Native-Style PA Chat View */
  .kode-pa-chat-panel {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--pa-canvas);
  }



  /* 24h PA collaboration timeline: chat-only, zero-occupancy when empty. */
  .kode-pa-collab-strip {
    flex: none;
    height: 34px;
    padding: 0 20px;
    border-bottom: .5px solid var(--pa-divider);
    background: var(--pa-canvas);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
  }
  .kode-pa-collab-pill {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    height: 24px;
    padding: 0 10px;
    border: 1px solid var(--pa-border);
    border-radius: 999px;
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    line-height: 1;
    cursor: pointer;
    min-width: 0;
  }
  .kode-pa-collab-pill:hover { background: var(--pa-subtle-hover); }
  .kode-pa-collab-tone {
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--pa-dot-neutral);
  }
  .kode-pa-collab-tone[data-tone=active] {
    background: var(--pa-dot-online);
    animation: kode-pa-collab-pulse 1.8s ease-in-out infinite;
  }
  .kode-pa-collab-tone[data-tone=returned] { background: var(--pa-dot-amber); }
  @keyframes kode-pa-collab-pulse { 50% { opacity: .35; transform: scale(.78); } }
  .kode-pa-collab-chevron { flex: none; font-size: 12px; color: var(--pa-muted); }
  .kode-pa-collab-latest {
    flex: 1 1 auto;
    min-width: 0;
    text-align: right;
    font-size: 11.5px;
    color: var(--pa-faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-collab-panel {
    flex: none;
    max-height: 256px;
    overflow-y: auto;
    background: var(--pa-surface);
    border-bottom: .5px solid var(--pa-divider);
    padding: 6px 20px 8px;
  }
  .kode-pa-collab-row {
    display: flex;
    align-items: center;
    gap: 8px;
    min-height: 34px;
    padding: 5px 8px;
    border-radius: 8px;
    font-size: 12px;
    color: var(--pa-ink);
    cursor: pointer;
    min-width: 0;
  }
  .kode-pa-collab-row:hover { background: var(--pa-subtle); }
  .kode-pa-collab-badge {
    flex: none;
    height: 18px;
    display: inline-flex;
    align-items: center;
    padding: 0 6px;
    border-radius: 6px;
    font-size: 10.5px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
  }
  .kode-pa-collab-badge[data-kind=return_to_partner],
  .kode-pa-collab-badge[data-kind=delivery_review][data-state=returned] {
    background: rgba(217, 119, 6, .12);
    color: var(--pa-dot-amber);
  }
  .kode-pa-collab-badge[data-kind=orchestration_nudge] {
    background: rgba(139, 92, 246, .14);
    color: #8B5CF6;
  }
  .kode-pa-collab-name { flex: none; font-size: 12px; font-weight: 600; }
  .kode-pa-collab-summary {
    flex: 1 1 auto;
    min-width: 0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    color: var(--pa-ink-2);
  }
  .kode-pa-collab-time { flex: none; font-size: 11px; color: var(--pa-faint); font-variant-numeric: tabular-nums; }
  .kode-pa-collab-arrow { flex: none; font-size: 12px; color: var(--pa-faint); visibility: hidden; }
  .kode-pa-collab-row:hover .kode-pa-collab-arrow { visibility: visible; }
  .kode-pa-collab-foot {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 6px 8px 0;
    font-size: 10.5px;
    color: var(--pa-faint);
  }
  .kode-pa-partner-collab {
    margin-top: 4px;
    font-size: 11px;
    color: var(--pa-muted);
    font-variant-numeric: tabular-nums;
  }
  @media (max-width: 819px) { .kode-pa-collab-latest { display: none; } }
  @media (prefers-reduced-motion: reduce) { .kode-pa-collab-tone[data-tone=active] { animation: none; } }
  body[data-ds-high-contrast] .kode-pa-collab-pill,
  body[data-ds-high-contrast] .kode-pa-collab-row { border: 1px solid var(--kode-a11y-border, var(--pa-border)); }
  body[data-ds-high-contrast] .kode-pa-collab-tone { width: 8px; height: 8px; }

  .kode-pa-chat-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: calc(var(--kode-pg-scroll-top, 66px) + 8px) 24px 16px;
    scroll-padding-top: var(--kode-pg-scroll-pad-top, 72px);
    display: flex;
    flex-direction: column;
  }
  .kode-pa-turn-rail {
    position: sticky;
    top: 0;
    flex: none;
    height: 0;
    margin-inline: -24px;
    z-index: 7;
    --dsh-composer-height: 0px;
  }
  .kode-pa-chat-column {
    max-width: 760px;
    width: 100%;
    margin: 0 auto;
    flex: 1 0 auto;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }

  /* Empty State Welcome Hero (Centered, Native DSH Feel) */
  .kode-pa-welcome-hero {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 28px 12px 16px;
    gap: 12px;
  }
  .kode-pa-welcome-mark {
    width: 48px;
    height: 48px;
    border-radius: 14px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    display: inline-grid;
    place-items: center;
    margin-bottom: 2px;
  }
  .kode-pa-welcome-title {
    margin: 0;
    display: flex;
    align-items: center;
    gap: 10px;
    font: 500 26px/32px var(--pa-font);
    letter-spacing: -0.02em;
    color: var(--pa-ink);
  }
  .kode-pa-welcome-sub {
    margin: 0;
    max-width: 460px;
    font-size: 13px;
    color: var(--pa-ink-2);
    line-height: 1.6;
  }
  .kode-pa-suggestions {
    margin-top: 14px;
    width: 100%;
    max-width: 680px;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .kode-pa-suggestion-card {
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    text-align: left;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 4px;
    transition: background 120ms ease, border-color 120ms ease, transform 120ms ease;
  }
  .kode-pa-suggestion-card:hover {
    background: var(--pa-subtle);
    border-color: var(--pa-border-strong);
  }
  .kode-pa-suggestion-card:disabled {
    opacity: 0.5;
    cursor: default;
  }
  .kode-pa-suggestion-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--pa-ink);
    line-height: 1.4;
  }
  .kode-pa-suggestion-sub {
    font-size: 11.5px;
    color: var(--pa-muted);
    line-height: 1.45;
  }

  /* Message Stream Rows */
  .kode-pa-turn-user {
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    gap: 5px;
  }
  .kode-pa-turn-user .kode-pa-user-bubble {
    box-sizing: border-box;
    max-width: min(525px, 70.2%);
    background: var(--pa-user-bubble);
    border-radius: var(--dsw-radius-xl, 20px);
    border: 0;
  }
  .kode-pa-turn-user .kode-attachment-previews { max-width: 100%; justify-content: flex-end; }
  .kode-pa-turn-user .kode-attachment-chip {
    box-sizing: border-box;
    width: 240px;
    max-width: 100%;
    height: 64px;
    padding: 12px;
    border-radius: var(--dsw-radius-lg, 16px);
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
  }
  .kode-pa-turn-user .kode-attachment-chip span:last-child { overflow: hidden; text-overflow: ellipsis; }
  .kode-pa-user-prop-tag {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 11px;
    font-weight: 500;
  }

  .kode-pa-turn-assistant {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    width: 100%;
    min-width: 0;
  }

  .kode-pa-process { width: 100%; color: var(--pa-muted); margin-bottom: 10px; }
  .kode-pa-process-head { padding-bottom: 6px; border-bottom: .5px solid var(--pa-divider); }
  .kode-pa-thinking { white-space: pre-wrap; overflow-wrap: anywhere; }
  .kode-pa-io {
    margin: 6px 0;
    padding: 12px 16px;
    border-radius: var(--dsw-radius-lg, 16px);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font: 12px/1.5 var(--pa-mono);
    overflow: auto;
    max-height: 320px;
  }

  /* Pure Whitespace Assistant Markdown Body */
  .kode-pa-assistant-body {
    width: 100%;
    min-width: 0;
    color: var(--pa-ink);
    font-size: var(--dsh-content-font-size, 14px);
    line-height: 1.7;
    overflow-wrap: anywhere;
  }
  /* Assistant Footer Metadata & Hover Actions */
  .kode-pa-assistant-meta {
    margin: 16px 0 0 -6px;
    margin: 16px 0 0 -6px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 11.5px;
    color: var(--pa-muted);
    min-height: 22px;
  }
  .kode-pa-msg-actions {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    opacity: 0.72;
    transition: opacity 120ms ease;
  }
  .kode-pa-turn-assistant:hover .kode-pa-msg-actions,
  .kode-pa-turn-assistant:focus-within .kode-pa-msg-actions {
    opacity: 1;
  }
  .kode-pa-icon-act {
    width: 28px;
    height: 28px;
    border: 0;
    border-radius: 6px;
    background: transparent;
    color: var(--pa-muted);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
    transition: background 120ms ease, color 120ms ease;
  }
  .kode-pa-icon-act:hover {
    background: var(--pa-subtle);
    color: var(--pa-ink);
  }
  .kode-pa-icon-act:disabled {
    opacity: 0.4;
    cursor: default;
  }

  .kode-pa-inline-notice {
    align-self: flex-start;
    padding: 7px 12px;
    border-radius: 9px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    color: var(--pa-ink-2);
    font-size: 12px;
  }

  /* Native DSH Composer Dock */
  .kode-pa-chat-panel[data-empty=true] { justify-content: safe center; overflow-y: auto; }
  .kode-pa-chat-panel[data-empty=true] .kode-pa-chat-scroll { flex: none; overflow: visible; }
  .kode-pa-chat-panel[data-empty=true] .kode-pa-textarea { min-height: 52px; }
  .kode-pa-composer-dock {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
    position: relative;
    flex: none;
    padding: 8px 8px 18px;
    background: var(--pa-canvas);
  }
  .kode-pa-chat-panel[data-empty=false] .kode-pa-composer-dock::before {
    content: "";
    position: absolute;
    inset: -36px 0 auto;
    height: 36px;
    pointer-events: none;
    background: linear-gradient(transparent, var(--pa-canvas));
  }
  .kode-pa-dot.pulse {
    animation: kode-pa-pulse 1.8s ease-in-out infinite;
  }
  @keyframes kode-pa-pulse {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  .kode-pa-composer-shell {
    position: relative;
    box-sizing: border-box;
    max-width: 792px;
    width: 100%;
    margin: 0 auto;
    border-radius: 28px;
    background: var(--pa-surface);
    box-shadow: var(--pa-composer-shadow);
    padding: 13px 14px 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
    transition: box-shadow 140ms ease;
  }
  .kode-pa-composer-shell:focus-within {
    box-shadow: var(--pa-composer-focus);
  }
  .kode-pa-textarea {
    width: 100%;
    min-height: 44px;
    max-height: 180px;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--pa-ink);
    font-size: var(--dsh-content-font-size, 14px);
    line-height: 1.55;
    padding: 0 2px;
  }
  .kode-pa-textarea::placeholder { color: var(--pa-muted); }

  .kode-pa-comp-bar {
    flex-wrap: wrap;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 30px;
  }
  .kode-pa-comp-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .kode-pa-comp-right {
    margin-left: auto;
    max-width: 100%;
    flex-wrap: wrap;
    justify-content: flex-end;
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .kode-pa-comp-icon-btn {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-ink-2);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .kode-pa-comp-icon-btn:hover {
    background: var(--pa-subtle);
    border-color: var(--pa-border-strong);
    color: var(--pa-ink);
  }
  .kode-pa-comp-icon-btn[aria-pressed="true"] {
    background: var(--pa-accent-soft);
    border-color: var(--pa-accent-border);
    color: var(--pa-accent);
  }
  .kode-pa-comp-icon-btn.borderless {
    border-color: transparent;
  }
  .kode-pa-comp-icon-btn.borderless:hover {
    border-color: transparent;
    background: var(--pa-subtle);
  }

  .kode-pa-add {
    display: grid;
    place-items: center;
    flex: none;
    width: 32px;
    height: 32px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--dsw-specific-selector, var(--pa-subtle));
    color: var(--dsw-alias-label-primary, var(--pa-ink));
    cursor: pointer;
    transition: background-color 120ms ease;
  }
  .kode-pa-add:hover { background: var(--dsw-alias-interactive-bg-hover-solid, var(--pa-border)); }
  .kode-pa-add[aria-expanded="true"] { background: var(--dsw-alias-interactive-bg-active, var(--pa-border)); }
  .kode-pa-add svg { transition: transform 160ms ease; }
  .kode-pa-add[aria-expanded="true"] svg { transform: rotate(45deg); }
  .kode-pa-cli-badge, .kode-pa-cli-pill {
    max-width: 12ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 12px;
    color: var(--dsw-alias-label-tertiary, var(--pa-muted));
  }
  .kode-pa-cli-badge {
    background: transparent;
    border: none;
    padding: 2px;
    cursor: pointer;
  }
  .kode-pa-cli-pill {
    background: var(--dsw-specific-selector);
    border-radius: 999px;
    padding: 1px 7px;
    color: var(--dsw-alias-label-secondary);
  }
  .kode-pa-menu-choice {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  /* Native DSH @Partner & Workspace Mention Popover */
  .kode-pa-mention-popover {
    position: absolute;
    left: 0;
    right: 0;
    bottom: calc(100% + 8px);
    max-height: 272px;
    overflow-y: auto;
    padding: 6px;
    border-radius: 13px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-popover-shadow);
    z-index: 30;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .kode-pa-mention-section {
    padding: 5px 10px 3px;
    font-size: 11px;
    font-weight: 600;
    color: var(--pa-muted);
    letter-spacing: 0.01em;
  }
  .kode-pa-mention-item {
    width: 100%;
    padding: 8px 10px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--pa-ink);
    text-align: left;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    transition: background 110ms ease;
  }
  .kode-pa-mention-item:hover,
  .kode-pa-mention-item[aria-selected="true"] {
    background: var(--pa-subtle);
  }
  .kode-pa-mention-main {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .kode-pa-mention-head {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .kode-pa-mention-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-mention-device {
    font-size: 11.5px;
    font-weight: 450;
    color: var(--pa-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-mention-tagline {
    font-size: 11.5px;
    color: var(--pa-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    padding-left: 13px;
  }
  .kode-pa-mention-meta {
    flex: none;
    font-size: 11px;
    color: var(--pa-muted);
    white-space: nowrap;
  }
  .kode-pa-mention-empty {
    padding: 12px 10px;
    font-size: 12px;
    color: var(--pa-muted);
    text-align: center;
  }

  /* Native DSH Composer Runtime & Model Chip Selectors */
  .kode-pa-chip-picker {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    max-width: 184px;
    min-width: 0;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .kode-pa-chip-picker:hover {
    background: var(--pa-subtle-hover);
    border-color: var(--pa-border-strong);
    color: var(--pa-ink);
  }
  .kode-pa-chip-picker.ghost {
    border-color: transparent;
    background: transparent;
    border-radius: 8px;
    padding: 0 8px;
    max-width: 210px;
  }
  .kode-pa-chip-picker.ghost:hover {
    background: var(--pa-subtle);
    border-color: transparent;
  }
  .kode-pa-chip-picker:focus-within {
    border-color: var(--pa-accent-border);
    box-shadow: 0 0 0 2px var(--pa-accent-soft);
  }
  .kode-pa-chip-picker span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .kode-pa-chip-picker:disabled { opacity: .55; }
  .kode-pa-chip-picker svg { flex: none; }

  .kode-pa-voice-hint {
    font-size: 11px;
    color: var(--pa-accent);
    white-space: nowrap;
    padding: 0 4px;
  }

  .kode-pa-select {
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink);
    border-radius: 7px;
    padding: 4px 8px;
    font-size: 12px;
    outline: none;
  }

  .kode-pa-send-btn {
    width: 32px;
    height: 32px;
    border-radius: 50%;
    border: 0;
    background: var(--pa-accent);
    color: var(--pa-accent-ink);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
    transition: opacity 120ms ease, transform 120ms ease, background 120ms ease;
  }
  .kode-pa-send-btn:hover:not(:disabled) {
    opacity: 0.88;
  }
  .kode-pa-send-btn:disabled {
    opacity: 0.24;
    cursor: default;
  }
  .kode-pa-send-btn.stop {
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    opacity: 1;
  }

  /* Tabs 2, 3, 4: Centered Readable Scroll Container */
  .kode-pa-tab-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: calc(var(--kode-pg-scroll-top, 66px) + 12px) 28px 32px;
    scroll-padding-top: var(--kode-pg-scroll-pad-top, 72px);
  }
  .kode-pa-tab-inner {
    max-width: 760px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }

  .kode-pa-pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-pane-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--pa-ink);
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .kode-pa-pane-sub {
    font-size: 12px;
    color: var(--pa-muted);
  }
  .kode-pa-seg {
    display: inline-flex;
    align-items: center;
    padding: 2px;
    border-radius: 8px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    gap: 2px;
  }
  .kode-pa-seg-btn {
    border: 0;
    background: transparent;
    color: var(--pa-ink-2);
    padding: 4px 11px;
    border-radius: 6px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }
  .kode-pa-seg-btn[aria-pressed="true"] {
    background: var(--pa-surface);
    color: var(--pa-ink);
    font-weight: 600;
    box-shadow: var(--pa-card-shadow);
  }

  /* Proposal Cards (Plan A Inbox) */
  .kode-pa-list {
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .kode-pa-prop-card {
    padding: 15px 17px;
    border-radius: 13px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kode-pa-prop-card.highlighted {
    border-color: var(--pa-accent-border);
  }
  .kode-pa-prop-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    color: var(--pa-muted);
  }
  .kode-pa-prop-src {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .kode-pa-hairline-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 6px;
    border: 1px solid var(--pa-border-strong);
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.45;
    white-space: nowrap;
  }
  .kode-pa-hairline-tag.is-nebula {
    border-color: var(--pa-accent-border);
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
  }
  .kode-pa-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--pa-dot-online);
    flex: none;
  }
  .kode-pa-dot.amber { background: var(--pa-dot-amber); }
  .kode-pa-dot.offline { background: var(--pa-dot-neutral); opacity: 0.5; }
  .kode-pa-dot.accent { background: var(--pa-accent); }
  .kode-pa-prop-title {
    font-size: 14px;
    font-weight: 600;
    color: var(--pa-ink);
    line-height: 1.45;
    overflow-wrap: anywhere;
  }
  .kode-pa-prop-desc {
    font-size: 12.5px;
    color: var(--pa-ink-2);
    line-height: 1.55;
    overflow-wrap: anywhere;
  }
  .kode-pa-patch-box {
    margin-top: 2px;
    padding: 9px 11px;
    border-radius: 9px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kode-pa-patch-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--pa-ink-2);
  }
  .kode-pa-patch-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .kode-pa-patch-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
    line-height: 1.45;
    color: var(--pa-ink);
  }
  .kode-pa-patch-key {
    flex: none;
    font-family: var(--pa-mono);
    font-size: 11px;
    color: var(--pa-ink-2);
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--pa-canvas);
    border: 1px solid var(--pa-border);
    max-width: 180px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-patch-val {
    min-width: 0;
    flex: 1;
    color: var(--pa-ink-2);
    overflow-wrap: anywhere;
  }
  .kode-pa-conflict-bar {
    width: 100%;
    padding: 9px 12px;
    border-radius: 10px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border-strong);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 12px;
    color: var(--pa-ink);
  }
  .kode-pa-conflict-main {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1;
  }
  .kode-pa-conflict-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .kode-pa-version-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 6px;
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-family: var(--pa-mono);
    font-size: 11px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
  }
  .kode-pa-rev-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-rev-card {
    padding: 13px 15px;
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-rev-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-rev-title-wrap {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .kode-pa-rev-title {
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-rev-lifecycle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 1px 7px;
    border-radius: 6px;
    border: 1px solid var(--pa-border-strong);
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 11px;
    font-weight: 500;
    line-height: 1.45;
  }
  .kode-pa-rev-lifecycle[data-state="validated"] {
    border-color: var(--pa-accent-border);
    color: var(--pa-accent);
  }
  .kode-pa-rev-lifecycle[data-state="reverted"] {
    border-color: var(--pa-border);
    color: var(--pa-muted);
  }
  .kode-pa-rev-head-right {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }
  .kode-pa-rev-time {
    font-size: 11.5px;
    color: var(--pa-muted);
    font-variant-numeric: tabular-nums;
  }
  .kode-pa-rev-metrics {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 8px;
  }
  .kode-pa-rev-metric {
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kode-pa-rev-metric-label {
    font-size: 11px;
    color: var(--pa-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-rev-metric-val {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--pa-ink);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-rev-metric-delta {
    font-size: 11px;
    color: var(--pa-muted);
    font-variant-numeric: tabular-nums;
  }
  .kode-pa-rev-metric-delta[data-trend="improved"] {
    color: var(--pa-accent);
  }
  .kode-pa-rev-metric-delta[data-trend="regressed"] {
    color: var(--pa-dot-amber);
  }
  .kode-pa-rev-foot {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--pa-muted);
    flex-wrap: wrap;
  }
  .kode-pa-rev-audit {
    padding: 9px 11px;
    border-radius: 9px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kode-pa-rev-audit-reason {
    font-size: 12px;
    line-height: 1.45;
    color: var(--pa-ink-2);
  }
  .kode-pa-rev-audit-diffs {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .kode-pa-rev-audit-row {
    display: flex;
    align-items: baseline;
    gap: 8px;
    font-size: 12px;
    line-height: 1.45;
    flex-wrap: wrap;
  }
  .kode-pa-rev-audit-key {
    flex: none;
    min-width: 64px;
    font-size: 11px;
    font-weight: 550;
    color: var(--pa-muted);
  }
  .kode-pa-rev-audit-val {
    color: var(--pa-ink);
    font-variant-numeric: tabular-nums;
    overflow-wrap: anywhere;
  }
  .kode-pa-rev-audit-before {
    color: var(--pa-muted);
  }
  .kode-pa-rev-audit-arrow {
    color: var(--pa-accent);
    margin: 0 4px;
  }
  .kode-pa-rev-audit-after {
    color: var(--pa-ink);
    font-weight: 550;
  }
  .kode-pa-prop-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding-top: 10px;
    margin-top: 2px;
    border-top: 1px solid var(--pa-divider);
    flex-wrap: wrap;
  }
  .kode-pa-act-group { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .kode-pa-btn-pri {
    padding: 5px 12px;
    border-radius: 7px;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    font-size: 12px;
    font-weight: 600;
    border: 0;
    cursor: pointer;
    transition: opacity 120ms ease;
  }
  .kode-pa-btn-pri:hover:not(:disabled) { opacity: 0.86; }
  .kode-pa-btn-sec {
    padding: 5px 11px;
    border-radius: 7px;
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-size: 12px;
    font-weight: 500;
    border: 1px solid var(--pa-border);
    cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .kode-pa-btn-sec:hover:not(:disabled) {
    background: var(--pa-subtle-hover);
    color: var(--pa-ink);
  }
  .kode-pa-btn-accent {
    padding: 5px 11px;
    border-radius: 7px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 12px;
    font-weight: 600;
    border: 1px solid var(--pa-accent-border);
    cursor: pointer;
  }
  .kode-pa-btn-txt {
    padding: 4px 7px;
    font-size: 12px;
    color: var(--pa-muted);
    background: transparent;
    border: 0;
    cursor: pointer;
  }
  .kode-pa-btn-txt:hover { color: var(--pa-ink); }
  .kode-pa-prop-actions button:disabled { opacity: 0.45; cursor: default; }

  /* Partner Board (Plan A Partners) */
  .kode-pa-board-card {
    padding: 15px 17px;
    border-radius: 13px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 11px;
  }
  .kode-pa-board-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .kode-pa-dev-node {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    font-size: 13.5px;
    color: var(--pa-ink);
  }
  .kode-pa-board-count {
    font-size: 11.5px;
    font-weight: 450;
    color: var(--pa-muted);
  }
  .kode-pa-dev-status {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 12px;
    font-weight: 500;
    color: var(--pa-muted);
  }
  .kode-pa-dev-status.online { color: var(--pa-green); }
  .kode-pa-board-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px;
  }
  .kode-pa-partner-tile {
    padding: 12px 14px;
    border-radius: 11px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    text-align: left;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease, box-shadow 120ms ease;
  }
  .kode-pa-partner-tile:hover {
    background: var(--pa-subtle-hover);
    border-color: var(--pa-border-strong);
    box-shadow: var(--pa-card-shadow);
  }
  .kode-pa-partner-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-width: 0;
  }
  .kode-pa-partner-identity {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
  }
  .kode-pa-partner-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-partner-right {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }
  .kode-pa-partner-status {
    font-size: 11px;
    font-weight: 500;
    color: var(--pa-muted);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .kode-pa-partner-cmd {
    font-size: 11.5px;
    font-weight: 550;
    color: var(--pa-accent);
    white-space: nowrap;
    opacity: 0;
    transform: translateX(-3px);
    transition: opacity 130ms ease, transform 130ms ease;
  }
  .kode-pa-partner-tile:hover .kode-pa-partner-cmd,
  .kode-pa-partner-tile:focus-visible .kode-pa-partner-cmd {
    opacity: 1;
    transform: translateX(0);
  }
  .kode-pa-partner-tagline {
    font-size: 12px;
    color: var(--pa-ink-2);
    line-height: 1.45;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .kode-pa-partner-meta {
    font-size: 11px;
    font-family: var(--pa-mono);
    color: var(--pa-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-board-tasks-wrap {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--pa-divider);
  }
  .kode-pa-board-tasks-head {
    font-size: 11px;
    font-weight: 600;
    color: var(--pa-muted);
  }
  .kode-pa-board-tasks-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .kode-pa-board-task-row {
    width: 100%;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    text-align: left;
    cursor: pointer;
    transition: background 110ms ease, border-color 110ms ease, color 110ms ease;
  }
  .kode-pa-board-task-row:hover {
    background: var(--pa-subtle);
    border-color: var(--pa-divider);
    color: var(--pa-ink);
  }
  .kode-pa-board-task-label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-board-task-state {
    flex: none;
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-task-tile {
    padding: 11px 13px;
    border-radius: 10px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
    text-align: left;
    cursor: pointer;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .kode-pa-task-tile:hover {
    background: var(--pa-subtle-hover);
    border-color: var(--pa-border-strong);
  }
  .kode-pa-task-name {
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-task-sub {
    font-size: 11.5px;
    color: var(--pa-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Inline Memory Tab (Plan A Memory) */
  .kode-pa-sec { display: flex; flex-direction: column; gap: 10px; }
  .kode-pa-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-sec-act {
    border: 0;
    background: transparent;
    color: var(--pa-accent);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    padding: 0;
  }
  .kode-pa-taste-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 9px;
  }
  .kode-pa-taste-slot {
    padding: 11px 13px;
    border-radius: 11px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
    cursor: pointer;
    transition: border-color 120ms ease, background 120ms ease;
  }
  .kode-pa-taste-slot:hover {
    border-color: var(--pa-border-strong);
    background: var(--pa-subtle);
  }
  .kode-pa-taste-slot.editing {
    cursor: default;
    border-color: var(--pa-accent-border);
    background: var(--pa-surface);
  }
  .kode-pa-taste-slot .kode-pa-sec-act {
    opacity: 0;
    transition: opacity 120ms ease;
  }
  .kode-pa-taste-slot:hover .kode-pa-sec-act,
  .kode-pa-taste-slot:focus-within .kode-pa-sec-act {
    opacity: 1;
  }
  .kode-pa-ts-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .kode-pa-ts-label { font-size: 11.5px; font-weight: 600; color: var(--pa-muted); }
  .kode-pa-ts-val { font-size: 12.5px; font-weight: 500; color: var(--pa-ink); line-height: 1.5; overflow-wrap: anywhere; }
  .kode-pa-ts-empty { font-size: 12px; color: var(--pa-faint); }
  .kode-pa-inline-input {
    width: 100%;
    padding: 6px 9px;
    border-radius: 7px;
    border: 1px solid var(--pa-border-strong);
    background: var(--pa-canvas);
    color: var(--pa-ink);
    font-size: 12.5px;
    outline: none;
  }
  .kode-pa-inline-input:focus { border-color: var(--pa-accent); }
  .kode-pa-inline-actions {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    margin-top: 2px;
  }

  .kode-pa-list-card {
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    overflow: hidden;
  }
  .kode-pa-list-row {
    padding: 11px 14px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    border-bottom: 1px solid var(--pa-divider);
  }
  .kode-pa-list-row:last-child { border-bottom: 0; }
  .kode-pa-lr-main { min-width: 0; flex: 1; }
  .kode-pa-lr-title {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--pa-ink);
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    overflow-wrap: anywhere;
  }
  .kode-pa-lr-sub { font-size: 11.5px; color: var(--pa-muted); margin-top: 2px; overflow-wrap: anywhere; }
  .kode-pa-lr-right {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-kind-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 5px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 11px;
    font-weight: 600;
    flex: none;
  }
  .kode-pa-del-btn {
    padding: 3px 8px;
    height: 24px;
    border-radius: 6px;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-muted);
    font-size: 11px;
    cursor: pointer;
    white-space: nowrap;
  }
  .kode-pa-del-btn:hover { background: var(--pa-subtle); color: var(--pa-ink); }
  .kode-pa-dod-form {
    padding: 11px 14px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    background: var(--pa-subtle);
    border-bottom: 1px solid var(--pa-divider);
  }

  /* Empty / Degraded State */
  .kode-pa-empty {
    padding: 36px 20px;
    text-align: center;
    border-radius: 13px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    color: var(--pa-muted);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 8px;
  }
  .kode-pa-empty h4 {
    margin: 0;
    font-size: 14px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-empty p {
    margin: 0;
    font-size: 12.5px;
    color: var(--pa-muted);
    max-width: 360px;
  }

  /* PA Session Privacy Switch (PA Session Header & Profile Card) */
  .kode-pa-privacy-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    height: 26px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-muted);
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
  }
  .kode-pa-privacy-pill:hover {
    background: var(--pa-subtle);
    color: var(--pa-ink);
  }
  .kode-pa-privacy-pill[aria-pressed="true"] {
    background: var(--pa-accent-soft);
    border-color: var(--pa-accent-border);
    color: var(--pa-accent);
  }
  .kode-pa-switch {
    display: inline-flex;
    align-items: center;
    vertical-align: middle;
    width: 34px;
    height: 20px;
    border-radius: 999px;
    border: 0;
    padding: 0;
    background: var(--pa-border-strong);
    position: relative;
    cursor: pointer;
    flex: none;
    transition: background 140ms ease;
  }
  .kode-pa-switch::after {
    content: "";
    position: absolute;
    top: 2px;
    left: 2px;
    width: 16px;
    height: 16px;
    border-radius: 50%;
    background: #FFFFFF;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.22);
    transition: left 140ms ease;
  }
  .kode-pa-switch[aria-checked="true"] { background: var(--pa-accent); }
  .kode-pa-switch[aria-checked="true"]::after { left: 16px; }
  .kode-pa-switch:disabled { opacity: 0.5; cursor: default; }
  [data-kode-panel-row] .kode-pa-switch {
    width: 30px;
    height: 18px;
  }
  [data-kode-panel-row] .kode-pa-switch::after {
    width: 14px;
    height: 14px;
  }
  [data-kode-panel-row] .kode-pa-switch[aria-checked="true"]::after {
    left: 14px;
  }

  .kode-pa-alter.kode-pa-tab-inner { max-width: 1160px; font-size: 13px; }
  .kode-pa-alter .kode-pa-tabs { height: 36px; flex-wrap: wrap; }
  .kode-pa-section {
    margin: 0; min-width: 0; padding: 16px 20px; border: 1px solid var(--kode-float-border, var(--pa-border));
    border-radius: 14px; background: var(--kode-l2-card-bg, rgba(255, 255, 255, 0.80));
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.06), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.90));
    backdrop-filter: none; -webkit-backdrop-filter: none; overflow-wrap: anywhere;
  }
  body[data-ds-dark-theme] .kode-pa-section {
    background: var(--kode-l2-card-bg, rgba(20, 24, 36, 0.78));
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.26), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.20));
  }
  .kode-pa-policy { display: grid; grid-template-columns: 1fr minmax(268px, 1.65fr) 1fr; gap: 18px; margin-top: 14px; }
  .kode-pa-policy label { display: grid; align-items: center; gap: 8px; color: var(--pa-ink-2); min-width: 0; }
  .kode-pa-policy .kode-pa-inline-input { box-sizing: border-box; height: 32px; }
  @media (max-width: 540px) { .kode-pa-page .kode-pa-policy { grid-template-columns: 1fr; } }
  .kode-pa-alter textarea {
    width: 100%; height: max(280px, calc(100vh - 440px)); margin-top: 12px; padding: 16px 0;
    background: transparent; color: var(--pa-ink); border: 0; border-top: 1px solid var(--pa-divider);
    resize: vertical; font: 13px/1.8 ui-monospace, monospace; outline-color: var(--pa-accent);
  }
  .kode-pa-reports { display: grid; grid-template-columns: 27% minmax(0,1fr); gap: 24px; margin-top: 18px; }
  .kode-pa-reports aside { border-right: 1px solid var(--pa-divider); }
  .kode-pa-reports button {
    display: grid; gap: 6px; width: 100%; padding: 12px; text-align: left; font: inherit;
    background: transparent; color: var(--pa-ink-2); border: 0; cursor: pointer;
  }
  .kode-pa-reports button span { white-space: nowrap; text-overflow: ellipsis; overflow: hidden; }
  .kode-pa-reports button[aria-current=true] { background: var(--pa-accent-soft); }
  .kode-pa-reports button strong, .kode-pa-communication strong { color: var(--pa-accent); }
  .kode-pa-alter .kode-pa-report { max-block-size: none; color: var(--pa-ink); line-height: 1.7; overflow-x: auto; }
  .kode-pa-report [data-markdown-variant] { color: var(--pa-ink-2); font-size: 13px; }
  .kode-pa-report table { width: 100%; table-layout: auto; font-size: 12px; }
  .kode-pa-report table :is(th,td) { min-width: 0; width: auto; padding: 5px; white-space: normal; overflow-wrap: anywhere; }
  .kode-pa-report table :is(th,td):first-child { width: 30%; }
  .kode-pa-report :is(h1,h2) { color: var(--pa-ink); font-size: 15px; }
  .kode-pa-alter .kode-pa-btn-pri { background: var(--pa-accent); color: white; }
  .kode-pa-communication {
    display: flex; gap: 12px; align-items: baseline; font-size: 13px;
    padding: 12px 0; border-bottom: 1px solid var(--pa-divider); overflow-wrap: anywhere;
  }
  .kode-pa-communication small { margin-left: auto; color: var(--pa-muted); }

  /* PA Sidebar Entry Container (Pinned Directly Above Partners; reuses Scheme B BotCard styles) */
  .kode-pa-sidebar-entry {
    order: -1;
    flex: none;
  }
  .kode-pa-sidebar-entry > .kode-bots-list.is-rail {
    padding-bottom: 2px;
  }
  .kode-pa-sidebar-entry > .kode-bots-list.is-rail .kode-bot-pin-rail {
    padding-bottom: 4px;
  }
  .kode-pa-sidebar-entry.is-rail-compact {
    display: flex;
    flex-direction: column;
    align-items: center;
    width: 100%;
    padding: 0 0 6px;
  }
  .kode-pa-avatar-orb {
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    box-shadow: 0 2px 10px var(--pa-nebula-glow);
  }
  .kode-pa-avatar-frame {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    overflow: hidden;
    border: 1px solid var(--pa-accent-border);
    background: var(--pa-accent-soft);
  }
  .kode-pa-avatar-frame > * {
    width: 100%;
    height: 100%;
  }

  /* Assistant Sender Header & Identity / Git Config Sections */
  .kode-pa-brand-name {
    max-width: 160px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-identity-row {
    display: flex;
    align-items: center;
    gap: 14px;
    margin-top: 14px;
    flex-wrap: wrap;
  }
  .kode-pa-identity-name-field {
    flex: 1 1 240px;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .kode-pa-identity-label {
    font-size: 12px;
    font-weight: 500;
    color: var(--pa-ink-2);
  }
  .kode-pa-identity-hint {
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-avatar-grid {
    margin-top: 14px;
  }
  .kode-pa-avatar-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 12px;
    flex-wrap: wrap;
  }
  .kode-pa-git-switches {
    display: flex;
    align-items: center;
    gap: 20px;
    margin-top: 14px;
    flex-wrap: wrap;
  }
  .kode-pa-git-switch-item {
    display: inline-flex;
    align-items: center;
    gap: 9px;
    font-size: 12.5px;
    color: var(--pa-ink);
  }
  .kode-pa-git-fields {
    display: grid;
    grid-template-columns: 2fr 1fr;
    gap: 14px;
    margin-top: 14px;
  }
  .kode-pa-git-field {
    display: flex;
    flex-direction: column;
    gap: 6px;
    min-width: 0;
    font-size: 12px;
    color: var(--pa-ink-2);
  }
  .kode-pa-git-readonly {
    min-height: 32px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink);
    font-family: var(--pa-mono);
    font-size: 12px;
    display: flex;
    align-items: center;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-git-hint-row {
    margin-top: 10px;
    padding: 8px 11px;
    border-radius: 9px;
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-size: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-git-error {
    margin-top: 10px;
    padding: 8px 11px;
    border-radius: 9px;
    border: 1px solid var(--pa-accent-border);
    background: var(--pa-accent-soft);
    color: var(--pa-ink);
    font-size: 12px;
  }
  @media (max-width: 900px) {
    .kode-pa-policy { grid-template-columns: 1fr 1fr; }
    .kode-pa-reports { grid-template-columns: minmax(0,1fr); }
    .kode-pa-git-fields { grid-template-columns: minmax(0,1fr); }
  }
  @media (max-width: 820px) {
    .kode-pa-topbar { padding: 0 12px; gap: 8px; }
    .kode-pa-device-summary { display: none; }
    .kode-pa-chat-scroll { padding: calc(var(--kode-pg-scroll-top, 66px) + 4px) 24px 12px; }
    .kode-pa-composer-dock { padding: 8px 8px 14px; }
    .kode-pa-tab-scroll { padding: calc(var(--kode-pg-scroll-top, 66px) + 8px) 14px 22px; }
    .kode-pa-suggestions { grid-template-columns: minmax(0, 1fr); }
    .kode-pa-board-grid { grid-template-columns: minmax(0, 1fr); }
    .kode-pa-taste-grid { grid-template-columns: minmax(0, 1fr); }
    .kode-pa-rev-metrics { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }
  :root {
    --pa-incognito-bg: #F4F5F8; --pa-incognito-surface: #FFFFFF; --pa-incognito-border: rgba(71,85,105,0.24);
    --pa-incognito-ink: #334155; --pa-incognito-soft: rgba(71,85,105,0.09); --pa-ok: #16A34A;
    --pa-ok-soft: rgba(22,163,74,0.10); --pa-amber-soft: rgba(217,119,6,0.10); --pa-amber-border: rgba(217,119,6,0.26);
  }
  body[data-ds-dark-theme] {
    --pa-incognito-bg: #16181D; --pa-incognito-surface: #1D2027; --pa-incognito-border: rgba(148,163,184,0.26);
    --pa-incognito-ink: #CBD5E1; --pa-incognito-soft: rgba(148,163,184,0.13); --pa-ok: #4ADE80;
    --pa-ok-soft: rgba(74,222,128,0.12); --pa-amber-soft: rgba(245,185,66,0.12); --pa-amber-border: rgba(245,185,66,0.28);
  }
  .kode-pa-page.is-incognito { --pa-canvas: var(--pa-incognito-bg); --pa-surface: var(--pa-incognito-surface); background:var(--pa-incognito-bg) }
  .is-incognito .kode-pa-composer-shell { border:1px dashed var(--pa-incognito-border) }
  .kode-pa-incognito-banner,.kode-pa-queue-dock,.kode-pa-rule-meta {display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:4px 12px;font-size:12px}
  .kode-pa-incognito-banner {
    box-sizing: border-box;
    min-height: 32px;
    flex: none;
    justify-content: center;
    text-align: center;
    color: var(--pa-incognito-ink);
    background: var(--pa-incognito-soft);
  }
  .kode-pa-incognito-status {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--pa-incognito-soft);
    color: var(--pa-incognito-ink);
    font-size: 11px;
    font-weight: 500;
  }
  .kode-pa-incognito-status svg { width: 12px; height: 12px; color: inherit; }
  .kode-pa-incognito-btn[aria-pressed=true] {background:var(--pa-incognito-soft);border-color:var(--pa-incognito-border);color:var(--pa-incognito-ink)}
  .kode-pa-source {border-radius:99px;background:var(--pa-incognito-soft);padding:3px 9px}
  .kode-pa-compact-row {display:flex;align-items:center;gap:10px;margin:14px 0;font-size:12px;color:var(--pa-muted)}
  .kode-pa-compact-row:before,.kode-pa-compact-row:after {content:"";height:1px;flex:1;background:var(--pa-incognito-border)}
  .kode-pa-compact-row details {max-width:85%;white-space:pre-wrap;overflow-wrap:anywhere}
  .kode-pa-compact-row summary {cursor:pointer;text-align:center}
  .kode-pa-compact-row[data-phase=degraded] {background:var(--pa-amber-soft);border:1px solid var(--pa-amber-border)}
  .kode-pa-compact-row[data-phase=reinjected] summary {color:var(--pa-ok);background:var(--pa-ok-soft)}
  .kode-pa-topbar { padding-inline-start: max(16px, var(--dsh-frame-leading-clearance, 0px)); }
  .kode-pa-reflections {
    box-sizing: border-box;
    border-radius: var(--dsw-radius-lg, 16px);
    overflow: hidden;
    flex: none;
    color: var(--pa-ink-2);
  }
  .kode-pa-chat-panel[data-kode-scene] {
    position: relative;
    isolation: isolate;
    --kode-scene-base: var(--pa-canvas);
    --kode-scene-scrim-alpha: var(--kode-reading-mask-alpha, 0.84);
    --kode-scene-scrim: color-mix(in srgb, var(--kode-scene-base) calc(var(--kode-scene-scrim-alpha) * 100%), transparent);
    background-image: linear-gradient(var(--kode-scene-scrim), var(--kode-scene-scrim)), var(--kode-scene-image, none);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
    transition: --kode-scene-scrim-alpha 320ms cubic-bezier(.22, 1, .36, 1);
  }
  .kode-pa-chat-panel[data-kode-scene][data-empty=true] {
    --kode-scene-scrim-alpha: 0;
  }
  .kode-pa-chat-panel[data-kode-scene][data-empty=true][data-kode-scene-motion] {
    background-image: none;
  }
  .kode-pa-chat-panel[data-kode-scene][data-empty=true] .kode-pa-welcome-title,
  .kode-pa-chat-panel[data-kode-scene][data-empty=true] .kode-pa-welcome-sub {
    text-shadow: 0 1px 12px rgba(255, 255, 255, 0.72);
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-empty=true] .kode-pa-welcome-title,
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-empty=true] .kode-pa-welcome-sub {
    text-shadow: 0 1px 14px rgba(10, 14, 24, 0.78);
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble {
    background: rgba(255, 255, 255, 0.66);
    border: 1px solid var(--kode-float-border, rgba(15, 23, 42, 0.11));
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.86), 0 1px 3px rgba(15, 23, 42, 0.05);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble {
    background: rgba(20, 24, 36, 0.62);
    border-color: var(--kode-float-border, rgba(255, 255, 255, 0.16));
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.18), 0 2px 6px rgba(0, 0, 0, 0.20);
  }
  .kode-pa-chat-panel[data-kode-scene] > :not(.kode-pa-scene-video) {
    position: relative;
    z-index: 1;
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-scene-video {
    z-index: 0;
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-dock {
    background: transparent;
  }
  .kode-pa-chat-panel[data-kode-scene][data-empty=false] .kode-pa-composer-dock::before {
    display: none;
  }
  .kode-pa-chat-panel[data-kode-scene][data-empty=false] .kode-pa-chat-scroll {
    mask-image: linear-gradient(to bottom, #000 calc(100% - 24px), transparent);
    -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 24px), transparent);
  }
  .kode-pa-page:not(:has(> .kode-pa-incognito-banner, > .kode-pa-notice)) .kode-pa-chat-panel[data-kode-scene][data-empty=false] .kode-pa-chat-scroll {
    mask-image: linear-gradient(to bottom, transparent 0px, transparent calc(var(--kode-pg-scroll-top, 66px) - 28px), rgba(0, 0, 0, 0.35) calc(var(--kode-pg-scroll-top, 66px) - 14px), #000 var(--kode-pg-scroll-top, 66px), #000 calc(100% - 24px), transparent 100%);
    -webkit-mask-image: linear-gradient(to bottom, transparent 0px, transparent calc(var(--kode-pg-scroll-top, 66px) - 28px), rgba(0, 0, 0, 0.35) calc(var(--kode-pg-scroll-top, 66px) - 14px), #000 var(--kode-pg-scroll-top, 66px), #000 calc(100% - 24px), transparent 100%);
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card {
    background: var(--kode-l2-card-bg, rgba(255, 255, 255, 0.80));
    border-color: var(--kode-float-border, rgba(15, 23, 42, 0.11));
    box-shadow: 0 4px 14px rgba(15, 23, 42, 0.07), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.94));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card {
    background: var(--kode-l2-card-bg, rgba(20, 24, 36, 0.78));
    border-color: var(--kode-float-border, rgba(255, 255, 255, 0.14));
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.28), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.20));
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell {
    background: var(--kode-float-composer-motion-bg, rgba(255, 255, 255, 0.48));
    border: 1px solid var(--kode-float-border, rgba(15, 23, 42, 0.12));
    box-shadow: 0 10px 24px rgba(15, 23, 42, 0.08), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.84));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell {
    background: var(--kode-float-composer-motion-bg, rgba(11, 15, 26, 0.40));
    border-color: var(--kode-float-border, rgba(255, 255, 255, 0.18));
    box-shadow: 0 10px 28px rgba(0, 0, 0, 0.30), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.18));
  }
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell:focus-within {
    border-color: rgba(65, 118, 230, 0.46);
    box-shadow: var(--pa-composer-focus, 0 4px 18px rgba(65, 118, 230, 0.10), 0 0 0 1.5px rgba(65, 118, 230, 0.34)), 0 10px 24px rgba(15, 23, 42, 0.08), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.84));
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell:focus-within {
    border-color: rgba(122, 170, 255, 0.52);
    box-shadow: var(--pa-composer-focus, 0 6px 22px rgba(0, 0, 0, 0.40), 0 0 0 1.5px rgba(122, 170, 255, 0.38)), 0 10px 28px rgba(0, 0, 0, 0.30), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.18));
  }
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell,
  body[data-kode-scene-motion] .kode-pa-composer-shell {
    background: var(--kode-float-composer-motion-bg, rgba(255, 255, 255, 0.48));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell,
  body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-composer-shell {
    background: var(--kode-float-composer-motion-bg, rgba(11, 15, 26, 0.40));
  }
  .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card {
    background: var(--kode-l2-card-bg, rgba(255, 255, 255, 0.80));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme] .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
  body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card {
    background: var(--kode-l2-card-bg, rgba(20, 24, 36, 0.78));
  }
  .kode-pa-inbox-toggle {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
  }
  .kode-pa-inbox-toggle {
    background: transparent;
    border: 0;
    padding: 0;
    color: inherit;
    font: inherit;
    cursor: pointer;
    white-space: nowrap;
  }
  .kode-pa-inbox-toggle { flex: 1; height: 100%; overflow: hidden; }
  .kode-pa-inbox-toggle svg { flex: none; }
  .kode-pa-inbox-toggle:hover { color: var(--pa-accent); }
  .kode-pa-inbox-summary {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--pa-muted);
    font-size: 12px;
  }
  .kode-pa-reflections {
    background: var(--dsw-alias-bg-module-platform, var(--pa-subtle));
    border: .5px solid var(--dsw-alias-border-l2, var(--pa-border));
  }
  .kode-pa-reflections .kode-pa-inbox-toggle {
    box-sizing: border-box;
    width: 100%;
    height: auto;
    padding: 12px 14px;
  }
  .kode-pa-reflections [aria-expanded=true] svg:first-child { transform: rotate(90deg); }
  .kode-pa-reflections .kode-pa-list { padding: 0 12px 12px; }
  .kode-pa-queue-dock {
    box-sizing: border-box;
    width: 100%;
    max-width: 792px;
    margin: 0 auto -20px;
    padding: 8px 18px 26px;
    border-radius: 24px 24px 0 0;
    border: 1px solid var(--kode-float-border, var(--pa-border));
    border-bottom: 0;
    background: rgba(255, 255, 255, 0.88);
    backdrop-filter: blur(20px) saturate(160%);
    -webkit-backdrop-filter: blur(20px) saturate(160%);
  }
  body[data-ds-dark-theme] .kode-pa-queue-dock {
    background: rgba(24, 28, 40, 0.86);
    border-color: var(--kode-float-border, var(--pa-border));
  }
  body[data-kode-scene-motion] .kode-pa-queue-dock,
  [data-kode-scene-motion] .kode-pa-queue-dock {
    background: rgba(255, 255, 255, 0.94);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-queue-dock,
  body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-queue-dock {
    background: rgba(22, 26, 38, 0.92);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .kode-pa-to-bottom {
    width: 34px;
    height: 34px;
    border-radius: 999px;
    corner-shape: round;
    display: inline-grid;
    place-items: center;
    padding: 0;
    cursor: pointer;
    color: var(--dsw-alias-label-primary, var(--pa-ink));
    background: var(--kode-float-card-bg, rgba(255, 255, 255, 0.78));
    border: 1px solid var(--kode-float-border, rgba(15, 23, 42, 0.11));
    box-shadow: var(--kode-float-shadow, 0 10px 28px rgba(15, 23, 42, 0.12), inset 0 1px 0 rgba(255, 255, 255, 0.94));
    backdrop-filter: blur(20px) saturate(180%);
    -webkit-backdrop-filter: blur(20px) saturate(180%);
    transition: background-color 140ms ease, border-color 140ms ease, box-shadow 140ms ease;
  }
  .kode-pa-to-bottom:hover {
    background: rgba(255, 255, 255, 0.90);
    border-color: rgba(15, 23, 42, 0.16);
  }
  body[data-ds-dark-theme] .kode-pa-to-bottom {
    background: var(--kode-float-card-bg, rgba(20, 24, 36, 0.74));
    border-color: var(--kode-float-border, rgba(255, 255, 255, 0.17));
  }
  body[data-ds-dark-theme] .kode-pa-to-bottom:hover {
    background: rgba(32, 38, 56, 0.86);
    border-color: rgba(255, 255, 255, 0.26);
  }
  .kode-pa-action-card {border:1px solid var(--pa-incognito-border);border-radius:12px;padding:10px 12px;margin:6px 0;overflow-wrap:anywhere}
  .kode-pa-queue-dock span {flex:1;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
  @media (prefers-reduced-motion: reduce) {
    .kode-pa-page *, .kode-pa-switch, .kode-pa-switch::after { transition: none; animation: none; }
  }
  @media (prefers-reduced-transparency: reduce) {
    html :is(body, body[data-ds-dark-theme], body[data-kode-scene-glass="snapshot"], body[data-ds-dark-theme][data-kode-scene-glass="snapshot"], body[data-kode-scene-glass="fallback"], body[data-ds-dark-theme][data-kode-scene-glass="fallback"], body[data-kode-scene-motion], body[data-ds-dark-theme][data-kode-scene-motion]) .kode-pa-page :is(.kode-pg-island:not(.kode-pg-tools), .kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"], .kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]),
    html :is(body, body[data-ds-dark-theme], body[data-kode-scene-glass="snapshot"], body[data-ds-dark-theme][data-kode-scene-glass="snapshot"], body[data-kode-scene-glass="fallback"], body[data-ds-dark-theme][data-kode-scene-glass="fallback"], body[data-kode-scene-motion], body[data-ds-dark-theme][data-kode-scene-motion]) .kode-pa-page .kode-pg-tools::before {
      background: var(--dsw-alias-bg-layer-1, var(--pa-surface));
      background-image: none;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pg-slot .kode-pa-privacy-pill.is-active,
    .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
    .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
    .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
      background: #f3e8ff;
      color: #5b21b6;
    }
    body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill.is-active,
    body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
    body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
    body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
      background: #2e1065;
      color: #e9d5ff;
    }
    .kode-pa-section,
    body[data-ds-dark-theme] .kode-pa-section,
    .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    body[data-ds-dark-theme] .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    body[data-kode-scene-motion] .kode-pa-composer-shell,
    body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-composer-shell,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell {
      background: var(--pa-surface);
      background-image: none;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-queue-dock,
    body[data-ds-dark-theme] .kode-pa-queue-dock,
    body[data-kode-scene-motion] .kode-pa-queue-dock,
    body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-queue-dock,
    [data-kode-scene-motion] .kode-pa-queue-dock,
    body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-queue-dock {
      background: var(--pa-subtle);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-chat-panel[data-kode-scene],
    .kode-pa-chat-panel[data-kode-scene][data-empty=true] {
      --kode-scene-scrim-alpha: 1;
    }
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble {
      background: var(--pa-user-bubble);
      box-shadow: none;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  @media (prefers-contrast: more) {
    html :is(body, body[data-ds-dark-theme], body[data-kode-scene-glass="snapshot"], body[data-ds-dark-theme][data-kode-scene-glass="snapshot"], body[data-kode-scene-glass="fallback"], body[data-ds-dark-theme][data-kode-scene-glass="fallback"], body[data-kode-scene-motion], body[data-ds-dark-theme][data-kode-scene-motion]) .kode-pa-page :is(.kode-pg-island:not(.kode-pg-tools), .kode-pg-tools-tray[data-tray-mode="all"][data-tray-open="true"], .kode-pg-utilities-group[data-utilities-folded="true"][data-utilities-open="true"]),
    html :is(body, body[data-ds-dark-theme], body[data-kode-scene-glass="snapshot"], body[data-ds-dark-theme][data-kode-scene-glass="snapshot"], body[data-kode-scene-glass="fallback"], body[data-ds-dark-theme][data-kode-scene-glass="fallback"], body[data-kode-scene-motion], body[data-ds-dark-theme][data-kode-scene-motion]) .kode-pa-page .kode-pg-tools::before {
      background: var(--dsw-alias-bg-layer-1, var(--pa-surface));
      background-image: none;
      border: 1px solid var(--pa-border);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pg-slot .kode-pa-privacy-pill.is-active,
    .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
    .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
    .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
      background: #f3e8ff;
      color: #5b21b6;
      border: 1px solid var(--pa-border);
    }
    body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill.is-active,
    body[data-ds-dark-theme] .kode-pg-slot .kode-pa-privacy-pill[aria-pressed="true"],
    body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action.is-active,
    body[data-ds-dark-theme] .kode-pg-glass-btn.kode-pa-incognito-action[aria-pressed="true"] {
      background: #2e1065;
      color: #e9d5ff;
      border: 1px solid var(--pa-border);
    }
    :root, body[data-ds-dark-theme], .kode-pa-page {
      --pa-muted: var(--pa-ink-2);
      --pa-faint: var(--pa-ink-2);
      --pa-border: var(--dsw-alias-appearance-selected-border, color-mix(in srgb, var(--pa-ink) 46%, var(--pa-surface)));
      --pa-border-strong: var(--dsw-alias-appearance-selected-border, color-mix(in srgb, var(--pa-ink) 58%, var(--pa-surface)));
      --pa-divider: var(--pa-border);
      --pa-accent: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3B66F5) 86%, #000000);
    }
    body[data-ds-dark-theme] .kode-pa-page, body[data-ds-dark-theme] {
      --pa-accent: color-mix(in srgb, var(--dsw-alias-state-business-primary, #8AB4F8) 84%, #FFFFFF);
    }
    .kode-pa-send-btn { border: 1px solid var(--pa-border-strong); }
    .kode-pa-section,
    body[data-ds-dark-theme] .kode-pa-section,
    .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    body[data-ds-dark-theme] .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    body[data-kode-scene-motion] .kode-pa-composer-shell,
    body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-composer-shell,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell {
      background: var(--pa-surface);
      background-image: none;
      border: 1px solid var(--pa-border);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-queue-dock,
    body[data-ds-dark-theme] .kode-pa-queue-dock,
    body[data-kode-scene-motion] .kode-pa-queue-dock,
    body[data-ds-dark-theme][data-kode-scene-motion] .kode-pa-queue-dock,
    [data-kode-scene-motion] .kode-pa-queue-dock,
    body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-queue-dock {
      background: var(--pa-subtle);
      border: 1px solid var(--pa-border);
      border-bottom: 0;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-topbar { border-bottom: 1px solid var(--pa-border); }
    .kode-pa-chat-panel[data-kode-scene],
    .kode-pa-chat-panel[data-kode-scene][data-empty=true] {
      --kode-scene-scrim-alpha: 1;
    }
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble,
    body[data-ds-dark-theme] .kode-pa-chat-panel[data-kode-scene] .kode-pa-turn-user .kode-pa-user-bubble {
      background: var(--pa-user-bubble);
      border: 1px solid var(--pa-border);
      box-shadow: none;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-composer-shell, .kode-pa-mention-popover, .kode-pa-reflections, .kode-pa-suggestion-card, .kode-pa-action-card, .kode-pa-incognito-btn, .kode-pa-switch, .kode-pa-turn-user .kode-pa-user-bubble {
      border: 1px solid var(--pa-border);
    }
  }
  `

  function installPaCockpitStyles(ctx) {
    const style = document.createElement('style')
    style.textContent = PA_STYLES + PA_QUOTE_STYLES
    document.head.append(style)
    ctx.effect(() => () => style.remove(), 'kode.pa-cockpit-styles')
  }
