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

  const PA_QUICK_SUGGESTIONS = [
    {
      id: 'partners',
      title: '调度伙伴同步各项目进展',
      subtitle: '跨设备联络伙伴，汇总活跃任务与阻塞',
      prompt: '帮我调度各设备上的伙伴，同步当前各项目的最新进展与待解决阻塞。',
    },
    {
      id: 'inbox',
      title: '汇总待拍板与团队进化提案',
      subtitle: '梳理高优先级改动与伙伴能力进化建议',
      prompt: '帮我汇总当前所有待拍板提案与团队进化建议，按优先级列出风险评估和推荐动作。',
    },
    {
      id: 'memory',
      title: '核对记忆与品位偏好',
      subtitle: '回顾 8 槽位品位卡、验证规则与蒸馏记录',
      prompt: '帮我回顾当前的品位卡配置、验证规则与近期蒸馏记录，看看是否有需要补充或更新的偏好。',
    },
  ]

  const PA_EVOLUTION_CATEGORY_LABELS = {
    evolve_partner_memory: '伙伴记忆进化',
    tune_partner_config: '伙伴配置调优',
    create_partner: '新建伙伴提案',
  }

  const PA_STYLES = `
  :root {
    --pa-canvas: var(--dsw-alias-bg-canvas, #FFFFFF);
    --pa-sidebar: var(--dsw-alias-bg-sidebar, #F9FAFB);
    --pa-surface: var(--dsw-alias-bg-surface, #FFFFFF);
    --pa-subtle: var(--dsw-alias-bg-surface-l2, #F5F6F8);
    --pa-subtle-hover: #ECEFF4;
    --pa-user-bubble: #EEF3FC;
    --pa-user-bubble-border: rgba(65, 118, 230, 0.14);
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
    --pa-composer-shadow: 0 2px 12px rgba(15, 23, 42, 0.05), 0 0 0 1px rgba(15, 17, 21, 0.10);
    --pa-composer-focus: 0 4px 18px rgba(65, 118, 230, 0.10), 0 0 0 1.5px rgba(65, 118, 230, 0.34);
    --pa-popover-shadow: 0 10px 28px rgba(15, 23, 42, 0.12), 0 0 0 1px rgba(15, 17, 21, 0.08);
    --pa-font: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    --pa-mono: "SF Mono", "JetBrains Mono", ui-monospace, Menlo, Monaco, Consolas, monospace;
  }

  body[data-ds-dark-theme] {
    --pa-canvas: var(--dsw-alias-bg-canvas, #151517);
    --pa-sidebar: var(--dsw-alias-bg-sidebar, #1B1B1C);
    --pa-surface: var(--dsw-alias-bg-surface, #1D1E22);
    --pa-subtle: var(--dsw-alias-bg-surface-l2, #232428);
    --pa-subtle-hover: #2B2D33;
    --pa-user-bubble: #232B3A;
    --pa-user-bubble-border: rgba(122, 170, 255, 0.18);
    --pa-ink: var(--dsw-alias-text-primary, #F5F6F8);
    --pa-ink-2: var(--dsw-alias-text-secondary, #A3A9B5);
    --pa-muted: var(--dsw-alias-text-tertiary, #747B88);
    --pa-faint: #5F687A;
    --pa-border: rgba(255, 255, 255, 0.08);
    --pa-border-strong: rgba(255, 255, 255, 0.14);
    --pa-divider: rgba(255, 255, 255, 0.07);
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
    --pa-composer-shadow: 0 4px 18px rgba(0, 0, 0, 0.32), 0 0 0 1px rgba(255, 255, 255, 0.11);
    --pa-composer-focus: 0 6px 22px rgba(0, 0, 0, 0.40), 0 0 0 1.5px rgba(122, 170, 255, 0.38);
    --pa-popover-shadow: 0 12px 32px rgba(0, 0, 0, 0.50), 0 0 0 1px rgba(255, 255, 255, 0.10);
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
    font-size: 13.5px;
    line-height: 1.55;
    overflow: hidden;
  }
  .kode-pa-page *, .kode-pa-privacy-pill * { box-sizing: border-box; }
  .kode-pa-page button, .kode-pa-page input, .kode-pa-page textarea, .kode-pa-page select {
    font-family: inherit;
  }

  /* Plan A: Native Isomorphic Top Header Bar (PA | 对话 | 收件箱 (N) | 伙伴 | 记忆 ... 已连 N 台设备) */
  .kode-pa-topbar {
    flex: none;
    height: 48px;
    padding: 0 20px;
    border-bottom: 1px solid var(--pa-divider);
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
    background: var(--pa-ink);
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
  .kode-pa-new-topic-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    padding: 0 10px;
    border-radius: 8px;
    border: 1px solid var(--pa-border);
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    transition: background 140ms ease, border-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
  }
  .kode-pa-new-topic-btn:hover:not(:disabled) {
    background: var(--pa-subtle);
    border-color: var(--pa-border-strong);
    color: var(--pa-ink);
    box-shadow: 0 1px 4px rgba(15, 23, 42, 0.06);
  }
  .kode-pa-new-topic-btn:disabled {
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
  .kode-pa-context-strip {
    flex: none;
    max-width: 760px;
    width: calc(100% - 36px);
    margin: 10px auto 0;
    padding: 8px 12px;
    border-radius: 10px;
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

  .kode-pa-chat-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 24px 24px 16px;
    display: flex;
    flex-direction: column;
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
    font-size: 19px;
    font-weight: 600;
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
  .kode-pa-user-bubble {
    max-width: 78%;
    padding: 10px 15px;
    border-radius: 16px 16px 4px 16px;
    background: var(--pa-user-bubble);
    border: 1px solid var(--pa-user-bubble-border);
    color: var(--pa-ink);
    font-size: 13.5px;
    line-height: 1.6;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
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
    gap: 10px;
    width: 100%;
    min-width: 0;
  }

  /* Collapsible Thinking & Tool Call Chip */
  .kode-pa-trace-wrap {
    width: 100%;
    max-width: 100%;
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .kode-pa-trace-chip {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 7px;
    max-width: 100%;
    padding: 6px 11px;
    border-radius: 10px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    color: var(--pa-ink-2);
    font-size: 12px;
    line-height: 1.35;
    cursor: pointer;
    text-align: left;
    align-self: flex-start;
    transition: background 120ms ease, border-color 120ms ease;
  }
  .kode-pa-trace-chip:hover {
    background: var(--pa-subtle-hover);
    border-color: var(--pa-border-strong);
  }
  .kode-pa-trace-sparkle {
    color: var(--pa-accent);
    display: inline-flex;
    align-items: center;
    flex: none;
  }
  .kode-pa-trace-tool {
    display: inline-flex;
    align-items: center;
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--pa-canvas);
    border: 1px solid var(--pa-border);
    color: var(--pa-ink-2);
    font-family: var(--pa-mono);
    font-size: 11px;
    max-width: 220px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-trace-chevron {
    color: var(--pa-muted);
    display: inline-flex;
    align-items: center;
    transition: transform 140ms ease;
  }
  .kode-pa-trace-chip[aria-expanded="true"] .kode-pa-trace-chevron {
    transform: rotate(180deg);
  }
  .kode-pa-trace-drawer {
    padding: 10px 13px;
    border-radius: 10px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    display: flex;
    flex-direction: column;
    gap: 8px;
    font-size: 12px;
    color: var(--pa-ink-2);
  }
  .kode-pa-trace-thinking {
    margin: 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    line-height: 1.55;
    color: var(--pa-ink-2);
  }
  .kode-pa-trace-tool-row {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-top: 6px;
    border-top: 1px solid var(--pa-divider);
  }
  .kode-pa-trace-tool-row:first-child {
    padding-top: 0;
    border-top: 0;
  }
  .kode-pa-trace-tool-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-family: var(--pa-mono);
    font-size: 11.5px;
    color: var(--pa-ink);
  }
  .kode-pa-trace-tool-status {
    font-family: var(--pa-font);
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-trace-tool-pre {
    margin: 0;
    padding: 6px 8px;
    border-radius: 7px;
    background: var(--pa-canvas);
    border: 1px solid var(--pa-divider);
    font-family: var(--pa-mono);
    font-size: 11px;
    line-height: 1.45;
    color: var(--pa-ink-2);
    max-height: 140px;
    overflow: auto;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  /* Pure Whitespace Assistant Markdown Body */
  .kode-pa-assistant-body {
    width: 100%;
    min-width: 0;
    color: var(--pa-ink);
    font-size: 14px;
    line-height: 1.7;
    overflow-wrap: anywhere;
  }
  .kode-pa-assistant-body p { margin: 0 0 10px; }
  .kode-pa-assistant-body p:last-child { margin-bottom: 0; }
  .kode-pa-assistant-body ul, .kode-pa-assistant-body ol {
    margin: 6px 0 10px;
    padding-left: 20px;
  }
  .kode-pa-assistant-body li { margin: 4px 0; }
  .kode-pa-assistant-body code {
    font-family: var(--pa-mono);
    font-size: 12px;
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--pa-subtle);
  }
  .kode-pa-md-plain {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .kode-pa-streaming-caret {
    display: inline-block;
    width: 6px;
    height: 14px;
    margin-left: 3px;
    vertical-align: -2px;
    border-radius: 2px;
    background: var(--pa-accent);
    animation: kode-pa-blink 1s steps(2, start) infinite;
  }
  @keyframes kode-pa-blink {
    0%, 49% { opacity: 1; }
    50%, 100% { opacity: 0.2; }
  }

  /* Assistant Footer Metadata & Hover Actions */
  .kode-pa-assistant-meta {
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
    width: 24px;
    height: 24px;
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
  .kode-pa-composer-dock {
    flex: none;
    padding: 8px 24px 18px;
    background: var(--pa-canvas);
  }
  .kode-pa-composer-shell {
    position: relative;
    max-width: 760px;
    width: 100%;
    margin: 0 auto;
    border-radius: 18px;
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
    font-size: 13.5px;
    line-height: 1.55;
    padding: 0 2px;
  }
  .kode-pa-textarea::placeholder { color: var(--pa-muted); }

  .kode-pa-comp-bar {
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
    display: flex;
    align-items: center;
    gap: 6px;
    flex: none;
  }

  .kode-pa-plus-wrap {
    position: relative;
    display: inline-flex;
  }
  .kode-pa-comp-icon-btn {
    width: 28px;
    height: 28px;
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

  .kode-pa-plus-menu {
    position: absolute;
    left: 0;
    bottom: calc(100% + 8px);
    min-width: 224px;
    padding: 6px;
    border-radius: 12px;
    background: var(--pa-surface);
    box-shadow: var(--pa-popover-shadow);
    z-index: 20;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .kode-pa-plus-item {
    width: 100%;
    padding: 7px 10px;
    border: 0;
    border-radius: 8px;
    background: transparent;
    color: var(--pa-ink);
    font-size: 12.5px;
    text-align: left;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .kode-pa-plus-item:hover {
    background: var(--pa-subtle);
  }
  .kode-pa-plus-divider {
    height: 1px;
    background: var(--pa-divider);
    margin: 4px 6px;
  }
  .kode-pa-plus-device {
    padding: 4px 10px 6px;
    display: flex;
    flex-direction: column;
    gap: 4px;
    font-size: 11px;
    color: var(--pa-muted);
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
  .kode-pa-chip-icon {
    display: inline-flex;
    align-items: center;
    color: var(--pa-muted);
    flex: none;
  }
  .kode-pa-chip-select {
    appearance: none;
    -webkit-appearance: none;
    border: 0;
    background: transparent;
    color: var(--pa-ink);
    font-size: 12px;
    font-weight: 500;
    line-height: 1.3;
    padding: 0 15px 0 0;
    margin: 0;
    max-width: 150px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    outline: none;
    cursor: pointer;
  }
  .kode-pa-chip-select:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .kode-pa-chip-chevron {
    position: absolute;
    right: 7px;
    pointer-events: none;
    color: var(--pa-muted);
    display: inline-flex;
    align-items: center;
  }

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
    width: 30px;
    height: 30px;
    border-radius: 50%;
    border: 0;
    background: var(--pa-primary);
    color: var(--pa-on-primary);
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
    padding: 22px 28px 32px;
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
    .kode-pa-topbar { padding: 0 12px; gap: 8px; }
    .kode-pa-device-summary { display: none; }
    .kode-pa-chat-scroll { padding: 16px 14px 12px; }
    .kode-pa-composer-dock { padding: 8px 14px 14px; }
    .kode-pa-tab-scroll { padding: 16px 14px 22px; }
    .kode-pa-suggestions { grid-template-columns: minmax(0, 1fr); }
    .kode-pa-board-grid { grid-template-columns: minmax(0, 1fr); }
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

  function resolvePaProposalCategoryBadge(proposal) {
    const p = proposal?.payload
    const action = p?.evolution_action || p?.proposal?.evolution_action || proposal?.evolution_action || ''
    if (action && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, action)) {
      return { key: action, label: PA_EVOLUTION_CATEGORY_LABELS[action], isEvolution: true }
    }
    const cat = typeof proposal?.category === 'string' ? proposal.category.trim() : ''
    if (cat && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, cat)) {
      return { key: cat, label: PA_EVOLUTION_CATEGORY_LABELS[cat], isEvolution: true }
    }
    return cat ? { key: cat, label: cat, isEvolution: false } : null
  }

  function buildPaThreadRotateRequest(summaryHint) {
    const hint = typeof summaryHint === 'string' ? summaryHint.trim() : ''
    return hint ? { summary_hint: hint } : {}
  }

  function resolveDiscussSessionReceipt(data) {
    const sessionId = normalizePaSessionId(data?.session_id)
      ?? normalizePaSessionId(data?.session?.id)
      ?? null
    return {
      sessionId,
      discussMessageId: data?.discuss_message_id ? String(data.discuss_message_id) : null,
      session: data?.session ?? null,
    }
  }

  function resolveDevicePartnerRoster(device) {
    const partners = Array.isArray(device?.partners)
      ? device.partners
        .filter(item => item && (item.name || item.bot_id))
        .map(item => {
          const busyTasks = Math.max(0, Number(item.busy_tasks) || 0)
          const status = item.status === 'busy' || busyTasks > 0 ? 'busy' : 'available'
          return {
            bot_id: String(item.bot_id ?? ''),
            name: String(item.name || item.bot_id || ''),
            tagline: typeof item.tagline === 'string' ? item.tagline.trim() : '',
            backend_key: typeof item.backend_key === 'string' ? item.backend_key.trim() : '',
            model: typeof item.model === 'string' ? item.model.trim() : '',
            status,
            main_session_id: item.main_session_id ? String(item.main_session_id) : null,
            messaging_node_id: item.messaging_node_id ? String(item.messaging_node_id) : null,
            busy_tasks: busyTasks,
          }
        })
      : []
    const tasks = Array.isArray(device?.partner_tasks)
      ? device.partner_tasks.filter(task => task && task.label)
      : []
    const workspaces = Array.isArray(device?.workspaces)
      ? device.workspaces.map(ws => String(ws ?? '').trim()).filter(Boolean)
      : []
    return { partners, tasks, workspaces }
  }

  function collectPaMentionItems(devices) {
    const list = Array.isArray(devices) ? devices : []
    const multiDevice = list.length > 1
    const partnerMap = new Map()
    const workspaceMap = new Map()

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const online = Boolean(device.online)
      const { partners, workspaces } = resolveDevicePartnerRoster(device)

      for (const partner of partners) {
        const dedupeKey = partner.bot_id
          ? `bot:${partner.bot_id}`
          : `name:${partner.name.toLowerCase()}`
        const existing = partnerMap.get(dedupeKey)
        if (!existing || (!existing.online && online)) {
          partnerMap.set(dedupeKey, {
            kind: 'partner',
            id: `partner:${deviceId}:${partner.bot_id || partner.name}`,
            botId: partner.bot_id,
            label: partner.name,
            insertText: `@${partner.name} `,
            tagline: partner.tagline,
            status: partner.status,
            busyTasks: partner.busy_tasks,
            model: partner.model,
            backendKey: partner.backend_key,
            deviceId,
            online,
            multiDevice,
          })
        }
      }

      for (const ws of workspaces) {
        const dedupeKey = `ws:${ws.toLowerCase()}`
        const existing = workspaceMap.get(dedupeKey)
        if (!existing || (!existing.online && online)) {
          const shortName = ws.split(/[\\/]/).filter(Boolean).pop() || ws
          workspaceMap.set(dedupeKey, {
            kind: 'workspace',
            id: `workspace:${deviceId}:${ws}`,
            label: shortName,
            fullPath: ws,
            insertText: `@${ws} `,
            deviceId,
            online,
            multiDevice,
          })
        }
      }
    }

    return [...partnerMap.values(), ...workspaceMap.values()]
  }

  function findPaMentionTrigger(text, caretIndex = String(text ?? '').length) {
    const raw = String(text ?? '')
    const caret = Math.max(0, Math.min(raw.length, Number.isInteger(caretIndex) ? caretIndex : raw.length))
    const before = raw.slice(0, caret)
    const at = before.lastIndexOf('@')
    if (at < 0) return null
    if (at > 0 && !/\s/.test(before[at - 1])) return null
    const query = before.slice(at + 1)
    if (/\s/.test(query)) return null
    return { start: at, end: caret, query }
  }

  function filterPaMentionItems(items, query) {
    const list = Array.isArray(items) ? items : []
    const q = String(query ?? '').trim().toLowerCase()
    if (!q) return list
    return list.filter(item => {
      const hay = [item.label, item.tagline, item.deviceId, item.fullPath, item.botId]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      return hay.includes(q)
    })
  }

  function applyPaMentionSelection(text, trigger, item) {
    const raw = String(text ?? '')
    const insertText = String(item?.insertText ?? '')
    if (!trigger) {
      const prefix = raw && !raw.endsWith(' ') && !raw.endsWith('\n') ? `${raw} ` : raw
      const nextText = `${prefix}${insertText}`
      return { nextText, nextCaret: nextText.length }
    }
    const before = raw.slice(0, trigger.start)
    const after = raw.slice(trigger.end)
    const nextText = `${before}${insertText}${after}`
    return { nextText, nextCaret: before.length + insertText.length }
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
    if (!catalogById || typeof catalogById !== 'object') return null
    const explicit = sessionDto?.session_uuid ?? sessionDto?.session_id
    if (explicit && Object.hasOwn(catalogById, explicit) && !normalizePaSessionId(explicit)) return String(explicit)
    const normalized = normalizePaSessionId(paSessionId)
    if (!normalized) return null
    for (const [id, row] of Object.entries(catalogById)) {
      if (!normalizePaSessionId(id) && row && String(row.sharedSessionId ?? row.shared_session_id ?? '') === normalized) return id
    }
    return null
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
        const model = (typeof payload.model === 'string' && payload.model.trim()) || prior?.model || null
        merged.set(key, {
          key,
          kind: 'message',
          id: payload.id ?? key,
          role: role === 'user' ? 'user' : 'pa',
          text,
          thinking: thinking ? String(thinking) : '',
          streaming,
          ...(model ? { model } : {}),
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
          ...(payload.input !== undefined ? { input: payload.input } : prior?.input !== undefined ? { input: prior.input } : {}),
          ...(payload.output !== undefined ? { output: payload.output } : prior?.output !== undefined ? { output: prior.output } : {}),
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

  // Group consecutive thinking + tool_use + assistant message rows into unified visual turns.
  function groupPaTimelineTurns(rows) {
    const turns = []
    let pendingAssistant = null
    let lastUserText = ''

    const flushAssistant = () => {
      if (!pendingAssistant) return
      turns.push(pendingAssistant)
      pendingAssistant = null
    }

    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row) continue
      if (row.kind === 'message' && row.role === 'user') {
        flushAssistant()
        lastUserText = row.text ?? ''
        turns.push({ kind: 'user', id: row.id ?? row.key, text: row.text ?? '', proposalId: row.proposalId ?? null, ts: row.ts ?? 0 })
        continue
      }
      if (row.kind === 'notice') {
        flushAssistant()
        turns.push({ kind: 'notice', id: row.id ?? row.key, text: row.text ?? '', status: row.status ?? '' })
        continue
      }
      if (!pendingAssistant) {
        pendingAssistant = {
          kind: 'assistant',
          id: row.id ?? row.key ?? `a-${turns.length}`,
          thinking: [],
          tools: [],
          text: '',
          streaming: false,
          ts: row.ts ?? 0,
          model: row.model ?? null,
          retryPrompt: lastUserText,
        }
      }
      if (row.kind === 'thinking') {
        if (row.text) pendingAssistant.thinking.push(row.text)
        if (row.streaming) pendingAssistant.streaming = true
        if (row.ts) pendingAssistant.ts = row.ts
      } else if (row.kind === 'tool') {
        pendingAssistant.tools.push(row)
        if (row.status === 'running') pendingAssistant.streaming = true
        if (row.ts) pendingAssistant.ts = row.ts
      } else if (row.kind === 'message') {
        if (row.thinking) pendingAssistant.thinking.push(row.thinking)
        pendingAssistant.text = pendingAssistant.text ? `${pendingAssistant.text}\n\n${row.text}` : (row.text ?? '')
        if (row.streaming) pendingAssistant.streaming = true
        if (row.model) pendingAssistant.model = row.model
        if (row.ts) pendingAssistant.ts = row.ts
      }
    }
    flushAssistant()
    return turns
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

  function paSvgIcon(d, size = 14) {
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    }, ...(Array.isArray(d) ? d : [d]).map((path, idx) => h('path', { key: idx, d: path })))
  }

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

  function paFormatClock(ms) {
    if (!ms) return ''
    try {
      const date = new Date(ms)
      if (Number.isNaN(date.getTime())) return ''
      return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })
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

  function PaAssistantTurn({ turn, fallbackModel, busy, onRetry }) {
    const [traceOpen, setTraceOpen] = useState(false)
    const [copied, setCopied] = useState(false)
    const hasTrace = turn.thinking.length > 0 || turn.tools.length > 0
    const toolCount = turn.tools.length
    const traceSummary = [
      turn.thinking.length > 0 ? kodeT('已思考') : '',
      toolCount > 0 ? kodeT('调用 {n} 个工具', { n: toolCount }) : '',
    ].filter(Boolean).join(' · ')
    const clock = paFormatClock(turn.ts)
    const modelLabel = turn.model || fallbackModel || ''

    const copyText = () => {
      const content = String(turn.text ?? '').trim()
      if (!content) return
      void navigator.clipboard?.writeText(content).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
      }).catch(() => {})
    }

    return h('div', { className: 'kode-pa-turn-assistant' },
      hasTrace && h('div', { className: 'kode-pa-trace-wrap' },
        h('button', {
          type: 'button',
          className: 'kode-pa-trace-chip',
          'aria-expanded': traceOpen,
          onClick: () => setTraceOpen(open => !open),
        },
          h('span', { className: 'kode-pa-trace-sparkle' }, paSvgIcon('M12 3l1.7 5.3L19 10l-5.3 1.7L12 17l-1.7-5.3L5 10l5.3-1.7L12 3z', 13)),
          h('span', null, traceSummary || kodeT('思考与工具调用')),
          ...turn.tools.slice(0, 3).map(tool => h('span', { key: tool.id, className: 'kode-pa-trace-tool' }, tool.name)),
          turn.tools.length > 3 && h('span', { className: 'kode-pa-trace-tool' }, `+${turn.tools.length - 3}`),
          h('span', { className: 'kode-pa-trace-chevron' }, paSvgIcon('M6 9l6 6 6-6', 12))),
        traceOpen && h('div', { className: 'kode-pa-trace-drawer' },
          turn.thinking.length > 0 && h('p', { className: 'kode-pa-trace-thinking' }, turn.thinking.join('\n\n')),
          ...turn.tools.map(tool => h('div', { key: tool.id, className: 'kode-pa-trace-tool-row' },
            h('div', { className: 'kode-pa-trace-tool-head' },
              h('span', null, tool.name),
              h('span', { className: 'kode-pa-trace-tool-status' }, tool.status === 'running' ? kodeT('运行中') : kodeT('已完成'))),
            tool.input !== undefined && h('pre', { className: 'kode-pa-trace-tool-pre' },
              typeof tool.input === 'string' ? tool.input : JSON.stringify(tool.input, null, 2)),
            tool.output !== undefined && h('pre', { className: 'kode-pa-trace-tool-pre' },
              typeof tool.output === 'string' ? tool.output : JSON.stringify(tool.output, null, 2)))))),

      (turn.text || turn.streaming) && h('div', { className: 'kode-pa-assistant-body' },
        turn.text
          ? (typeof MarkdownText !== 'undefined' && MarkdownText
              ? h(MarkdownText, { text: turn.text, labels: typeof markdownLabels !== 'undefined' ? markdownLabels : undefined })
              : h('div', { className: 'kode-pa-md-plain' }, turn.text))
          : null,
        turn.streaming && h('span', { className: 'kode-pa-streaming-caret', 'aria-hidden': true })),

      !turn.streaming && turn.text && h('div', { className: 'kode-pa-assistant-meta' },
        h('span', { className: 'kode-pa-msg-actions' },
          turn.retryPrompt && h('button', {
            type: 'button',
            className: 'kode-pa-icon-act',
            title: kodeT('重试'),
            'aria-label': kodeT('重试'),
            disabled: busy,
            onClick: () => onRetry(turn.retryPrompt),
          }, paSvgIcon(['M3 12a9 9 0 1 0 3-6.7L3 8', 'M3 3v5h5'], 13)),
          h('button', {
            type: 'button',
            className: 'kode-pa-icon-act',
            title: copied ? kodeT('已复制') : kodeT('复制'),
            'aria-label': copied ? kodeT('已复制') : kodeT('复制'),
            onClick: copyText,
          }, copied
            ? paSvgIcon('M5 13l4 4L19 7', 13)
            : paSvgIcon(['M9 9h10v10H9z', 'M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1'], 13))),
        (clock || modelLabel) && h('span', null, [clock, modelLabel].filter(Boolean).join(' · '))))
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
      if (busy) return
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
        notice && h('div', { className: 'kode-pa-notice', style: { margin: 0, width: '100%' }, 'data-tone': notice.tone || 'info', role: 'status' },
          h('span', null, notice.text)),

        // 8-slot Taste Profile
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('品位卡')} (${kodeT('8 槽位')})`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('点击单条可编辑'))),
          h('div', { className: 'kode-pa-taste-grid' },
            ...PA_TASTE_SLOT_META.map((slot, index) => {
              const value = tasteSlots[slot.key] ?? ''
              const editing = editingSlot === slot.key
              return h('div', {
                key: slot.key,
                className: `kode-pa-taste-slot ${editing ? 'editing' : ''}`.trim(),
                'data-taste-slot': slot.key,
                onClick: () => { if (!editing) startEditSlot(slot.key) },
              },
                h('div', { className: 'kode-pa-ts-top' },
                  h('span', { className: 'kode-pa-ts-label' }, `${index + 1}. ${kodeT(slot.label)}`),
                  !editing && h('button', {
                    type: 'button',
                    className: 'kode-pa-sec-act',
                    disabled: busy,
                    onClick: event => { event.stopPropagation(); startEditSlot(slot.key) },
                  }, kodeT('编辑'))),
                editing
                  ? h(React.Fragment, null,
                      h('input', {
                        type: 'text',
                        className: 'kode-pa-inline-input',
                        value: slotDraft,
                        placeholder: kodeT(slot.placeholder),
                        autoFocus: true,
                        onClick: event => event.stopPropagation(),
                        onChange: event => setSlotDraft(event.target.value),
                        onKeyDown: event => {
                          if (event.key === 'Enter') { event.preventDefault(); void commitSlot(slot.key) }
                          if (event.key === 'Escape') setEditingSlot(null)
                        },
                      }),
                      h('div', { className: 'kode-pa-inline-actions', onClick: event => event.stopPropagation() },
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
                    h('div', { className: 'kode-pa-lr-title' },
                      h('span', { className: 'kode-pa-kind-tag' }, row.task_type || kodeT('验证规则')),
                      h('span', null, row.rule))),
                  h('div', { className: 'kode-pa-lr-right' },
                    h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => startEditDod(row) }, kodeT('编辑')),
                    h('button', { type: 'button', className: 'kode-pa-del-btn', disabled: busy, onClick: () => void removeDod(row.id) }, kodeT('删除')))))
              : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无验证规则，点击右上角可添加。'))))),

        // Active Threads (shown when populated)
        activeThreads.length > 0 && h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('活跃主线')} (${activeThreads.length})`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('自动汇总'))),
          h('div', { className: 'kode-pa-list-card' },
            ...activeThreads.map(thread => h('div', { key: thread.id, className: 'kode-pa-list-row' },
              h('div', { className: 'kode-pa-lr-main' },
                h('div', { className: 'kode-pa-lr-title' },
                  h('span', { className: 'kode-pa-dot accent' }),
                  h('span', null, thread.summary || thread.workspace || thread.id)),
                h('div', { className: 'kode-pa-lr-sub' },
                  [thread.workspace, thread.episode_ids?.length ? kodeT('{n} 条蒸馏记录', { n: thread.episode_ids.length }) : ''].filter(Boolean).join(' · '))),
              h('div', { className: 'kode-pa-lr-right' }, paFormatTime(thread.updated_at_ms)))))),

        // Recent Distilled Episodes
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('蒸馏记录')} (${episodes.length})`),
            episodes.length > 0 && h('button', { type: 'button', className: 'kode-pa-sec-act', disabled: busy, onClick: () => void onClearEpisodes() }, kodeT('清空记录'))),
          h('div', { className: 'kode-pa-list-card' },
            episodes.length > 0
              ? episodes.map(ep => h('div', { key: ep.id, className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-main' },
                    h('div', { className: 'kode-pa-lr-title' },
                      h('span', { className: 'kode-pa-kind-tag' }, kodeT('蒸馏记录')),
                      h('span', null, ep.summary || ep.id)),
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

  function KodePaPage() {
    const [activeTab, setActiveTab] = useState('chat')
    const [paState, setPaState] = useState(null)
    const [proposals, setProposals] = useState([])
    const [profile, setProfile] = useState(null)
    const [proposalFilter, setProposalFilter] = useState('pending')
    const [loading, setLoading] = useState(true)
    const [unavailable, setUnavailable] = useState(false)
    const [busy, setBusy] = useState(false)
    const [runtimeBusy, setRuntimeBusy] = useState(false)
    const [rotating, setRotating] = useState(false)
    const [notice, setNotice] = useState(null)
    const [memoryNotice, setMemoryNotice] = useState(null)
    const [draft, setDraft] = useState('')
    const [caretPos, setCaretPos] = useState(0)
    const [mentionActiveIdx, setMentionActiveIdx] = useState(0)
    const [mentionDismissedStart, setMentionDismissedStart] = useState(null)
    const [targetDevice, setTargetDevice] = useState('')
    const [contextProposal, setContextProposal] = useState(null)
    const [lastReceipt, setLastReceipt] = useState(null)
    const [awaitingCursor, setAwaitingCursor] = useState(false)
    const [selectedBackend, setSelectedBackend] = useState('')
    const [selectedModel, setSelectedModel] = useState('')
    const [agentDirData, setAgentDirData] = useState(null)
    const [backendModelDirData, setBackendModelDirData] = useState(null)
    const [streamEvents, setStreamEvents] = useState([])
    const [localMessages, setLocalMessages] = useState([])
    const [plusMenuOpen, setPlusMenuOpen] = useState(false)
    const [voiceActive, setVoiceActive] = useState(false)
    const [voiceStatus, setVoiceStatus] = useState('')

    const textareaRef = useRef(null)
    const chatScrollRef = useRef(null)
    const wakeStreamRef = useRef(null)
    const voiceRunRef = useRef(null)
    const plusWrapRef = useRef(null)

    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const botsSnap = typeof useBots === 'function' ? useBots() : { data: null }

    const activePaSessionId = resolvePaSessionId(paState, lastReceipt)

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

    // Durable shared-session stream for the persistent PA session.
    useEffect(() => {
      if (!activePaSessionId || unavailable) {
        setStreamEvents([])
        wakeStreamRef.current = null
        return
      }
      const stop = new AbortController()
      let timer = 0
      let pending = false
      let cursor = 0
      let seqCursor
      let delay = 400
      let requested = false
      let initialized = false
      setStreamEvents([])

      const refresh = async () => {
        if (pending || stop.signal.aborted) return
        if (globalThis.document?.hidden) {
          timer = setTimeout(refresh, 8000)
          return
        }
        pending = true
        clearTimeout(timer)
        try {
          const started = Date.now()
          const query = `/api/kode/shared-session?id=${encodeURIComponent(activePaSessionId)}`
            + (cursor ? `&from=${cursor}` : '')
            + (initialized ? '&wait_ms=10000' : '')
            + (seqCursor === undefined ? '' : `&after_seq=${seqCursor}`)
          const response = await fetchHost(query, { credentials: 'same-origin', cache: 'no-store', signal: stop.signal }, 'local')
          const value = typeof parseHostJson === 'function' ? await parseHostJson(response) : await response.json()
          if (stop.signal.aborted) return
          if (!response.ok) throw new Error(value?.error || `HTTP ${response.status}`)
          initialized = true
          const rows = Array.isArray(value?.events) ? value.events : []
          const hasSeq = event => Number.isSafeInteger(event?.seq) && event.seq >= 0
          const seqRows = rows.filter(hasSeq)
          const seqAware = seqCursor !== undefined || seqRows.length > 0
          const batch = rows.filter(event => hasSeq(event) && seqAware ? event.seq > (seqCursor ?? -1) : (event?.ts ?? 0) >= cursor)
          if (seqAware) {
            seqCursor = Math.max(seqCursor ?? 0, ...seqRows.map(event => event.seq))
            const watermark = Number(value?.cursor_seq)
            if (Number.isSafeInteger(watermark) && watermark >= 0) seqCursor = Math.max(seqCursor, watermark)
          }
          if (batch.length) {
            cursor = Math.max(cursor, Math.max(...batch.map(event => Number(event?.ts) || 0)) + 1)
            setStreamEvents(previous => {
              const next = [...previous, ...batch]
              return typeof retainConversation === 'function' ? retainConversation(next) : next.slice(-600)
            })
          }
          delay = batch.length || Date.now() - started >= 9000 ? 120 : Math.min(6000, delay * 2)
        } catch {
          if (!stop.signal.aborted) delay = Math.min(6000, delay * 2)
        } finally {
          pending = false
          if (!stop.signal.aborted) {
            timer = setTimeout(refresh, requested ? 0 : delay)
            requested = false
          }
        }
      }

      wakeStreamRef.current = () => {
        delay = 200
        if (pending) requested = true
        else void refresh()
      }
      const onVisible = () => { if (!globalThis.document?.hidden) wakeStreamRef.current?.() }
      globalThis.document?.addEventListener?.('visibilitychange', onVisible)
      void refresh()
      return () => {
        stop.abort()
        clearTimeout(timer)
        wakeStreamRef.current = null
        globalThis.document?.removeEventListener?.('visibilitychange', onVisible)
      }
    }, [activePaSessionId, unavailable])

    const streamState = useMemo(() => mergePaStreamEvents(streamEvents), [streamEvents])
    const timelineRows = useMemo(
      () => reconcilePaTimeline(streamState.rows, localMessages),
      [streamState.rows, localMessages],
    )
    const timelineTurns = useMemo(() => groupPaTimelineTurns(timelineRows), [timelineRows])
    const isRunning = streamState.running || streamState.streaming

    // Auto-scroll to bottom when new turns arrive or stream updates.
    useEffect(() => {
      const el = chatScrollRef.current
      if (!el || activeTab !== 'chat') return
      el.scrollTop = el.scrollHeight
    }, [timelineTurns.length, streamEvents.length, activeTab])

    // Auto-resize composer textarea cleanly.
    useEffect(() => {
      const el = textareaRef.current
      if (!el) return
      el.style.height = 'auto'
      el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`
    }, [draft])

    // Dismiss + popover on outside click.
    useEffect(() => {
      if (!plusMenuOpen) return
      const onPointerDown = event => {
        if (plusWrapRef.current && !plusWrapRef.current.contains(event.target)) setPlusMenuOpen(false)
      }
      document.addEventListener('pointerdown', onPointerDown)
      return () => document.removeEventListener('pointerdown', onPointerDown)
    }, [plusMenuOpen])

    // Cleanup voice recognition on unmount.
    useEffect(() => () => {
      voiceRunRef.current?.stop?.()
      voiceRunRef.current?.dispose?.()
      voiceRunRef.current = null
    }, [])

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
          setLocalMessages([])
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

    const sendMessage = async (overrideText = null) => {
      const text = String(overrideText ?? draft).trim()
      if (!text || busy) return
      const clientMsgId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ctxProp = contextProposal
      if (overrideText === null) setDraft('')
      setLocalMessages(prev => [...prev, {
        id: clientMsgId,
        kind: 'message',
        role: 'user',
        text,
        proposalId: ctxProp?.id ?? null,
        ts: Date.now(),
      }])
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
        }
        const resolvedId = resolvePaSessionId(paState, data)
        if (data?.status === 'queued_offline') {
          setLocalMessages(prev => [...prev, {
            id: `queued-${clientMsgId}`,
            kind: 'notice',
            role: 'pa',
            status: 'queued_offline',
            text: kodeT('当前主设备暂不可达，消息已进入离线队列，恢复在线后将自动派发。'),
          }])
        } else if (!resolvedId) {
          setAwaitingCursor(true)
        } else {
          wakeStreamRef.current?.()
        }
        setContextProposal(null)
        void loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setBusy(false)
      }
    }

    const interruptStream = async () => {
      if (!activePaSessionId) return
      try {
        await fetchHost('/api/kode/shared-session', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ session_id: activePaSessionId, kind: 'interrupt', payload: {} }),
        }, 'local')
        wakeStreamRef.current?.()
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      }
    }

    const toggleVoiceInput = async () => {
      if (voiceActive) {
        voiceRunRef.current?.stop?.()
        voiceRunRef.current?.dispose?.()
        voiceRunRef.current = null
        setVoiceActive(false)
        setVoiceStatus('')
        return
      }
      const field = textareaRef.current
      field?.focus()
      try {
        if (window.kodeDesktop?.dictate && field) {
          let timeout = 0
          const finish = () => {
            clearTimeout(timeout)
            field.removeEventListener('input', renew)
            field.removeEventListener('blur', finish)
            voiceRunRef.current = null
            setVoiceActive(false)
            setVoiceStatus('')
          }
          const renew = () => {
            clearTimeout(timeout)
            timeout = setTimeout(finish, 8000)
          }
          field.addEventListener('input', renew)
          field.addEventListener('blur', finish)
          voiceRunRef.current = { dispose: finish }
          setVoiceActive(true)
          setVoiceStatus(kodeT('系统听写已激活'))
          renew()
          await window.kodeDesktop.dictate()
          return
        }
        const Speech = window.SpeechRecognition ?? window.webkitSpeechRecognition
        if (!Speech) {
          setNotice({ tone: 'info', text: kodeT('请在输入框中使用系统听写快捷键') })
          return
        }
        const speech = new Speech()
        speech.lang = document.documentElement.lang || navigator.language
        speech.interimResults = true
        speech.continuous = true
        speech.onresult = event => {
          let confirmed = ''
          for (let index = event.resultIndex; index < event.results.length; index++) {
            if (event.results[index].isFinal) confirmed += event.results[index][0].transcript
          }
          if (confirmed) setDraft(prev => prev ? `${prev}${confirmed}` : confirmed)
        }
        speech.onerror = () => {
          voiceRunRef.current = null
          setVoiceActive(false)
          setVoiceStatus('')
          setNotice({ tone: 'warn', text: kodeT('听写未完成，请检查麦克风权限或使用系统听写快捷键') })
        }
        speech.onend = () => {
          voiceRunRef.current = null
          setVoiceActive(false)
          setVoiceStatus('')
        }
        voiceRunRef.current = speech
        setVoiceActive(true)
        setVoiceStatus(kodeT('正在聆听'))
        speech.start()
      } catch {
        voiceRunRef.current = null
        setVoiceActive(false)
        setVoiceStatus('')
        setNotice({ tone: 'warn', text: kodeT('听写未完成，请检查麦克风权限或使用系统听写快捷键') })
      }
    }

    const insertComposerSnippet = snippet => {
      const next = draft ? `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${snippet}` : snippet
      setDraft(next)
      setCaretPos(next.length)
      setMentionDismissedStart(null)
      setMentionActiveIdx(0)
      setPlusMenuOpen(false)
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(next.length, next.length)
      })
    }

    const commandPartner = (partnerName, deviceId) => {
      const mention = `@${partnerName} `
      const next = draft.trim()
        ? `${draft}${draft.endsWith(' ') || draft.endsWith('\n') ? '' : ' '}${mention}`
        : mention
      if (deviceId) setTargetDevice(deviceId)
      setDraft(next)
      setCaretPos(next.length)
      setMentionDismissedStart(null)
      setActiveTab('chat')
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(next.length, next.length)
      })
    }

    const rotatePaThread = async () => {
      if (busy || rotating || unavailable) return
      setRotating(true)
      setNotice(null)
      try {
        await paRequest('/threads/rotate', {
          method: 'POST',
          body: buildPaThreadRotateRequest(),
        })
        setLastReceipt(null)
        setStreamEvents([])
        setLocalMessages([])
        setContextProposal(null)
        setAwaitingCursor(false)
        setDraft('')
        setCaretPos(0)
        setMentionDismissedStart(null)
        setMentionActiveIdx(0)
        setPaState(prev => {
          const updated = prev
            ? { ...prev, pa_state: { ...(prev.pa_state ?? {}), active_session_cursor: null } }
            : prev
          if (updated) publishPaSummary({ state: updated })
          return updated
        })
        setActiveTab('chat')
        setNotice({ tone: 'info', text: kodeT('当前对话已蒸馏归档，已开启新话题') })
        await loadAll(proposalFilter)
      } catch (error) {
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRotating(false)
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
          const discuss = resolveDiscussSessionReceipt(data)
          setContextProposal(data?.proposal ?? proposal)
          if (discuss.sessionId) {
            setLastReceipt({
              session_id: discuss.sessionId,
              discuss_message_id: discuss.discussMessageId,
              session: discuss.session,
            })
            setPaState(prev => {
              const updated = prev
                ? { ...prev, pa_state: { ...(prev.pa_state ?? {}), active_session_cursor: discuss.sessionId } }
                : prev
              if (updated) publishPaSummary({ state: updated })
              return updated
            })
            setActiveTab('chat')
            setNotice({ tone: 'info', text: kodeT('已发起提案讨论，PA 正在实时分析。') })
            requestAnimationFrame(() => wakeStreamRef.current?.())
          } else {
            setAwaitingCursor(true)
            setActiveTab('chat')
            setNotice({ tone: 'info', text: kodeT('已载入提案上下文，你可以直接提问细节、风险影响或修改建议。') })
          }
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
    const allMentionItems = useMemo(() => collectPaMentionItems(devices), [devices])
    const mentionTrigger = useMemo(() => findPaMentionTrigger(draft, caretPos), [draft, caretPos])
    const mentionOpen = Boolean(mentionTrigger && mentionTrigger.start !== mentionDismissedStart)
    const mentionItems = useMemo(
      () => mentionOpen ? filterPaMentionItems(allMentionItems, mentionTrigger?.query) : [],
      [mentionOpen, allMentionItems, mentionTrigger],
    )
    const mentionPartners = mentionItems.filter(item => item.kind === 'partner')
    const mentionWorkspaces = mentionItems.filter(item => item.kind === 'workspace')
    const clampedMentionIdx = mentionItems.length > 0 ? Math.min(mentionActiveIdx, mentionItems.length - 1) : 0

    const selectMentionItem = item => {
      if (!item) return
      const { nextText, nextCaret } = applyPaMentionSelection(draft, mentionTrigger, item)
      setDraft(nextText)
      setCaretPos(nextCaret)
      setMentionDismissedStart(null)
      setMentionActiveIdx(0)
      if (item.kind === 'partner' && item.deviceId) {
        setTargetDevice(item.deviceId)
      }
      requestAnimationFrame(() => {
        const el = textareaRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange?.(nextCaret, nextCaret)
      })
    }

    const paProposalIds = new Set(proposals.map(row => row.id))
    const localInboxTasks = (typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : [])
      .filter(task => !paProposalIds.has(task.id))
    const totalPendingCount = paMergedPendingTotal(unavailable ? null : paState, localInboxTasks)
    const totalPartnerCount = devices.reduce((sum, device) => sum + resolveDevicePartnerRoster(device).partners.length, 0)
    const botNameFor = task => botsSnap?.data?.bots?.find(bot => bot.id === task.bot)?.name ?? task.bot ?? 'PA'
    const displayModelName = modelCatalog.options.find(opt => opt.id === (streamState.latestModel || effectiveModel))?.label
      || streamState.latestModel
      || effectiveModel
      || ''

    return h('div', { className: 'kode-pa-page' },
      // Plan A Native Isomorphic Top Header Bar (clean, zero topbar selects)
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
          devices.length > 0 && h('span', { className: 'kode-pa-device-summary' },
            onlineCount > 0 && h('span', { className: 'kode-pa-dot' }),
            kodeT('已连 {n} 台设备', { n: onlineCount || devices.length })),
          h('button', {
            type: 'button',
            className: 'kode-pa-new-topic-btn',
            'data-pa-action': 'new-topic',
            disabled: busy || rotating || unavailable,
            title: kodeT('将当前对话蒸馏归档并开启新话题'),
            onClick: () => void rotatePaThread(),
          },
            paSvgIcon(['M12 5v14', 'M5 12h14'], 12),
            h('span', null, rotating ? kodeT('归档中…') : kodeT('新话题'))))),

      notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'kode-pa-btn-txt', 'aria-label': kodeT('关闭提示'), onClick: () => setNotice(null) }, '×')),

      h('div', { className: 'kode-pa-body' },
        // Tab 1: Native-Style PA Chat View
        activeTab === 'chat' && h('section', { className: 'kode-pa-chat-panel', role: 'tabpanel', 'aria-label': kodeT('对话') },
          contextProposal && h('div', { className: 'kode-pa-context-strip' },
            h('span', null, kodeT('已关联提案：{title}', { title: proposalDisplayTitle(contextProposal) })),
            h('div', { className: 'kode-pa-context-strip-actions' },
              h('button', {
                type: 'button',
                className: 'kode-pa-btn-accent',
                disabled: busy,
                onClick: () => void sendMessage(kodeT('请结合这条提案帮我分析风险与执行方案：{title}', { title: proposalDisplayTitle(contextProposal) })),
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
            : h(PaConversationBoundary, {
                fallback: h('div', { className: 'kode-pa-tab-scroll' },
                  h('div', { className: 'kode-pa-tab-inner' },
                    h('div', { className: 'kode-pa-empty' },
                      h('h4', null, kodeT('PA 对话视图恢复中')),
                      h('p', null, kodeT('对话流渲染遇到异常，请重新加载状态。')),
                      h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => void loadAll(proposalFilter) }, kodeT('重新连接'))))),
              },
              h(React.Fragment, null,
                h('div', { className: 'kode-pa-chat-scroll', ref: chatScrollRef, 'aria-live': 'polite' },
                  h('div', { className: 'kode-pa-chat-column' },
                    timelineTurns.length > 0
                      ? timelineTurns.map(turn => {
                          if (turn.kind === 'user') {
                            return h('div', { key: turn.id, className: 'kode-pa-turn-user' },
                              turn.proposalId && h('span', { className: 'kode-pa-user-prop-tag' }, kodeT('关联提案 #{id}', { id: turn.proposalId })),
                              h('div', { className: 'kode-pa-user-bubble' }, turn.text))
                          }
                          if (turn.kind === 'notice') {
                            return h('div', { key: turn.id, className: 'kode-pa-inline-notice', role: 'status' }, turn.text)
                          }
                          return h(PaAssistantTurn, {
                            key: turn.id,
                            turn,
                            fallbackModel: displayModelName,
                            busy,
                            onRetry: prompt => void sendMessage(prompt),
                          })
                        })
                      : h('div', { className: 'kode-pa-welcome-hero' },
                          h('div', { className: 'kode-pa-welcome-mark' }, paIcon(24)),
                          h('h2', { className: 'kode-pa-welcome-title' }, 'PA'),
                          h('p', { className: 'kode-pa-welcome-sub' },
                            loading
                              ? kodeT('正在同步状态…')
                              : awaitingCursor
                                ? kodeT('正在连接 PA 会话…')
                                : kodeT('向 PA 下发任务、核对待拍板提案，或跨设备协调你的伙伴。')),
                          h('div', { className: 'kode-pa-suggestions' },
                            ...PA_QUICK_SUGGESTIONS.map(item => h('button', {
                              key: item.id,
                              type: 'button',
                              className: 'kode-pa-suggestion-card',
                              disabled: busy,
                              onClick: () => void sendMessage(kodeT(item.prompt)),
                            },
                              h('span', { className: 'kode-pa-suggestion-title' }, kodeT(item.title)),
                              h('span', { className: 'kode-pa-suggestion-sub' }, kodeT(item.subtitle)))))))),

                // Native DSH Composer Dock
                h('div', { className: 'kode-pa-composer-dock' },
                  h('div', { className: 'kode-pa-composer-shell' },
                    mentionOpen && h('div', {
                      className: 'kode-pa-mention-popover',
                      role: 'listbox',
                      'aria-label': kodeT('提及伙伴或工作区'),
                    },
                      mentionItems.length > 0
                        ? h(React.Fragment, null,
                            mentionPartners.length > 0 && h('div', { className: 'kode-pa-mention-section' }, kodeT('伙伴')),
                            ...mentionPartners.map(item => {
                              const idx = mentionItems.indexOf(item)
                              const selected = idx === clampedMentionIdx
                              const dotCls = !item.online ? 'offline' : item.status === 'busy' ? 'amber' : ''
                              return h('button', {
                                key: item.id,
                                type: 'button',
                                role: 'option',
                                className: 'kode-pa-mention-item',
                                'aria-selected': selected,
                                'data-mention-id': item.id,
                                onMouseEnter: () => setMentionActiveIdx(idx),
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => selectMentionItem(item),
                              },
                                h('div', { className: 'kode-pa-mention-main' },
                                  h('div', { className: 'kode-pa-mention-head' },
                                    h('span', { className: `kode-pa-dot ${dotCls}`.trim() }),
                                    h('span', { className: 'kode-pa-mention-name' }, item.label),
                                    item.multiDevice && item.deviceId && h('span', { className: 'kode-pa-mention-device' }, `· ${item.deviceId}`)),
                                  item.tagline && h('div', { className: 'kode-pa-mention-tagline' }, item.tagline)),
                                h('span', { className: 'kode-pa-mention-meta' },
                                  item.busyTasks > 0
                                    ? kodeT('忙碌 · {n}', { n: item.busyTasks })
                                    : item.online ? kodeT('待命') : kodeT('离线')))
                            }),
                            mentionWorkspaces.length > 0 && h('div', { className: 'kode-pa-mention-section' }, kodeT('工作区')),
                            ...mentionWorkspaces.map(item => {
                              const idx = mentionItems.indexOf(item)
                              const selected = idx === clampedMentionIdx
                              return h('button', {
                                key: item.id,
                                type: 'button',
                                role: 'option',
                                className: 'kode-pa-mention-item',
                                'aria-selected': selected,
                                'data-mention-id': item.id,
                                onMouseEnter: () => setMentionActiveIdx(idx),
                                onMouseDown: event => event.preventDefault(),
                                onClick: () => selectMentionItem(item),
                              },
                                h('div', { className: 'kode-pa-mention-main' },
                                  h('div', { className: 'kode-pa-mention-head' },
                                    h('span', { className: 'kode-pa-mention-name' }, item.label),
                                    item.multiDevice && item.deviceId && h('span', { className: 'kode-pa-mention-device' }, `· ${item.deviceId}`)),
                                  item.fullPath && item.fullPath !== item.label && h('div', { className: 'kode-pa-mention-tagline' }, item.fullPath)),
                                h('span', { className: 'kode-pa-mention-meta' }, kodeT('工作区')))
                            }))
                        : h('div', { className: 'kode-pa-mention-empty' }, kodeT('未找到匹配的伙伴或工作区'))),
                    h('textarea', {
                      ref: textareaRef,
                      className: 'kode-pa-textarea',
                      value: draft,
                      placeholder: kodeT('向 PA 下发任务、核对待拍板提案或跨设备协调，/ 调用指令，@ 伙伴或工作区'),
                      onChange: event => {
                        const val = event.target.value
                        const pos = event.target.selectionStart ?? val.length
                        setDraft(val)
                        setCaretPos(pos)
                        setMentionDismissedStart(null)
                        setMentionActiveIdx(0)
                      },
                      onSelect: event => {
                        setCaretPos(event.target.selectionStart ?? draft.length)
                      },
                      onKeyDown: event => {
                        if (mentionOpen && !event.isComposing) {
                          if (event.key === 'ArrowDown' && mentionItems.length > 0) {
                            event.preventDefault()
                            setMentionActiveIdx(idx => (idx + 1) % mentionItems.length)
                            return
                          }
                          if (event.key === 'ArrowUp' && mentionItems.length > 0) {
                            event.preventDefault()
                            setMentionActiveIdx(idx => (idx - 1 + mentionItems.length) % mentionItems.length)
                            return
                          }
                          if (event.key === 'Enter' && !event.shiftKey && mentionItems.length > 0) {
                            event.preventDefault()
                            selectMentionItem(mentionItems[clampedMentionIdx])
                            return
                          }
                          if (event.key === 'Escape') {
                            event.preventDefault()
                            setMentionDismissedStart(mentionTrigger?.start ?? null)
                            return
                          }
                        }
                        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
                          event.preventDefault()
                          void sendMessage()
                        }
                      },
                    }),
                    h('div', { className: 'kode-pa-comp-bar' },
                      h('div', { className: 'kode-pa-comp-left' },
                        // + quick insert menu
                        h('div', { className: 'kode-pa-plus-wrap', ref: plusWrapRef },
                          h('button', {
                            type: 'button',
                            className: 'kode-pa-comp-icon-btn',
                            title: kodeT('快捷插入上下文或指令'),
                            'aria-label': kodeT('快捷插入上下文或指令'),
                            'aria-expanded': plusMenuOpen,
                            onClick: () => setPlusMenuOpen(open => !open),
                          }, paSvgIcon(['M12 5v14', 'M5 12h14'], 14)),
                          plusMenuOpen && h('div', { className: 'kode-pa-plus-menu', role: 'menu' },
                            h('button', {
                              type: 'button',
                              role: 'menuitem',
                              className: 'kode-pa-plus-item',
                              onClick: () => insertComposerSnippet(kodeT('请核对当前 {n} 条待拍板提案并给出建议：', { n: totalPendingCount })),
                            }, h('span', null, kodeT('插入待拍板摘要'))),
                            h('button', {
                              type: 'button',
                              role: 'menuitem',
                              className: 'kode-pa-plus-item',
                              onClick: () => insertComposerSnippet(kodeT('请同步当前 {n} 台在线设备的伙伴状态：', { n: onlineCount || devices.length })),
                            }, h('span', null, kodeT('插入设备与伙伴状态'))),
                            h('button', {
                              type: 'button',
                              role: 'menuitem',
                              className: 'kode-pa-plus-item',
                              onClick: () => insertComposerSnippet('/'),
                            }, h('span', null, kodeT('调用 / 指令'))),
                            h('button', {
                              type: 'button',
                              role: 'menuitem',
                              className: 'kode-pa-plus-item',
                              onClick: () => insertComposerSnippet('@'),
                            }, h('span', null, kodeT('@ 提及伙伴或工作区'))),
                            devices.length > 1 && h(React.Fragment, null,
                              h('div', { className: 'kode-pa-plus-divider' }),
                              h('label', { className: 'kode-pa-plus-device' },
                                h('span', null, kodeT('目标设备')),
                                h('select', {
                                  className: 'kode-pa-select',
                                  value: targetDevice,
                                  'aria-label': kodeT('目标设备'),
                                  onChange: event => setTargetDevice(event.target.value),
                                },
                                  h('option', { value: '' }, kodeT('自动选择主设备')),
                                  ...devices.map(d => h('option', { key: d.device_id, value: d.device_id }, d.device_id))))))),

                        // Runtime (Backend) lightweight native chip selector
                        h('label', { className: 'kode-pa-chip-picker', title: `${kodeT('运行时')} · ${effectiveBackend || kodeT('默认运行时')}` },
                          h('span', { className: 'kode-pa-chip-icon' }, paSvgIcon(['M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z', 'M12 8v4l2.5 2.5'], 13)),
                          h('select', {
                            className: 'kode-pa-chip-select',
                            'data-pa-runtime': 'backend',
                            'aria-label': kodeT('切换运行时'),
                            value: effectiveBackend,
                            disabled: runtimeBusy || unavailable || (!backendCatalog.options.length && !effectiveBackend),
                            onChange: event => void applyRuntimeUpdate({ backendKey: event.target.value }),
                          },
                            backendCatalog.options.length > 0
                              ? backendCatalog.options.map(item => h('option', { key: item.key, value: item.key }, item.label))
                              : h('option', { value: '' }, kodeT('默认运行时'))),
                          h('span', { className: 'kode-pa-chip-chevron', 'aria-hidden': 'true' }, paSvgIcon('M6 9l6 6 6-6', 11))),

                        // Model lightweight native chip selector
                        h('label', { className: 'kode-pa-chip-picker ghost', title: `${kodeT('模型')} · ${effectiveModel || kodeT('默认模型')}` },
                          h('select', {
                            className: 'kode-pa-chip-select',
                            'data-pa-runtime': 'model',
                            'aria-label': kodeT('切换模型'),
                            value: effectiveModel,
                            disabled: runtimeBusy || unavailable || (!modelCatalog.options.length && !effectiveModel),
                            onChange: event => void applyRuntimeUpdate({ backendKey: effectiveBackend || undefined, model: event.target.value }),
                          },
                            modelCatalog.options.length > 0
                              ? modelCatalog.options.map(item => h('option', { key: item.id, value: item.id }, item.label))
                              : h('option', { value: '' }, kodeT('默认模型'))),
                          h('span', { className: 'kode-pa-chip-chevron', 'aria-hidden': 'true' }, paSvgIcon('M6 9l6 6 6-6', 11)))),

                      h('div', { className: 'kode-pa-comp-right' },
                        voiceStatus && h('span', { className: 'kode-pa-voice-hint', role: 'status' }, voiceStatus),
                        h('button', {
                          type: 'button',
                          className: 'kode-pa-comp-icon-btn borderless',
                          title: voiceActive ? kodeT('停止听写') : kodeT('语音输入'),
                          'aria-label': voiceActive ? kodeT('停止听写') : kodeT('语音输入'),
                          'aria-pressed': voiceActive,
                          onMouseDown: event => event.preventDefault(),
                          onClick: () => void toggleVoiceInput(),
                        }, typeof IconMicrophoneOutlineRegular !== 'undefined' && IconMicrophoneOutlineRegular
                          ? h(IconMicrophoneOutlineRegular, { size: 17 })
                          : paSvgIcon(['M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3'], 15)),
                        isRunning
                          ? h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn stop',
                              title: kodeT('停止生成'),
                              'aria-label': kodeT('停止生成'),
                              onClick: () => void interruptStream(),
                            }, h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'currentColor', 'aria-hidden': true },
                              h('rect', { x: 2, y: 2, width: 8, height: 8, rx: 1.5 })))
                          : h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn',
                              title: kodeT('发送'),
                              'aria-label': kodeT('发送'),
                              disabled: busy || !draft.trim(),
                              onClick: () => void sendMessage(),
                            }, paSvgIcon(['M12 19V5', 'M6 11l6-6 6 6'], 15))))))))),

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
                    const categoryBadge = resolvePaProposalCategoryBadge(proposal)
                    return h('article', {
                      key: `pa:${proposal.id}`,
                      className: `kode-pa-prop-card ${isDiscussing ? 'highlighted' : ''}`.trim(),
                    },
                      h('div', { className: 'kode-pa-prop-meta' },
                        h('span', { className: 'kode-pa-prop-src' },
                          h('span', { className: `kode-pa-dot ${isPending ? 'amber' : 'offline'}`.trim() }),
                          h('span', null, proposal.target_device_id || 'PA'),
                          categoryBadge && h('span', { className: 'kode-pa-hairline-tag' }, kodeT(categoryBadge.label))),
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

        // Tab 3: Partners (Cross-device Online Status & Real Partner Roster)
        activeTab === 'partners' && h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('伙伴') },
          h('div', { className: 'kode-pa-tab-inner' },
            h('div', { className: 'kode-pa-pane-head' },
              h('div', { className: 'kode-pa-pane-title' },
                kodeT('伙伴看板'),
                h('span', { className: 'kode-pa-tab-count' }, totalPartnerCount > 0 ? totalPartnerCount : devices.length)),
              h('span', { className: 'kode-pa-pane-sub' }, kodeT('跨设备伙伴状态'))),
            devices.length > 0
              ? h('div', { className: 'kode-pa-list' },
                  ...devices.map(device => {
                    const { partners, tasks, workspaces } = resolveDevicePartnerRoster(device)
                    return h('section', { key: device.device_id, className: 'kode-pa-board-card', 'data-pa-device': device.device_id },
                      h('div', { className: 'kode-pa-board-head' },
                        h('span', { className: 'kode-pa-dev-node' },
                          h('strong', null, device.device_id),
                          partners.length > 0 && h('span', { className: 'kode-pa-board-count' }, kodeT('{n} 位伙伴', { n: partners.length }))),
                        h('span', { className: `kode-pa-dev-status ${device.online ? 'online' : ''}`.trim() },
                          h('span', { className: `kode-pa-dot ${device.online ? '' : 'offline'}`.trim() }),
                          device.online ? kodeT('在线') : kodeT('离线'))),
                      partners.length > 0
                        ? h('div', { className: 'kode-pa-board-grid' },
                            ...partners.map(partner => {
                              const dotCls = !device.online ? 'offline' : partner.status === 'busy' ? 'amber' : ''
                              const modelSig = [partner.model, partner.backend_key].filter(Boolean).join(' · ')
                              return h('button', {
                                key: partner.bot_id || partner.name,
                                type: 'button',
                                className: 'kode-pa-partner-tile',
                                'data-pa-partner': partner.bot_id || partner.name,
                                onClick: () => commandPartner(partner.name, device.device_id),
                              },
                                h('div', { className: 'kode-pa-partner-top' },
                                  h('span', { className: 'kode-pa-partner-identity' },
                                    h('span', { className: `kode-pa-dot ${dotCls}`.trim() }),
                                    h('span', { className: 'kode-pa-partner-name' }, partner.name)),
                                  h('span', { className: 'kode-pa-partner-right' },
                                    h('span', { className: 'kode-pa-partner-status' },
                                      partner.busy_tasks > 0
                                        ? kodeT('忙碌 · {n}', { n: partner.busy_tasks })
                                        : device.online ? kodeT('待命') : kodeT('离线')),
                                    h('span', { className: 'kode-pa-partner-cmd', 'aria-hidden': true }, kodeT('指挥 →')))),
                                partner.tagline && h('div', { className: 'kode-pa-partner-tagline' }, partner.tagline),
                                modelSig && h('div', { className: 'kode-pa-partner-meta' }, modelSig))
                            }))
                        : tasks.length > 0
                          ? h('div', { className: 'kode-pa-board-grid' },
                              ...tasks.map((task, idx) => h('button', {
                                key: `${task.label}-${idx}`,
                                type: 'button',
                                className: 'kode-pa-task-tile',
                                onClick: () => {
                                  setTargetDevice(device.device_id)
                                  setActiveTab('chat')
                                  insertComposerSnippet(kodeT('同步设备 {device} 上伙伴「{partner}」的最新进展：', { device: device.device_id, partner: task.label }))
                                },
                              },
                                h('div', { className: 'kode-pa-task-name' }, task.label),
                                h('div', { className: 'kode-pa-task-sub' }, task.detail || (task.idle ? kodeT('空闲') : kodeT('运行中'))))))
                          : h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无伙伴与活跃任务')),
                      partners.length > 0 && tasks.length > 0 && h('div', { className: 'kode-pa-board-tasks-wrap' },
                        h('div', { className: 'kode-pa-board-tasks-head' }, kodeT('活跃任务')),
                        h('div', { className: 'kode-pa-board-tasks-list' },
                          ...tasks.map((task, idx) => h('button', {
                            key: `${task.label}-${idx}`,
                            type: 'button',
                            className: 'kode-pa-board-task-row',
                            onClick: () => {
                              setTargetDevice(device.device_id)
                              setActiveTab('chat')
                              insertComposerSnippet(kodeT('同步设备 {device} 上伙伴「{partner}」的最新进展：', { device: device.device_id, partner: task.label }))
                            },
                          },
                            h('span', { className: 'kode-pa-board-task-label' }, task.label),
                            h('span', { className: 'kode-pa-board-task-state' }, task.idle ? kodeT('等待中') : kodeT('运行中')))))),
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
