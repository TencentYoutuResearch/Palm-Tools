  // PA Cockpit & Cognitive Profile (Scheme A — AffectUI).
  const PA_API_BASE = '/api/kode/pa'

  const PA_TASTE_SLOT_META = [
    { key: 'ui_visual', label: '视觉审美', placeholder: '例如：克制色彩、玻璃浮层、拒绝杂乱彩色胶囊' },
    { key: 'layout_alignment', label: '布局对齐', placeholder: '例如：侧栏像素对齐、发丝线分层、无溢出' },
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
    --pa-canvas: #F5F6F8;
    --pa-sidebar: #FAFAFB;
    --pa-surface: #FFFFFF;
    --pa-subtle: #F2F4F7;
    --pa-subtle-hover: #E9ECF2;
    --pa-glass: rgba(255, 255, 255, 0.78);
    --pa-glass-strong: rgba(255, 255, 255, 0.90);
    --pa-ink: #111318;
    --pa-ink-2: #343A46;
    --pa-muted: #667085;
    --pa-faint: #98A2B3;
    --pa-border: rgba(17, 19, 24, 0.08);
    --pa-border-strong: rgba(17, 19, 24, 0.14);
    --pa-divider: rgba(17, 19, 24, 0.06);
    --pa-primary: #14171F;
    --pa-on-primary: #FFFFFF;
    --pa-accent: #3B66F5;
    --pa-accent-ink: #FFFFFF;
    --pa-accent-soft: rgba(59, 102, 245, 0.09);
    --pa-accent-border: rgba(59, 102, 245, 0.22);
    --pa-accent-glow: rgba(59, 102, 245, 0.35);
    --pa-dot-online: #3B66F5;
    --pa-dot-amber: #C27803;
    --pa-dot-neutral: #98A2B3;
    --pa-card-shadow: 0 1px 2px rgba(16, 24, 40, 0.04);
    --pa-drawer-shadow: -14px 0 36px rgba(15, 23, 42, 0.12);
    --pa-font: "Inter", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "Hiragino Sans GB", sans-serif;
    --pa-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
  }

  body[data-ds-dark-theme] {
    --pa-canvas: #0B0D11;
    --pa-sidebar: #101318;
    --pa-surface: #161920;
    --pa-subtle: #1C2029;
    --pa-subtle-hover: #242936;
    --pa-glass: rgba(22, 25, 32, 0.78);
    --pa-glass-strong: rgba(24, 28, 37, 0.92);
    --pa-ink: #F2F4F8;
    --pa-ink-2: #CFD5E2;
    --pa-muted: #8E97A8;
    --pa-faint: #5F687A;
    --pa-border: rgba(255, 255, 255, 0.08);
    --pa-border-strong: rgba(255, 255, 255, 0.15);
    --pa-divider: rgba(255, 255, 255, 0.06);
    --pa-primary: #F2F4F8;
    --pa-on-primary: #0E1117;
    --pa-accent: #8AB4F8;
    --pa-accent-ink: #0A1633;
    --pa-accent-soft: rgba(138, 180, 248, 0.13);
    --pa-accent-border: rgba(138, 180, 248, 0.28);
    --pa-accent-glow: rgba(138, 180, 248, 0.42);
    --pa-dot-online: #8AB4F8;
    --pa-dot-amber: #F5B942;
    --pa-dot-neutral: #6B7280;
    --pa-card-shadow: 0 1px 2px rgba(0, 0, 0, 0.30);
    --pa-drawer-shadow: -16px 0 42px rgba(0, 0, 0, 0.48);
  }

  .kode-pa-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 6px;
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
    background: var(--pa-canvas);
    color: var(--pa-ink);
    font-family: var(--pa-font);
    font-size: 13px;
    line-height: 1.45;
    overflow: hidden;
  }
  .kode-pa-page *, .kode-pa-privacy-pill * { box-sizing: border-box; }
  .kode-pa-page button, .kode-pa-page input, .kode-pa-page textarea, .kode-pa-page select {
    font-family: inherit;
  }

  /* Compact top device strip */
  .kode-pa-strip {
    flex: none;
    min-height: 46px;
    padding: 6px 18px;
    border-bottom: 1px solid var(--pa-divider);
    background: var(--pa-glass);
    backdrop-filter: blur(18px) saturate(160%);
    -webkit-backdrop-filter: blur(18px) saturate(160%);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .kode-pa-strip-left {
    display: flex;
    align-items: center;
    gap: 12px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .kode-pa-title-group {
    display: inline-flex;
    align-items: center;
    gap: 8px;
  }
  .kode-pa-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 650;
    letter-spacing: -0.015em;
    color: var(--pa-ink);
  }
  .kode-pa-vsep {
    width: 1px;
    height: 13px;
    background: var(--pa-border-strong);
    flex: none;
  }
  .kode-pa-dev-node {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    color: var(--pa-ink-2);
    white-space: nowrap;
  }
  .kode-pa-dev-status { color: var(--pa-muted); font-size: 11.5px; }
  .kode-pa-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--pa-dot-online);
    box-shadow: 0 0 7px var(--pa-accent-glow);
    flex: none;
  }
  .kode-pa-dot.amber { background: var(--pa-dot-amber); box-shadow: none; }
  .kode-pa-dot.offline { background: var(--pa-dot-neutral); box-shadow: none; }

  .kode-pa-strip-right {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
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
    color: var(--pa-muted);
    padding: 4px 10px;
    border-radius: 6px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .kode-pa-seg-btn:hover { color: var(--pa-ink); }
  .kode-pa-seg-btn[aria-pressed="true"] {
    background: var(--pa-surface);
    color: var(--pa-ink);
    font-weight: 600;
    box-shadow: var(--pa-card-shadow);
  }
  .kode-pa-ghost-btn {
    padding: 5px 10px;
    border-radius: 8px;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
  }
  .kode-pa-ghost-btn:hover {
    background: var(--pa-subtle);
    color: var(--pa-ink);
  }
  .kode-pa-ghost-btn[aria-expanded="true"] {
    background: var(--pa-accent-soft);
    border-color: var(--pa-accent-border);
    color: var(--pa-accent);
  }

  .kode-pa-notice {
    flex: none;
    margin: 10px 18px 0;
    padding: 8px 12px;
    border-radius: 9px;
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
  }

  /* Split cockpit */
  .kode-pa-split {
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-columns: minmax(0, 1.08fr) minmax(300px, 0.92fr);
  }
  .kode-pa-chat-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    border-right: 1px solid var(--pa-divider);
    padding: 16px 18px 14px;
    gap: 12px;
    background: var(--pa-canvas);
  }
  .kode-pa-right-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    padding: 14px 16px;
    gap: 12px;
    background: var(--pa-sidebar);
    overflow-y: auto;
  }

  /* Conversation stream */
  .kode-pa-stream {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding-right: 2px;
  }
  .kode-pa-msg-pa {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kode-pa-msg-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-msg-head strong {
    color: var(--pa-ink);
    font-weight: 600;
  }
  .kode-pa-msg-body {
    font-size: 12.5px;
    color: var(--pa-ink-2);
    line-height: 1.55;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .kode-pa-msg-user {
    align-self: flex-end;
    max-width: 86%;
    padding: 9px 13px;
    border-radius: 12px 12px 4px 12px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    color: var(--pa-ink);
    font-size: 12.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .kode-pa-evidence-quote {
    padding: 9px 11px;
    border-radius: 10px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    border-left: 2.5px solid var(--pa-accent);
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .kode-pa-eq-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-eq-title { font-size: 12px; font-weight: 600; color: var(--pa-ink); }
  .kode-pa-eq-meta { font-family: var(--pa-mono); font-size: 10.5px; color: var(--pa-muted); overflow-wrap: anywhere; }
  .kode-pa-session-link {
    align-self: flex-start;
    margin-top: 2px;
    padding: 4px 9px;
    border-radius: 7px;
    border: 1px solid var(--pa-accent-border);
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 11.5px;
    font-weight: 550;
    cursor: pointer;
  }
  .kode-pa-session-link:hover { filter: brightness(0.96); }

  /* Composer */
  .kode-pa-composer {
    flex: none;
    padding: 10px 12px;
    border-radius: 12px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border-strong);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kode-pa-context-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border-radius: 7px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--pa-accent);
    font-size: 11.5px;
  }
  .kode-pa-context-clear {
    border: 0;
    background: transparent;
    color: inherit;
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 3px;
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
    font-size: 12.5px;
    line-height: 1.5;
  }
  .kode-pa-textarea::placeholder { color: var(--pa-faint); }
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
  }
  .kode-pa-select {
    border: 1px solid var(--pa-border);
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    border-radius: 6px;
    padding: 2px 7px;
    font-size: 11px;
    outline: none;
  }
  .kode-pa-send-btn {
    width: 26px;
    height: 26px;
    border-radius: 7px;
    border: 0;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    font-size: 13px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
  }
  .kode-pa-send-btn:disabled { opacity: 0.4; cursor: default; }

  /* Right Pane: Inbox & Partner Board */
  .kode-pa-pane-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .kode-pa-pane-title {
    font-size: 12.5px;
    font-weight: 650;
    color: var(--pa-ink);
    display: inline-flex;
    align-items: center;
    gap: 7px;
  }
  .kode-pa-count-pill {
    min-width: 19px;
    height: 19px;
    padding: 0 6px;
    border-radius: 999px;
    background: var(--pa-subtle-hover);
    color: var(--pa-ink-2);
    font-size: 11px;
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .kode-pa-list {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-prop-card {
    padding: 12px 13px;
    border-radius: 11px;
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
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-prop-src { display: inline-flex; align-items: center; gap: 6px; min-width: 0; }
  .kode-pa-prop-title { font-size: 13px; font-weight: 600; color: var(--pa-ink); line-height: 1.35; overflow-wrap: anywhere; }
  .kode-pa-prop-desc { font-size: 11.5px; color: var(--pa-muted); line-height: 1.45; overflow-wrap: anywhere; }
  .kode-pa-prop-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding-top: 6px;
    border-top: 1px solid var(--pa-divider);
    flex-wrap: wrap;
  }
  .kode-pa-act-group { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
  .kode-pa-btn-pri {
    padding: 4px 10px;
    border-radius: 7px;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
    font-size: 11.5px;
    font-weight: 600;
    border: 0;
    cursor: pointer;
  }
  .kode-pa-btn-sec {
    padding: 4px 9px;
    border-radius: 7px;
    background: var(--pa-subtle);
    color: var(--pa-ink-2);
    font-size: 11.5px;
    font-weight: 500;
    border: 1px solid var(--pa-border);
    cursor: pointer;
  }
  .kode-pa-btn-accent {
    padding: 4px 9px;
    border-radius: 7px;
    background: var(--pa-accent-soft);
    color: var(--pa-accent);
    font-size: 11.5px;
    font-weight: 600;
    border: 1px solid var(--pa-accent-border);
    cursor: pointer;
  }
  .kode-pa-btn-txt {
    padding: 3px 5px;
    font-size: 11px;
    color: var(--pa-muted);
    background: transparent;
    border: 0;
    cursor: pointer;
  }
  .kode-pa-btn-txt:hover { color: var(--pa-ink); }
  .kode-pa-prop-actions button:disabled { opacity: 0.45; cursor: default; }

  /* Partner Board */
  .kode-pa-board-card {
    padding: 11px 12px;
    border-radius: 11px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    box-shadow: var(--pa-card-shadow);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .kode-pa-board-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .kode-pa-board-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
    gap: 7px;
  }
  .kode-pa-task-tile {
    padding: 8px 9px;
    border-radius: 8px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-divider);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kode-pa-task-name {
    font-size: 12px;
    font-weight: 600;
    color: var(--pa-ink);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .kode-pa-task-sub {
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-ws-list {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .kode-pa-ws-chip {
    padding: 2px 7px;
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

  /* Empty / Degraded State */
  .kode-pa-empty {
    padding: 28px 18px;
    text-align: center;
    border-radius: 11px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    color: var(--pa-muted);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
  }
  .kode-pa-empty h4 {
    margin: 0;
    font-size: 13px;
    font-weight: 600;
    color: var(--pa-ink);
  }
  .kode-pa-empty p {
    margin: 0;
    font-size: 11.5px;
    color: var(--pa-muted);
    max-width: 300px;
  }

  /* Cognitive Profile Glass Drawer */
  .kode-pa-drawer-backdrop {
    position: absolute;
    inset: 0;
    background: rgba(15, 23, 42, 0.18);
    backdrop-filter: blur(2px);
    -webkit-backdrop-filter: blur(2px);
    z-index: 20;
    display: flex;
    justify-content: flex-end;
  }
  .kode-pa-drawer {
    width: min(500px, 100%);
    height: 100%;
    background: var(--pa-glass-strong);
    backdrop-filter: blur(26px) saturate(165%);
    -webkit-backdrop-filter: blur(26px) saturate(165%);
    border-left: 1px solid var(--pa-border-strong);
    box-shadow: var(--pa-drawer-shadow);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .kode-pa-drawer-head {
    flex: none;
    padding: 14px 18px;
    border-bottom: 1px solid var(--pa-divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .kode-pa-drawer-title { font-size: 14px; font-weight: 700; color: var(--pa-ink); margin: 0; }
  .kode-pa-drawer-sub { font-size: 11.5px; color: var(--pa-muted); margin-top: 2px; }
  .kode-pa-drawer-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 16px 18px 24px;
    display: flex;
    flex-direction: column;
    gap: 16px;
  }
  .kode-pa-sec { display: flex; flex-direction: column; gap: 8px; }
  .kode-pa-sec-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    font-weight: 650;
    color: var(--pa-ink-2);
  }
  .kode-pa-sec-act {
    border: 0;
    background: transparent;
    color: var(--pa-accent);
    font-size: 11px;
    font-weight: 550;
    cursor: pointer;
    padding: 0;
  }
  .kode-pa-taste-grid {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 7px;
  }
  .kode-pa-taste-slot {
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .kode-pa-ts-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .kode-pa-ts-label { font-size: 10.5px; font-weight: 600; color: var(--pa-muted); }
  .kode-pa-ts-val { font-size: 11.5px; font-weight: 500; color: var(--pa-ink); line-height: 1.4; overflow-wrap: anywhere; }
  .kode-pa-ts-empty { font-size: 11px; color: var(--pa-faint); }
  .kode-pa-inline-input {
    width: 100%;
    padding: 5px 7px;
    border-radius: 6px;
    border: 1px solid var(--pa-border-strong);
    background: var(--pa-canvas);
    color: var(--pa-ink);
    font-size: 11.5px;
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
    border-radius: 10px;
    background: var(--pa-surface);
    border: 1px solid var(--pa-border);
    overflow: hidden;
  }
  .kode-pa-list-row {
    padding: 9px 11px;
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    border-bottom: 1px solid var(--pa-divider);
  }
  .kode-pa-list-row:last-child { border-bottom: 0; }
  .kode-pa-lr-main { min-width: 0; flex: 1; }
  .kode-pa-lr-title { font-size: 12px; font-weight: 550; color: var(--pa-ink); display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
  .kode-pa-lr-sub { font-size: 11px; color: var(--pa-muted); margin-top: 2px; overflow-wrap: anywhere; }
  .kode-pa-lr-right {
    flex: none;
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--pa-faint);
  }
  .kode-pa-del-btn {
    padding: 2px 7px;
    height: 22px;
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
    padding: 9px 11px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    background: var(--pa-subtle);
    border-bottom: 1px solid var(--pa-divider);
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

  @media (max-width: 860px) {
    .kode-pa-split { grid-template-columns: minmax(0, 1fr); }
    .kode-pa-chat-pane { border-right: 0; border-bottom: 1px solid var(--pa-divider); }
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
    return p?.title || p?.proposal?.title || p?.summary || proposal?.category || proposal?.id || ''
  }

  function proposalDisplayDesc(proposal) {
    const p = proposal?.payload
    return p?.impact || p?.proposal?.impact || p?.description || proposal?.evidence || ''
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

  function paIcon(size = sidebarIconSize) {
    return navIcon(size,
      h('circle', { cx: 12, cy: 12, r: 8.5 }),
      h('path', { d: 'M12 7.5v4.5l3 2' }))
  }
  function PaNavIcon({ size = sidebarIconSize } = {}) { return paIcon(size) }

  function PaPendingBadge() {
    const snap = usePaSummary()
    if (snap.unavailable || !snap.state) return null
    const count = paPendingTotal(snap.state)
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
    }
    return kodeT(map[status] ?? status ?? '待拍板')
  }

  function PaMemoryDrawer({ open, profile, busy, notice, onClose, onSaveTaste, onSaveDod, onDeleteEpisode, onClearEpisodes }) {
    const [editingSlot, setEditingSlot] = useState(null)
    const [slotDraft, setSlotDraft] = useState('')
    const [addingDod, setAddingDod] = useState(false)
    const [editingDodId, setEditingDodId] = useState(null)
    const [dodTaskType, setDodTaskType] = useState('')
    const [dodRuleText, setDodRuleText] = useState('')

    useEffect(() => {
      if (!open) return
      const onKey = event => { if (event.key === 'Escape') onClose() }
      window.addEventListener('keydown', onKey)
      return () => window.removeEventListener('keydown', onKey)
    }, [open, onClose])

    if (!open) return null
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

    return h('div', {
      className: 'kode-pa-drawer-backdrop',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': kodeT('记忆档案'),
      onClick: event => { if (event.target === event.currentTarget) onClose() },
    },
      h('aside', { className: 'kode-pa-drawer' },
        h('header', { className: 'kode-pa-drawer-head' },
          h('div', null,
            h('h3', { className: 'kode-pa-drawer-title' }, kodeT('记忆档案')),
            h('div', { className: 'kode-pa-drawer-sub' }, kodeT('品位卡、验证规则与近期蒸馏记录，每条均可编辑或删除'))),
          h('button', { type: 'button', className: 'kode-pa-ghost-btn', onClick: onClose }, kodeT('收起'))),
        notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
          h('span', null, notice.text)),
        h('div', { className: 'kode-pa-drawer-body' },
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
                        h('span', { className: 'kode-pa-dot' }),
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
                    h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无蒸馏记录。'))))))))
  }

  function KodePaPage({ openSession }) {
    const [paState, setPaState] = useState(null)
    const [proposals, setProposals] = useState([])
    const [profile, setProfile] = useState(null)
    const [proposalFilter, setProposalFilter] = useState('pending')
    const [rightTab, setRightTab] = useState('inbox')
    const [drawerOpen, setDrawerOpen] = useState(false)
    const [loading, setLoading] = useState(true)
    const [unavailable, setUnavailable] = useState(false)
    const [busy, setBusy] = useState(false)
    const [notice, setNotice] = useState(null)
    const [drawerNotice, setDrawerNotice] = useState(null)
    const [draft, setDraft] = useState('')
    const [targetDevice, setTargetDevice] = useState('')
    const [contextProposal, setContextProposal] = useState(null)
    const [messages, setMessages] = useState([])
    const streamRef = useRef(null)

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

    const sendMessage = async () => {
      const text = draft.trim()
      if (!text || busy) return
      const clientMsgId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ctxProp = contextProposal
      setDraft('')
      setBusy(true)
      setNotice(null)
      setMessages(prev => [...prev, { id: clientMsgId, role: 'user', text, proposal: ctxProp, time: Date.now() }])
      try {
        const { data } = await paRequest('/messages', {
          method: 'POST',
          body: {
            text,
            client_msg_id: clientMsgId,
            ...(ctxProp?.id ? { context_proposal_id: ctxProp.id } : {}),
            ...(targetDevice ? { target_device_id: targetDevice } : {}),
          },
        })
        setMessages(prev => [...prev, {
          id: data.message_id || `${clientMsgId}-reply`,
          role: 'pa',
          status: data.status,
          primaryDevice: data.primary_device_id,
          session: data.session ?? null,
          proposal: ctxProp,
          text: data.status === 'dispatched'
            ? kodeT('已派发至 {device} 处理。', { device: data.primary_device_id || kodeT('当前设备') })
            : kodeT('当前主设备暂不可达，消息已进入离线队列，恢复在线后将自动派发。'),
          time: Date.now(),
        }])
        setContextProposal(null)
        void loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const checkQueuedMessage = async messageId => {
      try {
        const { data } = await paRequest(`/messages/${encodeURIComponent(messageId)}`)
        setMessages(prev => prev.map(row => row.id === messageId
          ? {
              ...row,
              status: data.status,
              session: data.session ?? row.session,
              text: data.status === 'dispatched'
                ? kodeT('消息已派发完成，可打开会话查看详情。')
                : row.text,
            }
          : row))
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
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
          setMessages(prev => [...prev, {
            id: data?.discuss_message_id || `discuss-${Date.now()}`,
            role: 'pa',
            proposal: data?.proposal ?? proposal,
            text: kodeT('已载入提案上下文，你可以直接提问细节、风险影响或修改建议。'),
            time: Date.now(),
          }])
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

    const saveTasteSlot = async (slotKey, value) => {
      setBusy(true)
      setDrawerNotice(null)
      try {
        const latest = profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildTasteSlotUpdate(latest, slotKey, value),
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setDrawerNotice({ tone: 'info', text: kodeT('品位卡已保存。') })
        return true
      } catch (error) {
        setDrawerNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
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
      setDrawerNotice(null)
      try {
        const latest = profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildDodRulesUpdate(latest, rules),
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setDrawerNotice({ tone: 'info', text: kodeT('验证规则已保存。') })
        return true
      } catch (error) {
        setDrawerNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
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
      setDrawerNotice(null)
      try {
        await paRequest(`/profile/episodes/${encodeURIComponent(id)}`, { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
      } catch (error) {
        setDrawerNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const clearEpisodes = async () => {
      setBusy(true)
      setDrawerNotice(null)
      try {
        await paRequest('/profile/episodes', { method: 'DELETE' })
        const fresh = await paRequest('/profile')
        setProfile(fresh.data)
        publishPaSummary({ profile: fresh.data })
        setDrawerNotice({ tone: 'info', text: kodeT('蒸馏记录已清空。') })
      } catch (error) {
        setDrawerNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const devices = Array.isArray(paState?.devices) ? paState.devices : []
    const onlineCount = devices.filter(d => d.online).length
    const pendingCount = paPendingTotal(paState)

    return h('div', { className: 'kode-pa-page' },
      // Top Device & Control Strip
      h('header', { className: 'kode-pa-strip' },
        h('div', { className: 'kode-pa-strip-left' },
          h('div', { className: 'kode-pa-title-group' },
            paIcon(16),
            h('h2', { className: 'kode-pa-title' }, kodeT('PA 驾驶舱'))),
          devices.length > 0 && h('span', { className: 'kode-pa-vsep', 'aria-hidden': 'true' }),
          ...devices.map(device => h('span', { key: device.device_id, className: 'kode-pa-dev-node' },
            h('span', { className: `kode-pa-dot ${device.online ? '' : 'offline'}`.trim() }),
            h('span', null, device.device_id),
            h('span', { className: 'kode-pa-dev-status' }, device.online ? kodeT('在线') : kodeT('离线'))))),
        h('div', { className: 'kode-pa-strip-right' },
          h('div', { className: 'kode-pa-seg', role: 'group', 'aria-label': kodeT('视图切换') },
            h('button', {
              type: 'button',
              className: 'kode-pa-seg-btn',
              'aria-pressed': rightTab === 'inbox',
              onClick: () => setRightTab('inbox'),
            }, kodeT('收件箱'), pendingCount > 0 && h('span', { className: 'kode-pa-count-pill' }, pendingCount)),
            h('button', {
              type: 'button',
              className: 'kode-pa-seg-btn',
              'aria-pressed': rightTab === 'partners',
              onClick: () => setRightTab('partners'),
            }, kodeT('伙伴看板'))),
          h('button', {
            type: 'button',
            className: 'kode-pa-ghost-btn',
            'aria-expanded': drawerOpen,
            onClick: () => { setDrawerNotice(null); setDrawerOpen(v => !v) },
          }, kodeT('记忆档案')))),

      notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'kode-pa-btn-txt', onClick: () => setNotice(null) }, '×')),

      unavailable
        ? h('div', { className: 'kode-pa-chat-pane', style: { borderRight: 0, justifyContent: 'center', alignItems: 'center' } },
            h('div', { className: 'kode-pa-empty' },
              h('h4', null, kodeT('PA 服务暂未就绪')),
              h('p', null, kodeT('当前主机尚未启用 PA 接口，或服务正在启动中。你可以稍后重试。')),
              h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => void loadAll(proposalFilter) }, kodeT('重新连接'))))
        : h('div', { className: 'kode-pa-split' },
            // Left: PA Conversation
            h('section', { className: 'kode-pa-chat-pane', 'aria-label': kodeT('PA 对话') },
              h('div', { className: 'kode-pa-stream', ref: streamRef },
                h('div', { className: 'kode-pa-msg-pa' },
                  h('div', { className: 'kode-pa-msg-head' },
                    h('strong', null, 'PA'),
                    h('span', null, loading
                      ? kodeT('正在同步状态…')
                      : kodeT('已汇总 {devices} 台在线设备 · {pending} 项待拍板', { devices: onlineCount, pending: pendingCount }))),
                  h('div', { className: 'kode-pa-msg-body' },
                    pendingCount > 0
                      ? kodeT('右侧收件箱已整理好当前待拍板事项。你可以直接批复，或点击「跟 PA 聊聊」把提案上下文带入这里核对细节。')
                      : kodeT('目前没有待拍板事项。你可以直接在这里向 PA 下发任务、跨设备协调，或打开右上角「记忆档案」调整品位卡与验证规则。'))),
                ...messages.map(msg => msg.role === 'user'
                  ? h('div', { key: msg.id, className: 'kode-pa-msg-user' }, msg.text)
                  : h('div', { key: msg.id, className: 'kode-pa-msg-pa' },
                      h('div', { className: 'kode-pa-msg-head' },
                        h('strong', null, 'PA'),
                        msg.status && h('span', null, msg.status === 'dispatched' ? kodeT('已派发') : kodeT('离线排队')),
                        msg.primaryDevice && h('span', null, msg.primaryDevice)),
                      msg.proposal && h('div', { className: 'kode-pa-evidence-quote' },
                        h('div', { className: 'kode-pa-eq-top' },
                          h('span', null, `${kodeT('引用提案')} · ${msg.proposal.target_device_id || msg.proposal.category || ''}`),
                          h('span', null, paStatusText(msg.proposal.status))),
                        h('div', { className: 'kode-pa-eq-title' }, proposalDisplayTitle(msg.proposal)),
                        msg.proposal.evidence && h('div', { className: 'kode-pa-eq-meta' }, msg.proposal.evidence)),
                      h('div', { className: 'kode-pa-msg-body' }, msg.text),
                      msg.session && typeof openSession === 'function' && h('button', {
                        type: 'button',
                        className: 'kode-pa-session-link',
                        onClick: () => void openSession(msg.session.session_id || msg.session.id),
                      }, kodeT('打开承接会话')),
                      msg.status === 'queued_offline' && h('button', {
                        type: 'button',
                        className: 'kode-pa-btn-txt',
                        style: { alignSelf: 'flex-start' },
                        onClick: () => void checkQueuedMessage(msg.id),
                      }, kodeT('刷新派发状态'))))),

              // Composer
              h('div', { className: 'kode-pa-composer' },
                contextProposal && h('div', { className: 'kode-pa-context-bar' },
                  h('span', null, kodeT('已关联提案：{title}', { title: proposalDisplayTitle(contextProposal) })),
                  h('button', {
                    type: 'button',
                    className: 'kode-pa-context-clear',
                    'aria-label': kodeT('移除提案关联'),
                    onClick: () => setContextProposal(null),
                  }, '×')),
                h('textarea', {
                  className: 'kode-pa-textarea',
                  value: draft,
                  placeholder: kodeT('和 PA 讨论提案、分派任务，或调整记忆档案…'),
                  onChange: event => setDraft(event.target.value),
                  onKeyDown: event => {
                    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                      event.preventDefault()
                      void sendMessage()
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
                    h('span', null, kodeT('Enter 发送 · Shift+Enter 换行'))),
                  h('button', {
                    type: 'button',
                    className: 'kode-pa-send-btn',
                    'aria-label': kodeT('发送'),
                    disabled: busy || !draft.trim(),
                    onClick: () => void sendMessage(),
                  }, '↑')))),

            // Right: Inbox or Partner Board
            h('aside', { className: 'kode-pa-right-pane', 'aria-label': rightTab === 'inbox' ? kodeT('收件箱') : kodeT('伙伴看板') },
              rightTab === 'inbox'
                ? h(React.Fragment, null,
                    h('div', { className: 'kode-pa-pane-head' },
                      h('div', { className: 'kode-pa-pane-title' },
                        kodeT('收件箱'),
                        h('span', { className: 'kode-pa-count-pill' }, proposals.length)),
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
                    proposals.length > 0
                      ? h('div', { className: 'kode-pa-list' },
                          ...proposals.map(proposal => {
                            const isPending = proposal.status === 'pending'
                            const isDiscussing = contextProposal?.id === proposal.id
                            return h('article', {
                              key: proposal.id,
                              className: `kode-pa-prop-card ${isDiscussing ? 'highlighted' : ''}`.trim(),
                            },
                              h('div', { className: 'kode-pa-prop-meta' },
                                h('span', { className: 'kode-pa-prop-src' },
                                  h('span', { className: `kode-pa-dot ${isPending ? '' : 'offline'}`.trim() }),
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
                          }))
                      : h('div', { className: 'kode-pa-empty' },
                          h('h4', null, proposalFilter === 'pending' ? kodeT('当前无待拍板提案') : kodeT('暂无提案记录')),
                          h('p', null, kodeT('当伙伴巡检发现需要确认的改动时，会按优先级汇入这里。'))))
                : h(React.Fragment, null,
                    h('div', { className: 'kode-pa-pane-head' },
                      h('div', { className: 'kode-pa-pane-title' },
                        kodeT('伙伴看板'),
                        h('span', { className: 'kode-pa-count-pill' }, devices.length))),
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
                                h('span', { className: 'kode-pa-dev-status' }, device.online ? kodeT('在线') : kodeT('离线'))),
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
                          h('p', null, kodeT('设备上线后，将在此展示伙伴任务与工作区摘要。')))))),

      h(PaMemoryDrawer, {
        open: drawerOpen,
        profile,
        busy,
        notice: drawerNotice,
        onClose: () => setDrawerOpen(false),
        onSaveTaste: saveTasteSlot,
        onSaveDod: saveDodRules,
        onDeleteEpisode: deleteEpisode,
        onClearEpisodes: clearEpisodes,
      }))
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
