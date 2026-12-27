  // PA Native Cockpit & Cognitive Profile (Plan A — Native Top Tabs + 100% Native DSH Chat).
  const PA_API_BASE = '/api/kode/pa'

  const PA_TABS = [
    { id: 'chat', label: '对话' },
    { id: 'inbox', label: '收件箱' },
    { id: 'partners', label: '伙伴' },
    { id: 'memory', label: '记忆' },
  ]

  // Approved Icon 1 (星芒双环): 18x18, viewBox 0 0 24 24, stroke-width 1.5, round cap/join.
  const PA_ICON_PATHS = [
    'M4.2 15.6A8.6 8.6 0 0 1 15.6 4.2',
    'M19.8 8.4A8.6 8.6 0 0 1 8.4 19.8',
    'M12 7.3C12.4 10.3 13.7 11.6 16.7 12C13.7 12.4 12.4 13.7 12 16.7C11.6 13.7 10.3 12.4 7.3 12C10.3 11.6 11.6 10.3 12 7.3Z',
  ]
  const PA_ICON_DOT = { cx: 18.2, cy: 5.8, r: 1.15 }

  const PA_TASTE_SLOT_META = [
    { key: 'ui_visual', label: '视觉审美', placeholder: '例如：克制色彩、原生 DSH 一致、拒绝杂乱彩色胶囊' },
    { key: 'layout_alignment', label: '布局对齐', placeholder: '例如：侧栏 0px 对齐、发丝线分层、无溢出' },
    { key: 'code_style', label: '代码风格', placeholder: '例如：小步提交、纯函数易测、无多余依赖' },
    { key: 'verification_rigor', label: '验证标准', placeholder: '例如：单测全绿 + 真实渲染截图目视核验' },
    { key: 'communication_tone', label: '沟通风格', placeholder: '例如：结论先行、精炼对比、附文件路径' },
    { key: 'tool_preference', label: '工具偏好', placeholder: '例如：优先独立 worktree、避免污染主分支' },
    { key: 'safety_boundary', label: '安全边界', placeholder: '例如：高风险操作先确认、不擅自推送远端' },
    { key: 'architecture_bias', label: '架构倾向', placeholder: '例如：复用既有契约、优雅降级、零侵入' },
  ]

  const PA_PROPOSAL_ACTIONS = [
    { id: 'approve_once', label: '仅此一次', tone: 'primary' },
    { id: 'draft_worktree', label: '草稿试跑', tone: 'secondary' },
    { id: 'discuss_with_pa', label: '跟 PA 聊聊', tone: 'accent' },
    { id: 'trust_category_l3', label: '信任此类', tone: 'text' },
    { id: 'ignore_demote', label: '忽略降权', tone: 'text' },
  ]

  const PA_STYLES = `
  :root {
    --pa-canvas: var(--dsw-alias-bg-canvas, #FFFFFF);
    --pa-sidebar: var(--dsw-alias-bg-sidebar, #F9FAFB);
    --pa-surface: var(--dsw-alias-bg-surface, #FFFFFF);
    --pa-subtle: var(--dsw-alias-bg-surface-l2, #F5F6F8);
    --pa-subtle-hover: #EDF0F4;
    --pa-ink: var(--dsw-alias-text-primary, #0F1115);
    --pa-ink-2: var(--dsw-alias-text-secondary, #52575E);
    --pa-muted: var(--dsw-alias-text-tertiary, #81858C);
    --pa-faint: #98A2B3;
    --pa-border: rgba(15, 17, 21, 0.08);
    --pa-border-strong: rgba(15, 17, 21, 0.14);
    --pa-divider: rgba(15, 17, 21, 0.07);
    --pa-primary: #0F1115;
    --pa-on-primary: #FFFFFF;
    --pa-accent: #4176E6;
    --pa-accent-ink: #FFFFFF;
    --pa-accent-soft: rgba(65, 118, 230, 0.10);
    --pa-accent-border: rgba(65, 118, 230, 0.24);
    --pa-green: #16A34A;
    --pa-green-soft: rgba(22, 163, 74, 0.10);
    --pa-dot-online: #16A34A;
    --pa-dot-amber: #D97706;
    --pa-dot-neutral: #81858C;
    --pa-card-shadow: 0 1px 2px rgba(15, 23, 42, 0.04);
    --pa-composer-shadow: 0 2px 10px rgba(15, 23, 42, 0.05), 0 0 0 1px rgba(15, 17, 21, 0.10);
    --pa-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --pa-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
  }

  body[data-ds-dark-theme] {
    --pa-canvas: var(--dsw-alias-bg-canvas, #151517);
    --pa-sidebar: var(--dsw-alias-bg-sidebar, #1B1B1C);
    --pa-surface: var(--dsw-alias-bg-surface, #1F1F21);
    --pa-subtle: var(--dsw-alias-bg-surface-l2, #232326);
    --pa-subtle-hover: #2C2C2F;
    --pa-ink: var(--dsw-alias-text-primary, #F5F6F8);
    --pa-ink-2: var(--dsw-alias-text-secondary, #A0A6B1);
    --pa-muted: var(--dsw-alias-text-tertiary, #6E7480);
    --pa-faint: #5F687A;
    --pa-border: rgba(255, 255, 255, 0.075);
    --pa-border-strong: rgba(255, 255, 255, 0.14);
    --pa-divider: rgba(255, 255, 255, 0.065);
    --pa-primary: #F5F6F8;
    --pa-on-primary: #111214;
    --pa-accent: #7AAAFF;
    --pa-accent-ink: #0A1633;
    --pa-accent-soft: rgba(122, 170, 255, 0.14);
    --pa-accent-border: rgba(122, 170, 255, 0.30);
    --pa-green: #4ED17E;
    --pa-green-soft: rgba(78, 209, 126, 0.13);
    --pa-dot-online: #4ED17E;
    --pa-dot-amber: #F5B942;
    --pa-dot-neutral: #6E7480;
    --pa-card-shadow: 0 1px 2px rgba(0, 0, 0, 0.30);
    --pa-composer-shadow: 0 4px 16px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(255, 255, 255, 0.12);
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
    font-size: 13px;
    line-height: 1.5;
    overflow: hidden;
  }
  .kode-pa-page *, .kode-pa-privacy-pill * { box-sizing: border-box; }
  .kode-pa-page button, .kode-pa-page input, .kode-pa-page textarea, .kode-pa-page select {
    font-family: inherit;
  }

  /* Plan A: Native Isomorphic Top Header Bar (对话 | 收件箱 (N) | 伙伴 | 记忆) */
  .kode-pa-topbar {
    flex: none;
    min-height: 46px;
    padding: 0 18px;
    border-bottom: 1px solid var(--pa-divider);
    background: var(--pa-canvas);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-width: 0;
  }
  .kode-pa-topbar-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .kode-pa-brand {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    font-size: 13.5px;
    font-weight: 600;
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
    height: 46px;
    gap: 4px;
    min-width: 0;
    overflow-x: auto;
    scrollbar-width: none;
  }
  .kode-pa-tabs::-webkit-scrollbar { display: none; }
  .kode-pa-tab {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 0 11px;
    border: 0;
    background: transparent;
    color: var(--pa-ink-2);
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
    left: 10px;
    right: 10px;
    bottom: 0;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--pa-ink);
  }
  .kode-pa-tab-count {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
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
    gap: 8px;
    flex: none;
    min-width: 0;
  }
  .kode-pa-runtime-controls {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }
  .kode-pa-picker {
    position: relative;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 8px;
    border-radius: 7px;
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    max-width: 176px;
    min-width: 0;
    transition: background 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .kode-pa-picker:hover {
    background: var(--pa-subtle-hover);
    border-color: var(--pa-border-strong);
    color: var(--pa-ink);
  }
  .kode-pa-picker:focus-within {
    border-color: var(--pa-accent-border);
    box-shadow: 0 0 0 2px var(--pa-accent-soft);
  }
  .kode-pa-picker-label {
    font-size: 11px;
    color: var(--pa-muted);
    flex: none;
    white-space: nowrap;
  }
  .kode-pa-picker-select {
    appearance: none;
    -webkit-appearance: none;
    border: 0;
    background: transparent;
    color: var(--pa-ink);
    font-size: 11.5px;
    font-weight: 550;
    line-height: 1.3;
    padding: 0 14px 0 0;
    margin: 0;
    max-width: 126px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    outline: none;
    cursor: pointer;
  }
  .kode-pa-picker-select:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .kode-pa-picker-chevron {
    position: absolute;
    right: 6px;
    pointer-events: none;
    color: var(--pa-muted);
    font-size: 10px;
    display: inline-flex;
    align-items: center;
  }
  .kode-pa-device-summary {
    font-size: 11.5px;
    color: var(--pa-muted);
    white-space: nowrap;
    padding-left: 2px;
  }

  .kode-pa-notice {
    flex: none;
    margin: 8px 18px 0;
    padding: 7px 12px;
    border-radius: 8px;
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

  /* Tab 1: Native DSH Chat Host */
  .kode-pa-chat-panel {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: var(--pa-canvas);
  }
  .kode-pa-context-strip {
    flex: none;
    margin: 8px 18px 0;
    padding: 7px 11px;
    border-radius: 9px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    font-size: 12px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .kode-pa-context-strip-actions {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    flex: none;
  }
  .kode-pa-native-chat-host {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    position: relative;
    overflow: hidden;
  }
  .kode-pa-native-chat-host > .kode-conversation-navigation {
    flex: 1;
    min-height: 0;
    height: 100%;
  }
  /* Avoid a duplicate session header inside the Plan A PA topbar shell. */
  .kode-pa-native-chat-host header:has([data-slot="conversation.session.header.lineage"]),
  .kode-pa-native-chat-host [data-slot="conversation.session.header"] {
    display: none;
  }

  /* Native-styled Welcome / First-Message State (before PA session exists) */
  .kode-pa-welcome {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    max-width: 780px;
    width: 100%;
    margin: 0 auto;
    padding: 28px 24px 18px;
    gap: 16px;
  }
  .kode-pa-welcome-hero {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    gap: 10px;
    padding: 16px 0;
  }
  .kode-pa-welcome-mark {
    width: 44px;
    height: 44px;
    border-radius: 13px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    display: inline-grid;
    place-items: center;
  }
  .kode-pa-welcome-title {
    margin: 0;
    font-size: 18px;
    font-weight: 650;
    letter-spacing: -0.02em;
    color: var(--pa-ink);
  }
  .kode-pa-welcome-sub {
    margin: 0;
    max-width: 440px;
    font-size: 13px;
    color: var(--pa-ink-2);
    line-height: 1.55;
  }
  .kode-pa-welcome-composer {
    background: var(--pa-surface);
    border-radius: 16px;
    box-shadow: var(--pa-composer-shadow);
    padding: 11px 13px 9px;
    display: flex;
    flex-direction: column;
    gap: 9px;
  }
  .kode-pa-textarea {
    width: 100%;
    min-height: 44px;
    max-height: 140px;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--pa-ink);
    font-size: 13px;
    line-height: 1.5;
  }
  .kode-pa-textarea::placeholder { color: var(--pa-muted); }
  .kode-pa-comp-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-comp-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .kode-pa-select {
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    border-radius: 7px;
    padding: 3px 8px;
    font-size: 11.5px;
    outline: none;
  }
  .kode-pa-send-btn {
    width: 28px;
    height: 28px;
    border-radius: 50%;
    border: 0;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    font-size: 14px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    flex: none;
  }
  .kode-pa-send-btn:disabled { opacity: 0.4; cursor: default; }

  /* Tabs 2, 3, 4: Centered Readable Scroll Container */
  .kode-pa-tab-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 20px 28px 28px;
  }
  .kode-pa-tab-inner {
    max-width: 780px;
    width: 100%;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }

  .kode-pa-pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-pane-title {
    font-size: 13.5px;
    font-weight: 600;
    color: var(--pa-ink);
    display: inline-flex;
    align-items: center;
    gap: 7px;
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
    padding: 4px 10px;
    border-radius: 6px;
    font-size: 11.5px;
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

  /* Proposal Cards */
  .kode-pa-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-prop-card {
    padding: 13px 15px;
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .kode-pa-prop-card.highlighted {
    border-color: var(--pa-accent-border);
  }
  .kode-pa-prop-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-prop-src {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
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
    font-size: 13.5px;
    font-weight: 600;
    color: var(--pa-ink);
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .kode-pa-prop-desc {
    font-size: 12px;
    color: var(--pa-ink-2);
    line-height: 1.5;
    overflow-wrap: anywhere;
  }
  .kode-pa-prop-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--pa-divider);
    flex-wrap: wrap;
  }
  .kode-pa-act-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .kode-pa-btn-pri {
    padding: 5px 11px;
    border-radius: 7px;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    font-size: 11.5px;
    font-weight: 600;
    border: 0;
    cursor: pointer;
  }
  .kode-pa-btn-sec {
    padding: 5px 10px;
    border-radius: 7px;
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-size: 11.5px;
    font-weight: 500;
    border: 1px solid var(--pa-border);
    cursor: pointer;
  }
  .kode-pa-btn-accent {
    padding: 5px 10px;
    border-radius: 7px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 11.5px;
    font-weight: 600;
    border: 1px solid var(--pa-accent-border);
    cursor: pointer;
  }
  .kode-pa-btn-txt {
    padding: 4px 6px;
    font-size: 11.5px;
    color: var(--pa-muted);
    background: transparent;
    border: 0;
    cursor: pointer;
  }
  .kode-pa-btn-txt:hover { color: var(--pa-ink); }
  .kode-pa-prop-actions button:disabled { opacity: 0.45; cursor: default; }

  /* Partner Board */
  .kode-pa-board-card {
    padding: 13px 15px;
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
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
    gap: 7px;
    font-size: 13px;
    color: var(--pa-ink);
  }
  .kode-pa-dev-status {
    font-size: 11.5px;
    font-weight: 500;
    color: var(--pa-muted);
  }
  .kode-pa-dev-status.online { color: var(--pa-green); }
  .kode-pa-board-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(180px, 1fr));
    gap: 8px;
  }
  .kode-pa-task-tile {
    padding: 9px 11px;
    border-radius: 9px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kode-pa-task-name {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--pa-ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-task-sub {
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-ws-list {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .kode-pa-ws-chip {
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    color: var(--pa-muted);
    font-size: 11px;
    font-family: var(--pa-mono);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  /* Inline Memory Tab */
  .kode-pa-sec { display: flex; flex-direction: column; gap: 9px; }
  .kode-pa-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12.5px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-sec-act {
    border: 0;
    background: transparent;
    color: var(--pa-accent);
    font-size: 11.5px;
    font-weight: 550;
    cursor: pointer;
    padding: 0;
  }
  .kode-pa-taste-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .kode-pa-taste-slot {
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }
  .kode-pa-ts-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .kode-pa-ts-label { font-size: 11px; font-weight: 600; color: var(--pa-muted); }
  .kode-pa-ts-val { font-size: 12.5px; font-weight: 500; color: var(--pa-ink); line-height: 1.45; overflow-wrap: anywhere; }
  .kode-pa-ts-empty { font-size: 11.5px; color: var(--pa-faint); }
  .kode-pa-inline-input {
    width: 100%;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid var(--pa-border-strong);
    background: var(--pa-canvas);
    color: var(--pa-ink);
    font-size: 12px;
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
    border-radius: 11px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    overflow: hidden;
  }
  .kode-pa-list-row {
    padding: 10px 13px;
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
    font-weight: 550;
    color: var(--pa-ink);
    display: flex;
    align-items: center;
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
    padding: 10px 13px;
    display: flex;
    flex-direction: column;
    gap: 7px;
    background: var(--pa-subtle);
    border-bottom: 1px solid var(--pa-divider);
  }

  /* Empty / Degraded State */
  .kode-pa-empty {
    padding: 32px 20px;
    text-align: center;
    border-radius: 12px;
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
    font-size: 13.5px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-empty p {
    margin: 0;
    font-size: 12px;
    color: var(--pa-muted);
    max-width: 340px;
  }

  /* Session Privacy Switch (Ordinary Session Header & Panel) */
  .kode-pa-privacy-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 26px;
    padding: 0 9px;
    border-radius: 8px;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-muted);
    font-size: 11.5px;
    font-weight: 500;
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

  @media (max-width: 820px) {
    .kode-pa-topbar { flex-wrap: wrap; padding: 4px 12px; gap: 6px; }
    .kode-pa-tabs { height: 38px; }
    .kode-pa-topbar-right { width: 100%; justify-content: flex-end; padding-bottom: 4px; }
    .kode-pa-device-summary { display: none; }
    .kode-pa-tab-scroll { padding: 14px 14px 20px; }
    .kode-pa-taste-grid { grid-template-columns: minmax(0, 1fr); }
  }
  @media (prefers-reduced-motion: reduce) {
    .kode-pa-page *, .kode-pa-switch, .kode-pa-switch::after { transition: none; animation: none; }
  }
  `

  function installPaCockpitStyles(ctx) {
    const style = document.createElement('style')
    style.textContent = PA_STYLES
    document.head.append(style)
    ctx.effect(() => () => style.remove(), 'kode.pa-cockpit-styles')
  }

  function paPendingTotal(state) {
    const proposals = Number(state?.pending_proposals_count ?? 0)
    const inbox = Number(state?.pending_inbox_count ?? 0)
    return Math.max(0, (Number.isFinite(proposals) ? proposals : 0) + (Number.isFinite(inbox) ? inbox : 0))
  }

  function paMergedPendingTotal(state, localTasks) {
    const paTotal = paPendingTotal(state)
    const localCount = Array.isArray(localTasks) ? localTasks.length : 0
    return Math.max(0, paTotal + localCount)
  }

  function isSessionPaPrivate(profile, sessionId) {
    if (!sessionId || !Array.isArray(profile?.private_scopes)) return false
    return profile.private_scopes.some(scope =>
      scope && scope.scope_kind === 'session' && scope.scope_id === sessionId && Boolean(scope.pa_private))
  }

  function buildPrivateScopeUpdate(profile, sessionId, paPrivate) {
    return {
      expected_version: profile?.version ?? 0,
      private_scopes: [{ scope_kind: 'session', scope_id: String(sessionId), pa_private: Boolean(paPrivate) }],
    }
  }

  function buildTasteSlotUpdate(profile, slotKey, value) {
    const text = String(value ?? '').trim()
    return {
      expected_version: profile?.version ?? 0,
      taste_slots: { [slotKey]: text },
    }
  }

  function buildDodRulesUpdate(profile, rules) {
    return {
      expected_version: profile?.version ?? 0,
      dod_rules: rules.map(row => ({
        id: String(row.id ?? '').trim(),
        task_type: String(row.task_type ?? '').trim(),
        rule: String(row.rule ?? '').trim(),
      })),
    }
  }

  function paReviewPayload(action, version) {
    return Number.isInteger(version) ? { action, expected_version: version } : { action }
  }

  function proposalDisplayTitle(proposal) {
    const p = proposal?.payload
    return p?.title || p?.proposal?.title || p?.summary || proposal?.title || proposal?.category || proposal?.id || ''
  }

  function proposalDisplayDesc(proposal) {
    const p = proposal?.payload
    return p?.impact || p?.proposal?.impact || p?.description || proposal?.detail || proposal?.evidence || ''
  }

  function paErrorMessage(error, translate = (text) => text) {
    if (!error) return ''
    if (error.status === 404 || error.code === 'KODE_SERVICE_UPDATE_REQUIRED') {
      return translate('PA 服务尚未启用，当前处于离线展示态。')
    }
    if (error.status === 409) {
      return translate('内容已被其他设备更新，已自动刷新最新状态。')
    }
    return error.message || translate('PA 请求暂时不可用，请稍后重试。')
  }

  function normalizePaSessionId(value) {
    if (typeof value === 'number') {
      return Number.isSafeInteger(value) && value > 0 ? String(value) : null
    }
    if (typeof value === 'string') {
      const trimmed = value.trim()
      if (!/^\d+$/.test(trimmed)) return null
      const num = Number(trimmed)
      return Number.isSafeInteger(num) && num > 0 ? String(num) : null
    }
    return null
  }

  function resolvePaSessionId(paState, receipt) {
    return normalizePaSessionId(receipt?.session_id)
      ?? normalizePaSessionId(receipt?.session?.id)
      ?? normalizePaSessionId(paState?.pa_state?.active_session_cursor)
      ?? null
  }

  function resolvePaOpenSessionTarget(sessionDto, paSessionId) {
    if (sessionDto?.session_uuid) return String(sessionDto.session_uuid)
    if (sessionDto?.session_id) return String(sessionDto.session_id)
    if (sessionDto?.id != null) return String(sessionDto.id)
    return normalizePaSessionId(paSessionId)
  }

  function resolveNativePaSessionTarget(catalogById, sessionDto, paSessionId) {
    if (sessionDto?.session_uuid) return String(sessionDto.session_uuid)
    const normalized = normalizePaSessionId(paSessionId)
    if (normalized && catalogById && typeof catalogById === 'object') {
      if (catalogById[normalized]) return normalized
      for (const row of Object.values(catalogById)) {
        if (!row) continue
        if (String(row.sharedSessionId ?? '') === normalized || String(row.shared_session_id ?? '') === normalized || String(row.id ?? '') === normalized) {
          return String(row.id ?? row.sessionId ?? normalized)
        }
      }
    }
    return resolvePaOpenSessionTarget(sessionDto, paSessionId)
  }

  function buildPaMessageRequest({ text, clientMsgId, contextProposalId, targetDeviceId, model, backendKey }) {
    const body = {
      text: String(text ?? '').trim(),
      client_msg_id: String(clientMsgId ?? '').trim(),
    }
    if (contextProposalId) body.context_proposal_id = String(contextProposalId)
    if (targetDeviceId) body.target_device_id = String(targetDeviceId)
    if (model) body.model = String(model)
    if (backendKey) body.backend_key = String(backendKey)
    return body
  }

  function buildPaRuntimeUpdateRequest({ backendKey, model }) {
    const body = {}
    if (typeof backendKey === 'string' && backendKey.trim()) body.backend_key = backendKey.trim()
    if (typeof model === 'string' && model.trim()) body.model = model.trim()
    return body
  }

  function buildPaModelSwitchRequest(paSessionId, model) {
    const normalized = normalizePaSessionId(paSessionId)
    if (!normalized) throw new Error('PA session id required')
    return {
      session_id: Number(normalized),
      kind: 'model',
      payload: { model: String(model) },
    }
  }

  function resolvePaBackendOptions(agentDirData, botsData, currentBackendKey) {
    const seen = new Set()
    const options = []
    const rosterAgents = Array.isArray(botsData?.agents) ? botsData.agents : []
    const profiles = Array.isArray(agentDirData?.profiles) ? agentDirData.profiles : []

    for (const agent of rosterAgents) {
      const key = typeof agent?.backend_key === 'string' ? agent.backend_key.trim() : ''
      if (!key || seen.has(key)) continue
      seen.add(key)
      options.push({
        key,
        profileId: (typeof agent.profile_id === 'string' && agent.profile_id.trim()) || key,
        label: (agent.name && String(agent.name).trim()) || key,
      })
    }

    for (const profile of profiles) {
      const key = (typeof profile?.backend_key === 'string' && profile.backend_key.trim())
        || (typeof profile?.id === 'string' && profile.id.trim())
        || ''
      if (!key || seen.has(key)) continue
      const alreadyByProfile = options.some(opt => opt.profileId === profile.id)
      if (alreadyByProfile) continue
      seen.add(key)
      options.push({
        key,
        profileId: (typeof profile.id === 'string' && profile.id.trim()) || key,
        label: (profile.name && String(profile.name).trim()) || profile.type || key,
      })
    }

    const defaultProfileId = agentDirData?.defaultProfileId || agentDirData?.selectedProfileId || ''
    const defaultMatch = options.find(opt => opt.profileId === defaultProfileId || opt.key === defaultProfileId)
    const current = (typeof currentBackendKey === 'string' && currentBackendKey.trim())
      || defaultMatch?.key
      || options[0]?.key
      || ''

    if (current && !seen.has(current)) {
      options.unshift({ key: current, profileId: current, label: current })
    }
    const activeOption = options.find(opt => opt.key === current) ?? options[0] ?? null
    return { options, current, activeProfileId: activeOption?.profileId ?? '' }
  }

  function resolvePaModelOptions(directoryData, currentModel) {
    const catalog = Array.isArray(directoryData?.models) ? directoryData.models : []
    const seen = new Set()
    const options = []
    for (const item of catalog) {
      const id = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({ id, label: (item.name && String(item.name).trim()) || id })
    }
    const selectionModel = typeof directoryData?.selection?.model === 'string' && directoryData.selection.model !== 'default'
      ? directoryData.selection.model.trim()
      : ''
    const defaultModel = selectionModel
      || (typeof directoryData?.defaultModelSelection?.model === 'string' ? directoryData.defaultModelSelection.model.trim() : '')
      || catalog.find(item => item?.isDefault && item?.id)?.id
      || options[0]?.id
      || ''
    const effective = (typeof currentModel === 'string' && currentModel.trim()) || defaultModel
    if (effective && !seen.has(effective)) {
      options.unshift({ id: effective, label: effective })
    }
    return { options, current: effective, defaultModel }
  }

  function stripPaProposalPrefix(text) {
    const raw = String(text ?? '')
    const match = /^Proposal context:\s*([^\n]+)\n\n([\s\S]*)$/.exec(raw)
    return match ? { proposalId: match[1].trim(), text: match[2] } : { proposalId: null, text: raw }
  }

  function mergePaStreamEvents(events) {
    const merged = new Map()
    let running = false
    let latestModel = null
    for (const event of Array.isArray(events) ? events : []) {
      if (!event || typeof event !== 'object') continue
      const payload = event.payload && typeof event.payload === 'object' ? event.payload : {}
      if (typeof payload.model === 'string' && payload.model.trim()) {
        latestModel = payload.model.trim()
      }
      if (event.type === 'status') {
        const state = String(payload.status ?? payload.state ?? '').toLowerCase()
        if (['busy', 'running', 'thinking', 'streaming', 'working'].includes(state)) running = true
        else if (['idle', 'done', 'completed', 'ready', 'error', 'exited', 'interrupted'].includes(state)) running = false
        continue
      }
      if (event.type === 'message') {
        const key = `message:${payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const role = payload.role ?? prior?.role ?? 'assistant'
        const text = payload.text !== undefined ? String(payload.text) : (prior?.text ?? '')
        const thinking = payload.reasoning ?? payload.thinking ?? prior?.thinking ?? ''
        const streaming = payload.streaming === true
        merged.set(key, {
          key,
          kind: 'message',
          id: payload.id ?? key,
          role: role === 'user' ? 'user' : 'pa',
          text,
          thinking: thinking ? String(thinking) : '',
          streaming,
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (role !== 'user') running = streaming
        continue
      }
      if (event.type === 'thinking' || event.type === 'reasoning') {
        const key = `thinking:${payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const text = payload.text ?? payload.reasoning ?? payload.thinking ?? prior?.text ?? ''
        const streaming = payload.streaming === true
        merged.set(key, {
          key,
          kind: 'thinking',
          id: payload.id ?? key,
          role: 'pa',
          text: String(text),
          streaming,
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (streaming) running = true
        continue
      }
      if (event.type === 'tool_use') {
        const key = `tool:${payload.tool_use_id ?? payload.id ?? event.seq ?? event.ts}`
        const prior = merged.get(key)
        const status = payload.status ?? (payload.output !== undefined ? 'done' : prior?.status ?? 'running')
        merged.set(key, {
          key,
          kind: 'tool',
          id: payload.tool_use_id ?? payload.id ?? key,
          role: 'pa',
          name: payload.name ?? prior?.name ?? 'tool',
          status,
          ts: event.ts ?? prior?.ts ?? 0,
        })
        if (status === 'running') running = true
      }
    }
    const rows = [...merged.values()]
    const hasStreaming = rows.some(row => row.streaming)
    return { rows, running: running || hasStreaming, streaming: hasStreaming, latestModel }
  }

  function reconcilePaTimeline(streamRows, localMessages) {
    const streamUserCounts = new Map()
    const normalizedStream = (Array.isArray(streamRows) ? streamRows : []).map(row => {
      if (row.kind === 'message' && row.role === 'user') {
        const stripped = stripPaProposalPrefix(row.text)
        const key = stripped.text.trim()
        streamUserCounts.set(key, (streamUserCounts.get(key) ?? 0) + 1)
        return { ...row, text: stripped.text, proposalId: stripped.proposalId }
      }
      return row
    })
    const remainingLocal = []
    for (const msg of Array.isArray(localMessages) ? localMessages : []) {
      if (msg.role === 'user') {
        const key = String(msg.text ?? '').trim()
        const count = streamUserCounts.get(key) ?? 0
        if (count > 0) {
          streamUserCounts.set(key, count - 1)
          continue
        }
      }
      remainingLocal.push(msg)
    }
    return [...normalizedStream, ...remainingLocal]
  }

  async function paRequest(path, { method = 'GET', body, signal } = {}) {
    const options = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      ...(body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    }
    const response = await fetchHost(`${PA_API_BASE}${path}`, options, 'local')
    let payload = null
    try { payload = await response.json() } catch { payload = null }
    if (!response.ok) {
      const error = new Error(payload?.error || `HTTP ${response.status}`)
      error.status = response.status
      error.code = payload?.code
      throw error
    }
    return { status: response.status, data: payload }
  }

  // Shared lightweight PA summary store for sidebar badge and session privacy switch.
  let paSummarySnap = { state: null, profile: null, unavailable: false, loaded: false }
  const paSummaryListeners = new Set()
  let paSummaryInFlight = null
  function publishPaSummary(patch) {
    paSummarySnap = { ...paSummarySnap, ...patch }
    for (const listener of paSummaryListeners) listener()
  }
  async function refreshPaSummary({ includeProfile = false } = {}) {
    if (paSummaryInFlight) return paSummaryInFlight
    paSummaryInFlight = (async () => {
      try {
        const [stateRes, profileRes] = await Promise.all([
          paRequest('/state'),
          includeProfile || paSummarySnap.profile ? paRequest('/profile').catch(() => null) : Promise.resolve(null),
        ])
        publishPaSummary({
          state: stateRes.data,
          ...(profileRes?.data ? { profile: profileRes.data } : {}),
          unavailable: false,
          loaded: true,
        })
        return paSummarySnap
      } catch (error) {
        if (error?.status === 404 || !error?.status) {
          publishPaSummary({ unavailable: true, loaded: true })
        }
        return paSummarySnap
      } finally {
        paSummaryInFlight = null
      }
    })()
    return paSummaryInFlight
  }
  function usePaSummary({ includeProfile = false } = {}) {
    const snap = useSyncExternalStore(
      listener => {
        paSummaryListeners.add(listener)
        if (!paSummarySnap.loaded || (includeProfile && !paSummarySnap.profile && !paSummarySnap.unavailable)) {
          void refreshPaSummary({ includeProfile })
        }
        return () => { paSummaryListeners.delete(listener) }
      },
      () => paSummarySnap,
    )
    useEffect(() => {
      if (includeProfile && !snap.profile && !snap.unavailable) {
        void refreshPaSummary({ includeProfile: true })
      }
    }, [includeProfile, snap.profile, snap.unavailable])
    return snap
  }

  // Icon 1: 星芒双环 (18x18, viewBox 0 0 24 24, stroke-width 1.5, round cap/join).
  function paIcon(size = sidebarIconSize) {
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.5,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    },
    ...PA_ICON_PATHS.map((d, index) => h('path', { key: index, d })),
    h('circle', { cx: PA_ICON_DOT.cx, cy: PA_ICON_DOT.cy, r: PA_ICON_DOT.r, fill: 'currentColor', stroke: 'none' }))
  }
  function PaNavIcon({ size = sidebarIconSize } = {}) { return paIcon(size) }

  function PaPendingBadge() {
    const snap = usePaSummary()
    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const localTasks = typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : []
    const count = paMergedPendingTotal(snap.unavailable ? null : snap.state, localTasks)
    if (!count) return null
    return h('span', {
      className: 'kode-pa-badge',
      'aria-label': kodeT('{n} 条待处理事项', { n: count }),
      title: kodeT('{n} 条待处理事项', { n: count }),
    }, count > 99 ? '99+' : String(count))
  }

  function paFormatTime(ms) {
    if (!ms) return ''
    try {
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleString(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    } catch { return '' }
  }

  function paStatusText(status) {
    const map = {
      pending: '待拍板',
      done: '已完成',
      cancelled: '已忽略',
      planned: '已规划',
      in_progress: '进行中',
      waiting: '等待中',
      approved: '已批准',
      approved_queued: '已入队',
      needs_user: '待拍板',
    }
    return kodeT(map[status] ?? status ?? '待拍板')
  }

  function PaMemoryPanel({ profile, busy, notice, onSaveTaste, onSaveDod, onDeleteEpisode, onClearEpisodes }) {
    const [editingSlot, setEditingSlot] = useState(null)
    const [slotDraft, setSlotDraft] = useState('')
    const [addingDod, setAddingDod] = useState(false)
    const [editingDodId, setEditingDodId] = useState(null)
    const [dodTaskType, setDodTaskType] = useState('')
    const [dodRuleText, setDodRuleText] = useState('')

    const tasteSlots = profile?.taste_slots ?? {}
    const dodRules = Array.isArray(profile?.dod_rules) ? profile.dod_rules : []
    const activeThreads = Array.isArray(profile?.active_threads) ? profile.active_threads : []
    const episodes = Array.isArray(profile?.episodes) ? profile.episodes : []

    const startEditSlot = key => {
      setEditingSlot(key)
      setSlotDraft(tasteSlots[key] ?? '')
    }
    const commitSlot = async key => {
      if (!slotDraft.trim()) return
      const ok = await onSaveTaste(key, slotDraft.trim())
      if (ok) setEditingSlot(null)
    }

    const startAddDod = () => {
      setEditingDodId(null)
      setDodTaskType('')
      setDodRuleText('')
      setAddingDod(true)
    }
    const startEditDod = row => {
      setAddingDod(false)
      setEditingDodId(row.id)
      setDodTaskType(row.task_type ?? '')
      setDodRuleText(row.rule ?? '')
    }
    const commitDod = async () => {
      const taskType = dodTaskType.trim()
      const rule = dodRuleText.trim()
      if (!taskType || !rule) return
      const next = editingDodId
        ? dodRules.map(row => row.id === editingDodId ? { ...row, task_type: taskType, rule } : row)
        : [...dodRules, { id: `dod-${Date.now()}`, task_type: taskType, rule }]
      const ok = await onSaveDod(next)
      if (ok) {
        setAddingDod(false)
        setEditingDodId(null)
        setDodTaskType('')
        setDodRuleText('')
      }
    }
    const removeDod = async id => {
      const next = dodRules.filter(row => row.id !== id)
      await onSaveDod(next)
    }

    return h('div', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('记忆') },
      h('div', { className: 'kode-pa-tab-inner' },
        notice && h('div', { className: 'kode-pa-notice', style: { margin: 0 }, 'data-tone': notice.tone || 'info', role: 'status' },
          h('span', null, notice.text)),

        // 8-slot Taste Profile
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, kodeT('品位卡')),
            h('span', { className: 'kode-pa-dev-status' }, kodeT('8 槽位'))),
          h('div', { className: 'kode-pa-taste-grid' },
            ...PA_TASTE_SLOT_META.map((slot, index) => {
              const value = tasteSlots[slot.key] ?? ''
              const editing = editingSlot === slot.key
              return h('div', { key: slot.key, className: 'kode-pa-taste-slot', 'data-taste-slot': slot.key },
                h('div', { className: 'kode-pa-ts-top' },
                  h('span', { className: 'kode-pa-ts-label' }, `${index + 1}. ${kodeT(slot.label)}`),
                  !editing && h('button', {
                    type: 'button',
                    className: 'kode-pa-sec-act',
                    disabled: busy,
                    onClick: () => startEditSlot(slot.key),
                  }, kodeT('编辑'))),
                editing
                  ? h(React.Fragment, null,
                      h('input', {
                        type: 'text',
                        className: 'kode-pa-inline-input',
                        value: slotDraft,
                        placeholder: kodeT(slot.placeholder),
                        autoFocus: true,
                        onChange: event => setSlotDraft(event.target.value),
                        onKeyDown: event => {
                          if (event.key === 'Enter') { event.preventDefault(); void commitSlot(slot.key) }
                          if (event.key === 'Escape') setEditingSlot(null)
                        },
                      }),
                      h('div', { className: 'kode-pa-inline-actions' },
                        h('button', { type: 'button', className: 'kode-pa-btn-txt', onClick: () => setEditingSlot(null) }, kodeT('取消')),
                        h('button', { type: 'button', className: 'kode-pa-btn-pri', disabled: busy || !slotDraft.trim(), onClick: () => void commitSlot(slot.key) }, kodeT('保存'))))
                  : value
                    ? h('div', { className: 'kode-pa-ts-val' }, value)
                    : h('div', { className: 'kode-pa-ts-empty' }, kodeT('尚未设置')))
            }))),

        // DoD Verification Rules
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, kodeT('验证规则')),
            h('button', { type: 'button', className: 'kode-pa-sec-act', disabled: busy, onClick: startAddDod }, kodeT('新增规则'))),
          h('div', { className: 'kode-pa-list-card' },
            (addingDod || editingDodId) && h('div', { className: 'kode-pa-dod-form' },
              h('input', {
                type: 'text',
                className: 'kode-pa-inline-input',
                value: dodTaskType,
                placeholder: kodeT('任务类型（例如：ui、rust、test）'),
                onChange: event => setDodTaskType(event.target.value),
              }),
              h('input', {
                type: 'text',
                className: 'kode-pa-inline-input',
                value: dodRuleText,
                placeholder: kodeT('验收规则说明'),
                onChange: event => setDodRuleText(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') { event.preventDefault(); void commitDod() } },
              }),
              h('div', { className: 'kode-pa-inline-actions' },
                h('button', { type: 'button', className: 'kode-pa-btn-txt', onClick: () => { setAddingDod(false); setEditingDodId(null) } }, kodeT('取消')),
                h('button', { type: 'button', className: 'kode-pa-btn-pri', disabled: busy || !dodTaskType.trim() || !dodRuleText.trim(), onClick: () => void commitDod() }, kodeT('保存')))),
            dodRules.length > 0
              ? dodRules.map(row => h('div', { key: row.id, className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-main' },
                    h('div', { className: 'kode-pa-lr-title' }, row.task_type),
                    h('div', { className: 'kode-pa-lr-sub' }, row.rule)),
                  h('div', { className: 'kode-pa-lr-right' },
                    h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => startEditDod(row) }, kodeT('编辑')),
                    h('button', { type: 'button', className: 'kode-pa-del-btn', disabled: busy, onClick: () => void removeDod(row.id) }, kodeT('删除')))))
              : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无验证规则，点击右上角可添加。'))))),

        // Active Threads
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('活跃主线')} (${activeThreads.length})`),
            h('span', { className: 'kode-pa-dev-status' }, kodeT('自动汇总'))),
          h('div', { className: 'kode-pa-list-card' },
            activeThreads.length > 0
              ? activeThreads.map(thread => h('div', { key: thread.id, className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-main' },
                    h('div', { className: 'kode-pa-lr-title' },
                      h('span', { className: 'kode-pa-dot accent' }),
                      h('span', null, thread.summary || thread.workspace || thread.id)),
                    h('div', { className: 'kode-pa-lr-sub' },
                      [thread.workspace, thread.episode_ids?.length ? kodeT('{n} 条蒸馏记录', { n: thread.episode_ids.length }) : ''].filter(Boolean).join(' · '))),
                  h('div', { className: 'kode-pa-lr-right' }, paFormatTime(thread.updated_at_ms))))
              : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('当前暂无活跃主线。'))))),

        // Recent Distilled Episodes
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('蒸馏记录')} (${episodes.length})`),
            episodes.length > 0 && h('button', { type: 'button', className: 'kode-pa-sec-act', disabled: busy, onClick: () => void onClearEpisodes() }, kodeT('清空记录'))),
          h('div', { className: 'kode-pa-list-card' },
            episodes.length > 0
              ? episodes.map(ep => h('div', { key: ep.id, className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-main' },
                    h('div', { className: 'kode-pa-lr-title' }, ep.summary || ep.id),
                    h('div', { className: 'kode-pa-lr-sub' },
                      [ep.workspace, ep.source, paFormatTime(ep.timestamp_ms)].filter(Boolean).join(' · '))),
                  h('div', { className: 'kode-pa-lr-right' },
                    h('button', {
                      type: 'button',
                      className: 'kode-pa-del-btn',
                      disabled: busy,
                      onClick: () => void onDeleteEpisode(ep.id),
                    }, kodeT('忘掉这条')))))
              : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无蒸馏记录。')))))))
  }

  function useNativeConversationComponent(slots) {
    const subscribe = useCallback(listener => slots?.subscribe?.('main.conversation', listener) ?? (() => {}), [slots])
    const getSnapshot = useCallback(() => {
      const entries = slots?.entries?.('main.conversation') ?? []
      return entries.find(entry => typeof entry?.component === 'function')?.component ?? null
    }, [slots])
    return useSyncExternalStore(subscribe, getSnapshot)
  }

  function KodePaPage({ slots, ui, layout, sessions, openSession }) {
    const [activeTab, setActiveTab] = useState('chat')
    const [paState, setPaState] = useState(null)
    const [proposals, setProposals] = useState([])
    const [profile, setProfile] = useState(null)
    const [proposalFilter, setProposalFilter] = useState('pending')
    const [loading, setLoading] = useState(true)
    const [unavailable, setUnavailable] = useState(false)
    const [busy, setBusy] = useState(false)
    const [runtimeBusy, setRuntimeBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [memoryNotice, setMemoryNotice] = useState(null)
    const [draft, setDraft] = useState('')
    const [targetDevice, setTargetDevice] = useState('')
    const [contextProposal, setContextProposal] = useState(null)
    const [lastReceipt, setLastReceipt] = useState(null)
    const [awaitingCursor, setAwaitingCursor] = useState(false)
    const [selectedBackend, setSelectedBackend] = useState('')
    const [selectedModel, setSelectedModel] = useState('')
    const [agentDirData, setAgentDirData] = useState(null)
    const [backendModelDirData, setBackendModelDirData] = useState(null)
    const mountedSessionRef = useRef(null)

    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const botsSnap = typeof useBots === 'function' ? useBots() : { data: null }
    const nativeConversation = useNativeConversationComponent(slots)
    const catalogById = sessions?.list?.getSnapshot?.()?.byId ?? null

    const activePaSessionId = resolvePaSessionId(paState, lastReceipt)
    const activeSessionDto = lastReceipt?.session ?? null
    const nativeSessionTarget = resolveNativePaSessionTarget(catalogById, activeSessionDto, activePaSessionId)

    // Subscribe to local agent directory for available backends.
    useEffect(() => {
      if (typeof directory !== 'function') return
      const store = directory(undefined, 'local', true)
      const sync = () => {
        const snap = store.getSnapshot?.()
        if (snap?.data) setAgentDirData(snap.data)
      }
      const unsub = store.subscribe(sync)
      sync()
      void store.load?.({ silent: true, maxAgeMs: 30000 })
      return () => { unsub?.() }
    }, [])

    const stateBackendKey = typeof paState?.pa_state?.backend_key === 'string' ? paState.pa_state.backend_key.trim() : ''
    const stateModel = typeof paState?.pa_state?.model === 'string' ? paState.pa_state.model.trim() : ''

    const backendCatalog = useMemo(
      () => resolvePaBackendOptions(agentDirData, botsSnap?.data, selectedBackend || stateBackendKey),
      [agentDirData, botsSnap?.data, selectedBackend, stateBackendKey],
    )
    const effectiveBackend = backendCatalog.current
    const activeProfileId = backendCatalog.activeProfileId

    // Subscribe to the selected backend's model catalog via /api/kode/agents?configuration=1&profile_id=...
    useEffect(() => {
      if (typeof directory !== 'function' || !activeProfileId) {
        setBackendModelDirData(null)
        return
      }
      const store = directory(undefined, 'local', true, activeProfileId)
      const sync = () => {
        const snap = store.getSnapshot?.()
        if (snap?.data) setBackendModelDirData(snap.data)
      }
      const unsub = store.subscribe(sync)
      sync()
      void store.load?.({ silent: true, maxAgeMs: 30000 })
      return () => { unsub?.() }
    }, [activeProfileId])

    const modelCatalog = useMemo(
      () => resolvePaModelOptions(backendModelDirData || agentDirData, selectedModel || stateModel),
      [backendModelDirData, agentDirData, selectedModel, stateModel],
    )
    const effectiveModel = modelCatalog.current

    const loadAll = useCallback(async (status = proposalFilter) => {
      try {
        const [stateRes, propRes, profRes] = await Promise.all([
          paRequest('/state'),
          paRequest(`/proposals?status=${encodeURIComponent(status)}`),
          paRequest('/profile').catch(() => ({ data: null })),
        ])
        setPaState(stateRes.data)
        setProposals(Array.isArray(propRes.data?.proposals) ? propRes.data.proposals : [])
        if (profRes?.data) setProfile(profRes.data)
        setUnavailable(false)
        publishPaSummary({ state: stateRes.data, ...(profRes?.data ? { profile: profRes.data } : {}), unavailable: false, loaded: true })
      } catch (error) {
        if (error?.status === 404 || !error?.status) {
          setUnavailable(true)
          publishPaSummary({ unavailable: true, loaded: true })
        } else {
          setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
      } finally {
        setLoading(false)
      }
    }, [proposalFilter])

    useEffect(() => {
      void loadAll(proposalFilter)
    }, [proposalFilter, loadAll])

    // Mount / bind the persistent PA session into the native DSH conversation host whenever active on the Chat tab.
    useEffect(() => {
      if (activeTab !== 'chat' || !nativeSessionTarget) return
      if (mountedSessionRef.current === nativeSessionTarget) return
      mountedSessionRef.current = nativeSessionTarget
      const uiWs = typeof ui === 'function' ? ui() : ui
      if (typeof uiWs?.openSession === 'function') {
        void Promise.resolve(uiWs.openSession(nativeSessionTarget)).catch(() => {
          mountedSessionRef.current = null
        })
      }
    }, [activeTab, nativeSessionTarget, ui])

    // Lightweight state poll when first message dispatched without session_id yet.
    useEffect(() => {
      if (!awaitingCursor || activePaSessionId) return
      let cancelled = false
      let attempts = 0
      let timer
      const poll = async () => {
        if (cancelled || attempts >= 20) {
          if (!cancelled) setAwaitingCursor(false)
          return
        }
        attempts++
        try {
          const { data } = await paRequest('/state')
          if (cancelled) return
          setPaState(data)
          publishPaSummary({ state: data, unavailable: false, loaded: true })
          if (resolvePaSessionId(data, null)) {
            setAwaitingCursor(false)
            return
          }
        } catch { /* ignore transient poll errors */ }
        if (!cancelled) timer = setTimeout(poll, 1500)
      }
      timer = setTimeout(poll, 1500)
      return () => { cancelled = true; clearTimeout(timer) }
    }, [awaitingCursor, activePaSessionId])

    const applyRuntimeUpdate = async ({ backendKey, model }) => {
      if (runtimeBusy) return
      const payload = buildPaRuntimeUpdateRequest({ backendKey, model })
      if (!payload.backend_key && !payload.model) return
      const prevBackend = selectedBackend
      const prevModel = selectedModel
      if (payload.backend_key) setSelectedBackend(payload.backend_key)
      if (payload.model) setSelectedModel(payload.model)
      else if (payload.backend_key && payload.backend_key !== effectiveBackend) setSelectedModel('')
      setRuntimeBusy(true)
      setNotice(null)
      try {
        const { data } = await paRequest('/runtime', {
          method: 'PUT',
          body: payload,
        })
        const nextBackend = typeof data?.backend_key === 'string' && data.backend_key.trim() ? data.backend_key.trim() : (payload.backend_key || effectiveBackend)
        const nextModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : (payload.model || '')
        const nextSessionId = normalizePaSessionId(data?.session_id)
        setSelectedBackend(nextBackend)
        setSelectedModel(nextModel)
        setPaState(prev => {
          const updated = {
            ...(prev ?? {}),
            pa_state: {
              ...(prev?.pa_state ?? {}),
              backend_key: nextBackend,
              model: nextModel,
              ...(nextSessionId ? { active_session_cursor: nextSessionId } : {}),
            },
          }
          publishPaSummary({ state: updated })
          return updated
        })
        if (nextSessionId) {
          setLastReceipt(prev => ({ ...(prev ?? {}), session_id: nextSessionId, session: null }))
          mountedSessionRef.current = null
        }
        if (data?.rotated && nextSessionId) {
          setNotice({ tone: 'info', text: kodeT('已切换至新 PA 会话，全部记忆档案已完整保留。') })
        } else {
          setNotice({ tone: 'info', text: kodeT('运行时配置已更新。') })
        }
      } catch (error) {
        setSelectedBackend(prevBackend)
        setSelectedModel(prevModel)
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRuntimeBusy(false)
      }
    }

    const sendFirstMessage = async (overrideText = null) => {
      const text = String(overrideText ?? draft).trim()
      if (!text || busy) return
      const clientMsgId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ctxProp = contextProposal
      if (overrideText === null) setDraft('')
      setBusy(true)
      setNotice(null)
      try {
        const { data } = await paRequest('/messages', {
          method: 'POST',
          body: buildPaMessageRequest({
            text,
            clientMsgId,
            contextProposalId: ctxProp?.id,
            targetDeviceId: targetDevice,
            backendKey: effectiveBackend || undefined,
            model: effectiveModel || undefined,
          }),
        })
        if (data?.session_id || data?.session) {
          setLastReceipt(data)
          mountedSessionRef.current = null
        }
        const resolvedId = resolvePaSessionId(paState, data)
        if (data?.status === 'queued_offline') {
          setNotice({ tone: 'warn', text: kodeT('当前主设备暂不可达，消息已进入离线队列，恢复在线后将自动派发。') })
        } else if (!resolvedId) {
          setAwaitingCursor(true)
        }
        setContextProposal(null)
        void loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const reviewProposal = async (proposal, action) => {
      if (busy) return
      setBusy(true)
      setNotice(null)
      try {
        const { data } = await paRequest(`/proposals/${encodeURIComponent(proposal.id)}/review`, {
          method: 'POST',
          body: paReviewPayload(action, proposal.version),
        })
        if (action === 'discuss_with_pa') {
          setContextProposal(data?.proposal ?? proposal)
          setActiveTab('chat')
          setNotice({ tone: 'info', text: kodeT('已载入提案上下文，你可以直接提问细节、风险影响或修改建议。') })
        } else {
          setNotice({ tone: 'info', text: kodeT('已提交处理决策。') })
        }
        await loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        if (error?.status === 409) await loadAll(proposalFilter)
      } finally {
        setBusy(false)
      }
    }

    const reviewLocalTask = async (task, action) => {
      if (busy) return
      if (action === 'discuss_with_pa') {
        setContextProposal(task)
        setActiveTab('chat')
        setNotice({ tone: 'info', text: kodeT('已载入提案上下文，你可以直接提问细节、风险影响或修改建议。') })
        return
      }
      if (typeof taskAct !== 'function' || typeof inboxReviewRequest !== 'function') return
      setBusy(true)
      setNotice(null)
      try {
        await taskAct(inboxReviewRequest(task, action))
        setNotice({ tone: 'info', text: kodeT('已提交处理决策。') })
        if (typeof refreshInboxBoard === 'function') await refreshInboxBoard()
      } catch (error) {
        setNotice({ tone: 'warn', text: /L3 requires/.test(error?.message || '')
          ? kodeT('放权需要已批准的低风险类别，且伙伴权限上限须允许编辑。')
          : paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const saveTasteSlot = async (slotKey, value) => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        const latest = profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildTasteSlotUpdate(latest, slotKey, value),
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('品位卡已保存。') })
        return true
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        if (error?.status === 409) {
          const fresh = await paRequest('/profile').catch(() => null)
          if (fresh?.data) { setProfile(fresh.data); publishPaSummary({ profile: fresh.data }) }
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const saveDodRules = async rules => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        const latest = profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildDodRulesUpdate(latest, rules),
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('验证规则已保存。') })
        return true
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        if (error?.status === 409) {
          const fresh = await paRequest('/profile').catch(() => null)
          if (fresh?.data) { setProfile(fresh.data); publishPaSummary({ profile: fresh.data }) }
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const deleteEpisode = async id => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        await paRequest(`/profile/episodes/${encodeURIComponent(id)}`, { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const clearEpisodes = async () => {
      setBusy(true)
      setMemoryNotice(null)
      try {
        await paRequest('/profile/episodes', { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
        setMemoryNotice({ tone: 'info', text: kodeT('蒸馏记录已清空。') })
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const devices = Array.isArray(paState?.devices) ? paState.devices : []
    const onlineCount = devices.filter(d => d.online).length
    const paProposalIds = new Set(proposals.map(row => row.id))
    const localInboxTasks = (typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : [])
      .filter(task => !paProposalIds.has(task.id))
    const totalPendingCount = paMergedPendingTotal(unavailable ? null : paState, localInboxTasks)
    const botNameFor = task => botsSnap?.data?.bots?.find(bot => bot.id === task.bot)?.name ?? task.bot ?? 'PA'

    return h('div', { className: 'kode-pa-page' },
      // Plan A Native Isomorphic Top Header Bar
      h('header', { className: 'kode-pa-topbar' },
        h('div', { className: 'kode-pa-topbar-left' },
          h('span', { className: 'kode-pa-brand' },
            paIcon(16),
            h('span', null, 'PA')),
          h('nav', { className: 'kode-pa-tabs', role: 'tablist', 'aria-label': kodeT('PA 视图') },
            ...PA_TABS.map(tab => h('button', {
              key: tab.id,
              type: 'button',
              role: 'tab',
              className: 'kode-pa-tab',
              'data-pa-tab': tab.id,
              'aria-selected': activeTab === tab.id,
              onClick: () => setActiveTab(tab.id),
            },
              kodeT(tab.label),
              tab.id === 'inbox' && totalPendingCount > 0 && h('span', { className: 'kode-pa-tab-count' }, totalPendingCount > 99 ? '99+' : totalPendingCount))))),

        h('div', { className: 'kode-pa-topbar-right' },
          h('div', { className: 'kode-pa-runtime-controls', 'aria-label': kodeT('运行时与模型设置') },
            h('label', { className: 'kode-pa-picker', title: effectiveBackend || kodeT('默认运行时') },
              h('span', { className: 'kode-pa-picker-label' }, kodeT('运行时')),
              h('select', {
                className: 'kode-pa-picker-select',
                'data-pa-runtime': 'backend',
                'aria-label': kodeT('切换运行时'),
                value: effectiveBackend,
                disabled: runtimeBusy || unavailable || (!backendCatalog.options.length && !effectiveBackend),
                onChange: event => void applyRuntimeUpdate({ backendKey: event.target.value }),
              },
                backendCatalog.options.length > 0
                  ? backendCatalog.options.map(item => h('option', { key: item.key, value: item.key }, item.label))
                  : h('option', { value: '' }, kodeT('默认运行时'))),
              h('span', { className: 'kode-pa-picker-chevron', 'aria-hidden': 'true' }, '▾')),
            h('label', { className: 'kode-pa-picker', title: effectiveModel || kodeT('默认模型') },
              h('span', { className: 'kode-pa-picker-label' }, kodeT('模型')),
              h('select', {
                className: 'kode-pa-picker-select',
                'data-pa-runtime': 'model',
                'aria-label': kodeT('切换模型'),
                value: effectiveModel,
                disabled: runtimeBusy || unavailable || (!modelCatalog.options.length && !effectiveModel),
                onChange: event => void applyRuntimeUpdate({ backendKey: effectiveBackend || undefined, model: event.target.value }),
              },
                modelCatalog.options.length > 0
                  ? modelCatalog.options.map(item => h('option', { key: item.id, value: item.id }, item.label))
                  : h('option', { value: '' }, kodeT('默认模型'))),
              h('span', { className: 'kode-pa-picker-chevron', 'aria-hidden': 'true' }, '▾'))),
          devices.length > 0 && h('span', { className: 'kode-pa-device-summary' }, kodeT('已连 {n} 台设备', { n: onlineCount || devices.length })))),

      notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'kode-pa-btn-txt', 'aria-label': kodeT('关闭提示'), onClick: () => setNotice(null) }, '×')),

      h('div', { className: 'kode-pa-body' },
        // Tab 1: Chat (100% Native DSH Conversation Reuse)
        activeTab === 'chat' && h('section', { className: 'kode-pa-chat-panel', role: 'tabpanel', 'aria-label': kodeT('对话') },
          contextProposal && h('div', { className: 'kode-pa-context-strip' },
            h('span', null, kodeT('已关联提案：{title}', { title: proposalDisplayTitle(contextProposal) })),
            h('div', { className: 'kode-pa-context-strip-actions' },
              nativeSessionTarget && h('button', {
                type: 'button',
                className: 'kode-pa-btn-accent',
                disabled: busy,
                onClick: () => void sendFirstMessage(kodeT('请结合这条提案帮我分析风险与执行方案：{title}', { title: proposalDisplayTitle(contextProposal) })),
              }, kodeT('带入对话')),
              h('button', {
                type: 'button',
                className: 'kode-pa-btn-txt',
                'aria-label': kodeT('移除提案关联'),
                onClick: () => setContextProposal(null),
              }, '×'))),

          unavailable
            ? h('div', { className: 'kode-pa-tab-scroll' },
                h('div', { className: 'kode-pa-tab-inner' },
                  h('div', { className: 'kode-pa-empty' },
                    h('h4', null, kodeT('PA 服务暂未就绪')),
                    h('p', null, kodeT('当前主机尚未启用 PA 接口，或服务正在启动中。你可以稍后重试。')),
                    h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => void loadAll(proposalFilter) }, kodeT('重新连接')))))
            : (nativeSessionTarget && nativeConversation
                ? h('div', { className: 'kode-pa-native-chat-host', 'data-pa-session-id': nativeSessionTarget },
                    h(nativeConversation, {}))
                : h('div', { className: 'kode-pa-welcome' },
                    h('div', { className: 'kode-pa-welcome-hero' },
                      h('div', { className: 'kode-pa-welcome-mark' }, paIcon(22)),
                      h('h2', { className: 'kode-pa-welcome-title' }, 'PA'),
                      h('p', { className: 'kode-pa-welcome-sub' },
                        loading
                          ? kodeT('正在同步状态…')
                          : awaitingCursor
                            ? kodeT('正在连接 PA 会话…')
                            : kodeT('已汇总 {devices} 台在线设备 · {pending} 项待拍板。发送首条消息将自动创建持久 PA 会话并切入原生对话。', { devices: onlineCount, pending: totalPendingCount })),
                      nativeSessionTarget && typeof openSession === 'function' && h('button', {
                        type: 'button',
                        className: 'kode-pa-btn-accent',
                        onClick: () => void openSession(nativeSessionTarget),
                      }, kodeT('打开承接会话'))),
                    h('div', { className: 'kode-pa-welcome-composer' },
                      h('textarea', {
                        className: 'kode-pa-textarea',
                        value: draft,
                        placeholder: kodeT('向 PA 下发任务、核对待拍板提案或跨设备协调…'),
                        onChange: event => setDraft(event.target.value),
                        onKeyDown: event => {
                          if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                            event.preventDefault()
                            void sendFirstMessage()
                          }
                        },
                      }),
                      h('div', { className: 'kode-pa-comp-bar' },
                        h('div', { className: 'kode-pa-comp-left' },
                          devices.length > 1 && h('select', {
                            className: 'kode-pa-select',
                            value: targetDevice,
                            'aria-label': kodeT('目标设备'),
                            onChange: event => setTargetDevice(event.target.value),
                          },
                            h('option', { value: '' }, kodeT('自动选择主设备')),
                            ...devices.map(d => h('option', { key: d.device_id, value: d.device_id }, d.device_id))),
                          h('span', null, kodeT('Enter 发送'))),
                        h('button', {
                          type: 'button',
                          className: 'kode-pa-send-btn',
                          'aria-label': kodeT('发送'),
                          disabled: busy || !draft.trim(),
                          onClick: () => void sendFirstMessage(),
                        }, '↑')))))),

        // Tab 2: Inbox (PA Proposals + Local Pending Proposals/Tasks)
        activeTab === 'inbox' && h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('收件箱') },
          h('div', { className: 'kode-pa-tab-inner' },
            h('div', { className: 'kode-pa-pane-head' },
              h('div', { className: 'kode-pa-pane-title' },
                kodeT('收件箱'),
                totalPendingCount > 0 && h('span', { className: 'kode-pa-tab-count' }, totalPendingCount)),
              h('div', { className: 'kode-pa-seg', role: 'group', 'aria-label': kodeT('提案筛选') },
                h('button', {
                  type: 'button',
                  className: 'kode-pa-seg-btn',
                  'aria-pressed': proposalFilter === 'pending',
                  onClick: () => setProposalFilter('pending'),
                }, kodeT('待拍板')),
                h('button', {
                  type: 'button',
                  className: 'kode-pa-seg-btn',
                  'aria-pressed': proposalFilter === 'all',
                  onClick: () => setProposalFilter('all'),
                }, kodeT('全部')))),

            (proposals.length > 0 || localInboxTasks.length > 0)
              ? h('div', { className: 'kode-pa-list' },
                  ...proposals.map(proposal => {
                    const isPending = proposal.status === 'pending'
                    const isDiscussing = contextProposal?.id === proposal.id
                    return h('article', {
                      key: `pa:${proposal.id}`,
                      className: `kode-pa-prop-card ${isDiscussing ? 'highlighted' : ''}`.trim(),
                    },
                      h('div', { className: 'kode-pa-prop-meta' },
                        h('span', { className: 'kode-pa-prop-src' },
                          h('span', { className: `kode-pa-dot ${isPending ? 'amber' : 'offline'}`.trim() }),
                          h('span', null, [proposal.target_device_id, proposal.category].filter(Boolean).join(' · ') || 'PA')),
                        h('span', null, isDiscussing ? kodeT('正在讨论') : paStatusText(proposal.status))),
                      h('div', { className: 'kode-pa-prop-title' }, proposalDisplayTitle(proposal)),
                      proposalDisplayDesc(proposal) && h('div', { className: 'kode-pa-prop-desc' }, proposalDisplayDesc(proposal)),
                      isPending && h('div', { className: 'kode-pa-prop-actions' },
                        h('div', { className: 'kode-pa-act-group' },
                          h('button', { type: 'button', className: 'kode-pa-btn-pri', disabled: busy, onClick: () => void reviewProposal(proposal, 'approve_once') }, kodeT('仅此一次')),
                          h('button', { type: 'button', className: 'kode-pa-btn-sec', disabled: busy, onClick: () => void reviewProposal(proposal, 'draft_worktree') }, kodeT('草稿试跑')),
                          h('button', { type: 'button', className: 'kode-pa-btn-accent', disabled: busy, onClick: () => void reviewProposal(proposal, 'discuss_with_pa') }, kodeT('跟 PA 聊聊'))),
                        h('div', { className: 'kode-pa-act-group' },
                          h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => void reviewProposal(proposal, 'trust_category_l3') }, kodeT('信任此类')),
                          h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => void reviewProposal(proposal, 'ignore_demote') }, kodeT('忽略降权')))))
                  }),
                  ...localInboxTasks.map(task => {
                    const localProposal = task.payload?.proposal
                    const approvalVerb = localProposal ? 'approve_once' : task.kind === 'plan' ? 'approve' : 'upsert'
                    const isDiscussing = contextProposal?.id === task.id
                    return h('article', {
                      key: `local:${task.id}`,
                      className: `kode-pa-prop-card ${isDiscussing ? 'highlighted' : ''}`.trim(),
                    },
                      h('div', { className: 'kode-pa-prop-meta' },
                        h('span', { className: 'kode-pa-prop-src' },
                          h('span', { className: 'kode-pa-dot accent' }),
                          h('span', null, [botNameFor(task), localProposal?.category || (task.kind === 'plan' ? kodeT('计划') : kodeT('待办'))].filter(Boolean).join(' · '))),
                        h('span', null, paFormatTime(task.updated) || kodeT('本地待处理'))),
                      h('div', { className: 'kode-pa-prop-title' }, task.title),
                      (localProposal?.impact || task.detail) && h('div', { className: 'kode-pa-prop-desc' }, localProposal?.impact || task.detail),
                      h('div', { className: 'kode-pa-prop-actions' },
                        h('div', { className: 'kode-pa-act-group' },
                          h('button', { type: 'button', className: 'kode-pa-btn-pri', disabled: busy, onClick: () => void reviewLocalTask(task, approvalVerb) }, kodeT('仅此一次')),
                          localProposal && h('button', { type: 'button', className: 'kode-pa-btn-sec', disabled: busy, onClick: () => void reviewLocalTask(task, 'draft_worktree') }, kodeT('草稿试跑')),
                          h('button', { type: 'button', className: 'kode-pa-btn-accent', disabled: busy, onClick: () => void reviewLocalTask(task, 'discuss_with_pa') }, kodeT('跟 PA 聊聊'))),
                        localProposal && h('div', { className: 'kode-pa-act-group' },
                          h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => void reviewLocalTask(task, 'trust_category_l3') }, kodeT('信任此类')),
                          h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => void reviewLocalTask(task, 'ignore_demote') }, kodeT('忽略降权')))))
                  }))
              : h('div', { className: 'kode-pa-empty' },
                  h('h4', null, proposalFilter === 'pending' ? kodeT('当前无待拍板提案') : kodeT('暂无提案记录')),
                  h('p', null, kodeT('当伙伴巡检发现需要确认的改动时，会按优先级汇入这里。'))))),

        // Tab 3: Partners (Cross-device Online Status & Partner Board)
        activeTab === 'partners' && h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('伙伴') },
          h('div', { className: 'kode-pa-tab-inner' },
            h('div', { className: 'kode-pa-pane-head' },
              h('div', { className: 'kode-pa-pane-title' },
                kodeT('伙伴看板'),
                h('span', { className: 'kode-pa-tab-count' }, devices.length))),
            devices.length > 0
              ? h('div', { className: 'kode-pa-list' },
                  ...devices.map(device => {
                    const tasks = Array.isArray(device.partner_tasks) ? device.partner_tasks : []
                    const workspaces = Array.isArray(device.workspaces) ? device.workspaces : []
                    return h('section', { key: device.device_id, className: 'kode-pa-board-card' },
                      h('div', { className: 'kode-pa-board-head' },
                        h('span', { className: 'kode-pa-dev-node' },
                          h('span', { className: `kode-pa-dot ${device.online ? '' : 'offline'}`.trim() }),
                          h('strong', null, device.device_id)),
                        h('span', { className: `kode-pa-dev-status ${device.online ? 'online' : ''}`.trim() }, device.online ? kodeT('在线') : kodeT('离线'))),
                      tasks.length > 0
                        ? h('div', { className: 'kode-pa-board-grid' },
                            ...tasks.map((task, idx) => h('div', { key: `${task.label}-${idx}`, className: 'kode-pa-task-tile' },
                              h('div', { className: 'kode-pa-task-name' }, task.label),
                              h('div', { className: 'kode-pa-task-sub' }, task.idle ? kodeT('空闲') : kodeT('运行中')))))
                        : h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无活跃伙伴任务')),
                      workspaces.length > 0 && h('div', { className: 'kode-pa-ws-list' },
                        ...workspaces.map((ws, idx) => h('span', { key: `${ws}-${idx}`, className: 'kode-pa-ws-chip', title: String(ws) }, String(ws)))))
                  }))
              : h('div', { className: 'kode-pa-empty' },
                  h('h4', null, kodeT('暂无在线设备')),
                  h('p', null, kodeT('设备上线后，将在此展示伙伴任务与工作区摘要。'))))),

        // Tab 4: Memory (Inline 8-slot Taste Profile, DoD Rules, Active Threads, Distilled Episodes)
        activeTab === 'memory' && h(PaMemoryPanel, {
          profile,
          busy,
          notice: memoryNotice,
          onSaveTaste: saveTasteSlot,
          onSaveDod: saveDodRules,
          onDeleteEpisode: deleteEpisode,
          onClearEpisodes: clearEpisodes,
        })))
  }

  // Ordinary session "Private Session" switch (panel section + header quick toggle).
  function useSessionPaPrivacy(sessionId) {
    const snap = usePaSummary({ includeProfile: true })
    const [busy, setBusy] = useState(false)
    const isPrivate = isSessionPaPrivate(snap.profile, sessionId)

    const toggle = useCallback(async () => {
      if (!sessionId || busy || snap.unavailable) return
      setBusy(true)
      const nextValue = !isPrivate
      try {
        const latest = snap.profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildPrivateScopeUpdate(latest, sessionId, nextValue),
        })
        publishPaSummary({ profile: data })
      } catch (error) {
        if (error?.status === 409) {
          try {
            const fresh = (await paRequest('/profile')).data
            const { data } = await paRequest('/profile', {
              method: 'PUT',
              body: buildPrivateScopeUpdate(fresh, sessionId, nextValue),
            })
            publishPaSummary({ profile: data })
          } catch { /* graceful degrade */ }
        }
      } finally {
        setBusy(false)
      }
    }, [sessionId, busy, snap.unavailable, snap.profile, isPrivate])

    return { isPrivate, busy, unavailable: snap.unavailable, toggle }
  }

  function SessionPaPrivacyAction({ sessionId, sessions }) {
    const { isPrivate, busy, unavailable, toggle } = useSessionPaPrivacy(sessionId)
    if (!sessionId || unavailable || (typeof catalogBlank === 'function' && catalogBlank(sessions, sessionId))) return null
    return h('button', {
      type: 'button',
      className: 'kode-pa-privacy-pill',
      'aria-pressed': isPrivate,
      disabled: busy,
      title: kodeT('开启后，本会话不参与 PA 蒸馏'),
      onClick: () => void toggle(),
    }, isPrivate ? kodeT('私密已开启') : kodeT('私密会话'))
  }

  function SessionPaPrivacySection({ sessionId }) {
    const { isPrivate, busy, unavailable, toggle } = useSessionPaPrivacy(sessionId)
    if (!sessionId || unavailable) return null
    return h(SessionPanelRow, {
      compact: true,
      icon: h(IconShieldOutlineMedium, { size: 16 }),
      label: kodeT('私密会话'),
      detail: h('button', {
        type: 'button',
        role: 'switch',
        className: 'kode-pa-switch',
        'aria-checked': isPrivate,
        'aria-label': kodeT('私密会话（不参与 PA 蒸馏）'),
        disabled: busy,
        onClick: event => { event.stopPropagation(); void toggle() },
      }),
      detailTitle: kodeT('开启后，本会话不参与 PA 蒸馏'),
      onClick: () => void toggle(),
      actionLabel: kodeT('切换私密会话'),
    })
  }
