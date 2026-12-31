  // PA Native Cockpit & Cognitive Profile (Plan A — Native Top Tabs + 100% Native DSH Chat).
  const PA_API_BASE = '/api/kode/pa'
  const DEFAULT_PA_NAME = 'Kira'
  const DEFAULT_PA_AVATAR = 'gallery/Kode娘'

  const PA_TABS = [
    { id: 'chat', label: '对话' },
    { id: 'inbox', label: '收件箱' },
    { id: 'partners', label: '伙伴' },
    // i18n-allow-next-line: PA tab labels are dictionary keys rendered via kodeT(tab.label)
    { id: 'memory', label: '偏好与标准' },
    { id: 'alter', label: '替身' },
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
    verification_dod: '验证规则补丁',
    delegation_route_revision: '路由规则修订',
    evolution_revert_or_tune: '进化回滚 / 调优',
    'pa-dod': '验证规则补丁',
    'delegation-roles': '路由规则修订',
    architecture_smell: '架构重构提案',
    inspection: '巡检提案',
  }

  const PA_STYLES = `
  :root {
    --pa-canvas: var(--dsw-alias-bg-canvas, var(--dsw-alias-bg-base, #FFFFFF));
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
    --pa-canvas: var(--dsw-alias-bg-canvas, var(--dsw-alias-bg-base, #151517));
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
    padding: 24px 24px 16px;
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
    margin: 0; min-width: 0; padding: 16px 20px; border: 1px solid var(--pa-border);
    border-radius: 14px; background: color-mix(in srgb, var(--pa-surface) 82%, transparent);
    backdrop-filter: blur(16px); overflow-wrap: anywhere;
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
    align-items: flex-start;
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
    .kode-pa-chat-scroll { padding: 16px 24px 12px; }
    .kode-pa-composer-dock { padding: 8px 8px 14px; }
    .kode-pa-tab-scroll { padding: 16px 14px 22px; }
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
    --kode-scene-opacity: 24%;
    --kode-scene-scrim: color-mix(in srgb, var(--kode-scene-base), transparent var(--kode-scene-opacity));
    background-image: linear-gradient(var(--kode-scene-scrim), var(--kode-scene-scrim)), var(--kode-scene-image, none);
    background-size: cover;
    background-position: center;
    background-repeat: no-repeat;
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
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
  .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell {
    background: color-mix(in srgb, var(--pa-surface) 90%, transparent);
    backdrop-filter: blur(10px);
    -webkit-backdrop-filter: blur(10px);
  }
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
  .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell,
  .kode-pa-page[data-kode-scene-motion] .kode-pa-section {
    background: color-mix(in srgb, var(--pa-surface) 95%, transparent);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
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
    background: color-mix(in srgb, var(--pa-subtle) 78%, transparent);
    backdrop-filter: blur(18px);
  }
  .kode-pa-action-card {border:1px solid var(--pa-incognito-border);border-radius:12px;padding:10px 12px;margin:6px 0;overflow-wrap:anywhere}
  .kode-pa-queue-dock span {flex:1;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
  @media (prefers-reduced-motion: reduce) {
    .kode-pa-page *, .kode-pa-switch, .kode-pa-switch::after { transition: none; animation: none; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .kode-pa-section,
    .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell {
      background: var(--pa-surface);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-queue-dock {
      background: var(--pa-subtle);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  @media (prefers-contrast: more) {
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
    .kode-pa-page[data-kode-scene-motion] .kode-pa-section,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene] .kode-pa-composer-shell,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-suggestion-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-action-card,
    .kode-pa-chat-panel[data-kode-scene][data-kode-scene-motion] .kode-pa-composer-shell {
      background: var(--pa-surface);
      border: 1px solid var(--pa-border);
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-queue-dock {
      background: var(--pa-subtle);
      border: 1px solid var(--pa-border);
      border-bottom: 0;
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
    .kode-pa-topbar { border-bottom: 1px solid var(--pa-border); }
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

  function paPendingTotal(state) {
    const proposals = Number(state?.pending_proposals_count ?? 0)
    return Number.isFinite(proposals) ? Math.max(0, proposals) : 0
  }

  function paOfflineQueueCount(state) {
    const n = Number(state?.pending_inbox_count)
    return Number.isFinite(n) ? Math.max(0, n) : 0
  }

  function isSessionPaPrivate(profile, sessionId, aliases) {
    if (!sessionId || !Array.isArray(profile?.private_scopes)) return false
    const ids = new Set([String(sessionId)])
    if (Array.isArray(aliases)) {
      for (const alias of aliases) {
        if (alias != null && String(alias).trim()) ids.add(String(alias).trim())
      }
    }
    return profile.private_scopes.some(scope =>
      scope && scope.scope_kind === 'session' && ids.has(String(scope.scope_id ?? '')) && Boolean(scope.pa_private))
  }

  function buildPrivateScopeUpdate(profile, sessionId, paPrivate, aliases) {
    const primary = String(sessionId)
    const scopes = [{ scope_kind: 'session', scope_id: primary, pa_private: Boolean(paPrivate) }]
    if (!paPrivate && Array.isArray(aliases) && Array.isArray(profile?.private_scopes)) {
      const aliasSet = new Set(aliases.map(id => String(id ?? '').trim()).filter(id => id && id !== primary))
      for (const scope of profile.private_scopes) {
        const id = String(scope?.scope_id ?? '')
        if (scope?.scope_kind === 'session' && scope.pa_private && aliasSet.has(id)) {
          aliasSet.delete(id)
          scopes.push({ scope_kind: 'session', scope_id: id, pa_private: false })
        }
      }
    }
    return {
      expected_version: profile?.version ?? 0,
      private_scopes: scopes,
    }
  }

  function paInboxReviewCount(state, localTasks) {
    const ids = new Set(state?.snapshot?.pending_proposals ?? [])
    const local = new Set((localTasks ?? []).map(task => task.id))
    for (const id of ids) local.delete(id)
    return paPendingTotal(state) + local.size
  }

  function isPaReflection(row) {
    const proposal = row.payload?.proposal ?? row.payload
    return row.id?.startsWith('task-pa-') &&
      ['architecture_smell', 'verification_dod'].includes(row.category ?? proposal?.category) &&
      Array.isArray(proposal?.evidence?.commits)
  }

  function paInboxGroups(proposals, tasks) {
    const primary = []
    const reflections = []
    for (const row of [...proposals, ...tasks]) {
      const group = isPaReflection(row) ? reflections : primary
      group.push(row)
    }
    return { primary, reflections }
  }

  function PaReflectionGroup({ rows, renderCard }) {
    const [open, setOpen] = useState(false)
    const counts = new Map()
    let latest = 0
    for (const row of rows) {
      const category = row.category ?? row.payload?.proposal?.category ?? row.payload?.category
      counts.set(category, (counts.get(category) || 0) + 1)
      latest = Math.max(latest, Number(row.created_at_ms || row.updated || row.updated_at_ms) || 0)
    }
    const summary = [paFormatTime(latest), ...Array.from(counts, ([category, n]) =>
      kodeT(PA_EVOLUTION_CATEGORY_LABELS[category]) + ' ' + n)].filter(Boolean).join(' · ')
    return h('section', { className: 'kode-pa-reflections' },
      h('button', {
        type: 'button', className: 'kode-pa-inbox-toggle',
        'aria-expanded': open, onClick: () => setOpen(value => !value),
      }, h(IconChevronRightOutlineRegular, { size: 16 }), h(IconClockOutlineRegular, { size: 16 }),
      kodeT('每日深度复盘'), h('span', { className: 'kode-pa-tab-count' }, rows.length),
      h('span', { className: 'kode-pa-inbox-summary', title: summary }, summary)),
      open && h('div', { className: 'kode-pa-list' }, ...rows.map(renderCard)))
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
        ...(row.meta ? { meta: row.meta } : {}),
      })),
    }
  }

  function paReviewPayload(action, version) {
    return Number.isInteger(version) ? { action, expected_version: version } : { action }
  }

  function proposalDisplayTitle(proposal) {
    const p = proposal?.payload
    return p?.title || p?.proposal?.title || p?.summary || proposal?.title || (proposal?.category === 'architecture_smell' ? kodeT('架构重构提案') : proposal?.category) || proposal?.id || ''
  }

  function proposalDisplayDesc(proposal) {
    const p = proposal?.payload
    const evidence = p?.proposal?.evidence ?? p?.evidence ?? proposal?.evidence
    if (evidence?.category === 'architecture_smell' && Array.isArray(evidence.commits)) {
      return [evidence.diagnosis, ...evidence.commits.map(item => item.subject)].filter(Boolean).join(' · ')
    }
    const summary = Array.isArray(evidence) ? evidence.map(item => item?.summary || item?.ref || '').filter(Boolean).join(' · ') : evidence?.summary || (typeof evidence === 'string' ? evidence : '')
    return [p?.impact || p?.proposal?.impact || p?.description || proposal?.detail, summary].filter(Boolean).join(' · ')
  }

  function resolvePaProposalCategoryBadge(proposal) {
    const p = proposal?.payload
    const action = p?.evolution_action || p?.proposal?.evolution_action || proposal?.evolution_action || ''
    if (action && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, action)) {
      return { key: action, label: PA_EVOLUTION_CATEGORY_LABELS[action], isEvolution: true }
    }
    const innerCat = typeof p?.proposal?.category === 'string' ? p.proposal.category.trim() : ''
    const cat = typeof proposal?.category === 'string' && proposal.category.trim() ? proposal.category.trim() : innerCat
    if (cat && Object.hasOwn(PA_EVOLUTION_CATEGORY_LABELS, cat)) {
      return { key: cat, label: PA_EVOLUTION_CATEGORY_LABELS[cat], isEvolution: true }
    }
    return cat ? { key: cat, label: cat, isEvolution: false } : null
  }

  function formatPaEvalMetricValue(kind, value) {
    const num = Number(value)
    if (!Number.isFinite(num)) return '—'
    if (kind === 'tokens') {
      if (Math.abs(num) >= 1000) return `${(num / 1000).toFixed(1)}k`
      return String(Math.round(num))
    }
    return `${(num * 100).toFixed(1)}%`
  }

  function buildPaRevisionMetricRows(baseline, observed) {
    const defs = [
      { key: 'rework_rate', label: '返工率', kind: 'rate', lowerBetter: true },
      { key: 'first_pass_approval_rate', label: '首次通过率', kind: 'rate', lowerBetter: false },
      { key: 'user_correction_rate', label: '用户纠正率', kind: 'rate', lowerBetter: true },
      { key: 'effective_tokens_per_resolved', label: '每结案有效 Token', kind: 'tokens', lowerBetter: true },
    ]
    return defs.map(def => {
      const hasBase = baseline && Number.isFinite(Number(baseline[def.key]))
      const hasObs = observed && Number.isFinite(Number(observed[def.key]))
      const baseNum = hasBase ? Number(baseline[def.key]) : null
      const obsNum = hasObs ? Number(observed[def.key]) : null
      const baseText = hasBase ? formatPaEvalMetricValue(def.kind, baseNum) : '—'
      const obsText = hasObs ? formatPaEvalMetricValue(def.kind, obsNum) : null
      let deltaText = ''
      let trend = 'neutral'
      if (hasBase && hasObs) {
        const diff = obsNum - baseNum
        const eps = def.kind === 'tokens' ? 1 : 0.0005
        if (Math.abs(diff) >= eps) {
          const improved = def.lowerBetter ? diff < 0 : diff > 0
          trend = improved ? 'improved' : 'regressed'
          const sign = diff > 0 ? '+' : '-'
          deltaText = `${sign}${formatPaEvalMetricValue(def.kind, Math.abs(diff))}`
        } else {
          deltaText = '持平'
        }
      }
      return {
        key: def.key,
        label: def.label,
        baseText,
        obsText,
        deltaText,
        trend,
      }
    })
  }

  function resolvePaRevisionLifecycleMeta(lifecycle) {
    const key = String(lifecycle ?? 'trial').toLowerCase()
    if (key === 'validated') return { key: 'validated', label: '已验证 · Validated', dot: 'accent' }
    if (key === 'reverted') return { key: 'reverted', label: '已回滚 · Reverted', dot: 'offline' }
    return { key: 'trial', label: '试用评估 · Trial', dot: 'amber' }
  }

  function resolvePaRevisionKindLabel(kind) {
    const raw = String(kind ?? '').trim()
    if (raw === 'pa-file') return '替身档案'
    if (raw === 'pa-dod' || raw === 'verification_dod') return '验证规则'
    if (raw === 'delegation-roles' || raw === 'delegation_route_revision') return '路由规则'
    if (/^(?:pa[-_:])?(?:file[-_:])?agent(?:\.md)?$/i.test(raw)) return '替身准则 · AGENT.md'
    if (/^(?:pa[-_:])?(?:file[-_:])?sop(?:\.md)?$/i.test(raw)) return '操作流程 · SOP.md'
    return raw || '进化配置'
  }

  function extractPaProposalPatchPreview(proposal) {
    const outer = proposal?.payload && typeof proposal.payload === 'object' ? proposal.payload : {}
    const inner = outer?.proposal && typeof outer.proposal === 'object' ? outer.proposal : outer
    const category = String(proposal?.category || inner?.category || '').trim()
    const config = inner?.config ?? outer?.config
    const configMode = inner?.config_mode ?? outer?.config_mode
    const modeLabel = configMode === 'replace' ? '替换' : configMode === 'merge' ? '合并' : ''

    if (category === 'evolution_revert_or_tune' || inner?.revision_id) {
      const evidence = inner?.evidence && typeof inner.evidence === 'object' ? inner.evidence : {}
      const rows = []
      if (inner?.revision_id) rows.push({ key: 'revision', value: String(inner.revision_id) })
      if (evidence.baseline_metrics || evidence.observed_metrics) {
        const metrics = buildPaRevisionMetricRows(evidence.baseline_metrics, evidence.observed_metrics)
        for (const m of metrics.slice(0, 3)) {
          rows.push({
            key: m.label,
            value: m.obsText ? `${m.baseText} → ${m.obsText}${m.deltaText ? ` (${m.deltaText})` : ''}` : m.baseText,
          })
        }
      }
      return rows.length > 0 ? { title: '进化版本回滚 / 调优预览', modeLabel: '', rows, overflow: 0 } : null
    }

    if (config !== undefined && config !== null) {
      const rows = []
      let overflow = 0
      if (Array.isArray(config)) {
        const limit = 5
        overflow = Math.max(0, config.length - limit)
        for (const item of config.slice(0, limit)) {
          if (item && typeof item === 'object') {
            if (category === 'verification_dod' || item.rule || item.task_type) {
              rows.push({
                key: String(item.task_type || item.id || 'rule'),
                value: String(item.rule || item.description || JSON.stringify(item)),
              })
            } else if (category === 'delegation_route_revision' || item.role || item.bot_id || item.keywords) {
              const parts = [
                item.bot_id ? kodeT('伙伴 {id}', { id: item.bot_id }) : '',
                item.model ? kodeT('模型 {model}', { model: item.model }) : '',
                item.description || item.summary || item.prompt || (Array.isArray(item.keywords) ? item.keywords.join(', ') : ''),
              ].filter(Boolean)
              rows.push({
                key: String(item.name || item.id || item.role || 'route'),
                value: parts.join(' · ') || JSON.stringify(item),
              })
            } else {
              const label = String(item.id || item.name || item.key || item.task_type || 'item')
              const summary = item.rule || item.value || item.description || item.summary || JSON.stringify(item)
              rows.push({ key: label, value: String(summary) })
            }
          } else {
            rows.push({ key: 'item', value: String(item) })
          }
        }
      } else if (typeof config === 'object') {
        const entries = Object.entries(config)
        const limit = 6
        overflow = Math.max(0, entries.length - limit)
        for (const [k, v] of entries.slice(0, limit)) {
          rows.push({ key: k, value: typeof v === 'string' ? v : JSON.stringify(v) })
        }
      } else {
        rows.push({ key: 'config', value: String(config) })
      }
      const title = category === 'verification_dod'
        ? '验证规则补丁预览'
        : category === 'delegation_route_revision'
          ? '路由规则补丁预览'
          : '配置补丁预览'
      return rows.length > 0 ? { title, modeLabel: modeLabel || '合并', rows, overflow } : null
    }

    const evolution = inner?.evolution && typeof inner.evolution === 'object' ? inner.evolution : null
    if (evolution) {
      const rows = []
      if (evolution.action) rows.push({ key: 'action', value: String(evolution.action) })
      if (evolution.bot_id || evolution.name) rows.push({ key: 'partner', value: String(evolution.name || evolution.bot_id) })
      if (evolution.model) rows.push({ key: 'model', value: String(evolution.model) })
      if (evolution.tagline || evolution.summary) rows.push({ key: 'summary', value: String(evolution.tagline || evolution.summary) })
      if (Array.isArray(evolution.entries) && evolution.entries.length > 0) {
        rows.push({ key: 'memory', value: String(evolution.entries[0]?.content || evolution.entries[0] || '') })
      }
      return rows.length > 0 ? { title: '伙伴进化补丁预览', modeLabel: '', rows, overflow: 0 } : null
    }

    return null
  }

  function shouldPaAutoScrollToBottom({ force = false, scrollTop = 0, clientHeight = 0, scrollHeight = 0, threshold = 96 } = {}) {
    if (force) return true
    if (scrollHeight <= clientHeight) return true
    return (scrollHeight - (scrollTop + clientHeight)) <= threshold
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

  function paDeviceDisplayName(device) {
    const uuid = /^(?:urn:uuid:)?\{?(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\}?$/i
    for (const value of [device.device_name, device.name, device.label, device.hostname]) {
      const name = typeof value === 'string' ? value.trim() : ''
      if (name && !uuid.test(name) && !/^(local|node|device)-[a-f0-9-]{16,}$/i.test(name)) return name
    }
    const id = String(device.device_id ?? '').trim()
    return id.length > 12 ? id.slice(0, 8) + '…' : id || 'Device'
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
      ? device.workspaces.map(ws => String(ws ?? '').trim()).filter(ws => ws && !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(ws))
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
    if (error.message?.includes('pa_attachments_offline')) return kodeT('主设备离线时暂不支持发送附件')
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

  function isPartnerOwnedSession(sessionId, { roster, catalogById, treeLinks } = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid) return false
    const ownerBot = typeof botOfSession === 'function'
      ? botOfSession(roster, sid, catalogById, treeLinks)
      : (Array.isArray(roster?.bots)
        ? roster.bots.find(bot => bot && (
          (bot.main_session_id != null && String(bot.main_session_id) === sid)
          || (Array.isArray(bot.sessions) && bot.sessions.some(row => row && String(row.id) === sid))
        ))
        : undefined)
    return Boolean(ownerBot)
  }

  // Strictly main PA session aliases for profile private_scopes read/write; never includes incognitoSessionId.
  function resolvePaSessionAliases({ paState, receipt, catalogById, directorySessions } = {}) {
    const aliases = new Set()
    const add = value => {
      const text = typeof value === 'string' ? value.trim() : (value != null ? String(value).trim() : '')
      if (text) aliases.add(text)
    }
    const paSessionId = resolvePaSessionId(paState, receipt)
    const cursorId = normalizePaSessionId(paState?.pa_state?.active_session_cursor)
    const sessionDto = receipt?.session ?? paState?.pa_state?.active_session ?? paState?.session ?? null
    add(paSessionId)
    add(cursorId)
    add(paState?.pa_state?.runtime_session_id)
    add(paState?.pa_state?.active_runtime_session_id)
    add(paState?.pa_state?.active_session_uuid)
    add(paState?.pa_state?.session_uuid)
    add(receipt?.runtime_session_id)
    add(receipt?.session_uuid)
    add(sessionDto?.runtime_session_id)
    add(sessionDto?.session_uuid)
    add(resolvePaOpenSessionTarget(sessionDto, paSessionId))
    add(resolveNativePaSessionTarget(catalogById, sessionDto, paSessionId))
    if (cursorId && cursorId !== paSessionId) {
      add(resolveNativePaSessionTarget(catalogById, null, cursorId))
    }
    if (Array.isArray(directorySessions) && sessionDto?.native_thread_id) {
      const threadId = String(sessionDto.native_thread_id)
      for (const row of directorySessions) {
        if (row?.id && String(row.nativeThreadId ?? '') === threadId) {
          add(row.id)
        }
      }
    }
    return [...aliases]
  }

  function resolvePaIncognitoAliases({ incognitoSessionId, incognitoRuntimeSessionId, catalogById } = {}) {
    if (!incognitoSessionId && !incognitoRuntimeSessionId) return []
    const aliases = new Set()
    const raw = incognitoSessionId != null ? String(incognitoSessionId).trim() : ''
    if (raw) aliases.add(raw)
    const runtimeRaw = incognitoRuntimeSessionId != null ? String(incognitoRuntimeSessionId).trim() : ''
    if (runtimeRaw) aliases.add(runtimeRaw)
    if (raw) {
      const nativeId = resolveNativePaSessionTarget(catalogById, null, raw)
      if (nativeId) aliases.add(nativeId)
    }
    return [...aliases]
  }

  function resolvePaPrivacySessionKind(sessionId, options = {}) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : (sessionId != null ? String(sessionId).trim() : '')
    if (!sid) return null
    const host = options.host ?? 'local'
    if (host !== 'local') return null
    if (isPartnerOwnedSession(sid, options)) return null
    if (resolvePaIncognitoAliases(options).includes(sid)) return 'incognito'
    if (resolvePaSessionAliases(options).includes(sid)) return 'main'
    return null
  }

  function isPaConversationSession(sessionId, options = {}) {
    return resolvePaPrivacySessionKind(sessionId, options) !== null
  }

  function buildPaMessageRequest({ text, attachments, mode, clientMsgId, contextProposalId, targetDeviceId, model, backendKey, reasoningEffort }) {
    const body = {
      text: String(text ?? '').trim(),
      client_msg_id: String(clientMsgId ?? '').trim(),
    }
    if (attachments?.length) body.attachments = attachments
    if (mode === 'queue' || mode === 'steer') body.mode = mode
    if (contextProposalId) body.context_proposal_id = String(contextProposalId)
    if (targetDeviceId) body.target_device_id = String(targetDeviceId)
    if (model) body.model = String(model)
    if (backendKey) body.backend_key = String(backendKey)
    if (reasoningEffort) body.reasoning_effort = String(reasoningEffort)
    return body
  }

  function buildPaRuntimeUpdateRequest({ backendKey, model, reasoningEffort }) {
    const body = {}
    if (typeof backendKey === 'string' && backendKey.trim()) body.backend_key = backendKey.trim()
    if (typeof model === 'string' && model.trim()) body.model = model.trim()
    if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) body.reasoning_effort = reasoningEffort.trim()
    return body
  }

  function buildPaModelSwitchRequest(paSessionId, model, reasoningEffort) {
    const normalized = normalizePaSessionId(paSessionId)
    if (!normalized) throw new Error('PA session id required')
    return {
      session_id: Number(normalized),
      kind: 'model',
      payload: {
        model: String(model),
        ...(typeof reasoningEffort === 'string' && reasoningEffort.trim() ? { reasoning_effort: reasoningEffort.trim() } : {}),
      },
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
    const requested = (typeof currentBackendKey === 'string' && currentBackendKey.trim())
      || defaultMatch?.key
      || options[0]?.key
      || ''

    const current = requested.startsWith('dsh:') && !seen.has(requested) ? requested.slice(4) : requested
    if (current && !seen.has(current)) {
      options.unshift({ key: current, profileId: current, label: current })
    }
    const activeOption = options.find(opt => opt.key === current) ?? options[0] ?? null
    return { options, current, activeProfileId: activeOption?.profileId ?? '' }
  }

  // Reasoning effort ids are advertised by the selected model in the agent
  // directory; never hardcode a tier enum (same contract as ModelControl).
  function paReasoningEfforts(item) {
    const rows = Array.isArray(item?.reasoningEfforts) ? item.reasoningEfforts
      : Array.isArray(item?.supportedReasoningEfforts) ? item.supportedReasoningEfforts : []
    const seen = new Set()
    const options = []
    for (const row of rows) {
      const id = typeof row === 'string' ? row.trim()
        : typeof row?.id === 'string' ? row.id.trim()
          : typeof row?.reasoningEffort === 'string' ? row.reasoningEffort.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({ id, label: (typeof row?.name === 'string' && row.name.trim())
        || (typeof row?.label === 'string' && row.label.trim()) || id })
    }
    return options
  }

  function resolvePaEffortOptions(modelCatalog, requestedEffort) {
    const active = Array.isArray(modelCatalog?.options)
      ? modelCatalog.options.find(item => item.id === modelCatalog.current)
      : null
    const options = paReasoningEfforts(active)
    const defaultEffort = typeof active?.defaultReasoningEffort === 'string' ? active.defaultReasoningEffort.trim() : ''
    const requested = typeof requestedEffort === 'string' ? requestedEffort.trim() : ''
    const current = options.some(row => row.id === requested) ? requested
      : options.some(row => row.id === defaultEffort) ? defaultEffort : ''
    return { options, current, defaultEffort }
  }

  function resolvePaModelOptions(directoryData, currentModel) {
    const catalog = Array.isArray(directoryData?.models) ? directoryData.models : []
    const seen = new Set()
    const options = []
    for (const item of catalog) {
      const id = typeof item?.id === 'string' ? item.id.trim() : ''
      if (!id || seen.has(id)) continue
      seen.add(id)
      options.push({
        id,
        label: (item.name && String(item.name).trim()) || id,
        reasoningEfforts: paReasoningEfforts(item),
        ...(typeof item.defaultReasoningEffort === 'string' && item.defaultReasoningEffort.trim()
          ? { defaultReasoningEffort: item.defaultReasoningEffort.trim() } : {}),
      })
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
    const raw = String(text ?? '').replace(/<(pa-profile-delta|pa-profile-full|pa-task-reconcile|pa-reflection)\b[^>]*>[\s\S]*?<\/\1>\s*/g, '')
    const match = /^Proposal context:[ \t]*([^\r\n]+)(?:\r?\n\s*|$)([\s\S]*)$/.exec(raw)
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
          meta: payload.meta ?? prior?.meta,
          relay: payload.relay ?? prior?.relay ?? null,
          ...(prior?.hasExtras || payload.tool_use || payload.attachments?.length || payload.tools?.length ||
            Array.isArray(payload.content) ? { hasExtras: true } : {}),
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
          relayTool: payload.relay_tool ?? prior?.relayTool ?? null,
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
    }).filter(row => row.role !== 'user' || row.kind !== 'message' || row.text.trim())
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
    const envelopes = []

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
        let relay = row.relay
        if (relay?.from_session) {
          relay = { ...relay, id: relay.message_id, replyTo: relay.reply_to, address: relay.from_node + '/' + relay.from_session }
        }
        if (!relay?.address && lastUserText.startsWith('Kode session message ')) {
          const match = kodeRelayPattern.exec(lastUserText.trim().replace(/\r\n/g, '\n'))
          if (match) relay = { id: match[1], address: match[2], replyTo: match[3], ...relayTitlePrefix(match[4]) }
        }
        if (relay?.address && typeof relay.content === 'string') {
          relay = { ...relay, content: relay.content.replace(/\r?\n\r?\n\[PA delivery audit\][\s\S]*$/, '') }
          envelopes.push([lastUserText, relay.content])
          lastUserText = ''
          turns.push({ kind: 'relay', id: row.id ?? row.key, relay, ts: row.ts })
          continue
        }
        envelopes.length = 0
        turns.push({ kind: 'user', id: row.id ?? row.key, meta: row.meta, text: row.text ?? '', proposalId: row.proposalId ?? null, ts: row.ts ?? 0 })
        continue
      }
      if (envelopes.length && row.kind === 'message' && ['pa', 'assistant'].includes(row.role) && !row.hasExtras &&
          !row.streaming && !row.thinking && !row.reasoning && !row.tool_use &&
          !row.tools?.length && !row.attachments?.length && !Array.isArray(row.content)) {
        const index = envelopes.findIndex(values => values.some(text => text && matchesRelayEcho(row.text ?? '', text)))
        if (index >= 0) {
          envelopes.splice(index, 1)
          continue
        }
      }
      envelopes.length = 0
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

  async function paRequest(path, { method = 'GET', body, signal, keepalive = false } = {}) {
    const options = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      keepalive,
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

  // Shared lightweight PA summary store for sidebar card, badge and session privacy switch.
  let paSummarySnap = { state: null, config: null, profile: null, lastReceipt: null, incognitoSessionId: null, incognitoRuntimeSessionId: null, streaming: false, unavailable: false, loaded: false, transientError: false }
  let requestedPaTab = null
  let requestedActivityQuote = null
  function discussActivity(quote) {
    requestedActivityQuote = quote
    requestedPaTab = 'chat'
    window.dispatchEvent(new CustomEvent('kode-pa-open-tab', { detail: { tab: 'chat' } }))
    openPaPage?.()
  }
  const paSummaryListeners = new Set()
  let paSummaryInFlight = null
  const PA_SUMMARY_RETRY_DELAYS = [1500, 3000, 6000, 12000, 24000]
  let paSummaryRetryTimer = null
  let paSummaryRetryAttempts = 0
  let paSummaryWantProfile = false
  function clearPaSummaryRetry() {
    if (paSummaryRetryTimer !== null) {
      clearTimeout(paSummaryRetryTimer)
      paSummaryRetryTimer = null
    }
  }
  function schedulePaSummaryRetry({ includeProfile = false } = {}) {
    if (includeProfile) paSummaryWantProfile = true
    if (paSummarySnap.unavailable || paSummaryListeners.size === 0) return
    if (paSummaryRetryTimer !== null || paSummaryRetryAttempts >= PA_SUMMARY_RETRY_DELAYS.length) return
    const delay = PA_SUMMARY_RETRY_DELAYS[paSummaryRetryAttempts++]
    paSummaryRetryTimer = setTimeout(() => {
      paSummaryRetryTimer = null
      if (paSummarySnap.unavailable || paSummaryListeners.size === 0) return
      void refreshPaSummary({ includeProfile: paSummaryWantProfile })
    }, delay)
    paSummaryRetryTimer?.unref?.()
  }
  function publishPaSummary(patch) {
    paSummarySnap = { ...paSummarySnap, ...patch }
    for (const listener of paSummaryListeners) listener()
  }
  function publishPaIdentityConfig(config) {
    if (!config || typeof config !== 'object') return
    const prevState = paSummarySnap.state
    const nextState = prevState ? {
      ...prevState,
      name: config.name,
      avatar: config.avatar ?? null,
      avatar_image: config.avatar_image ?? null,
      sop_rules_count: config.sop_rules_count ?? prevState.sop_rules_count,
      ...(prevState.pa_state ? {
        pa_state: {
          ...prevState.pa_state,
          name: config.name,
          avatar: config.avatar ?? null,
          avatar_image: config.avatar_image ?? null,
          sop_rules_count: config.sop_rules_count ?? prevState.pa_state.sop_rules_count,
        },
      } : {}),
    } : prevState
    publishPaSummary({ config, state: nextState })
  }
  function resolvePaIdentity(state, config) {
    const rawName = config?.name ?? state?.name ?? state?.pa_state?.name ?? ''
    const name = typeof rawName === 'string' && rawName.trim() ? rawName.trim() : DEFAULT_PA_NAME
    const hasConfigAvatar = Boolean(config && Object.prototype.hasOwnProperty.call(config, 'avatar'))
    const hasStateAvatar = Boolean(state && Object.prototype.hasOwnProperty.call(state, 'avatar'))
    const hasNestedAvatar = Boolean(state?.pa_state && Object.prototype.hasOwnProperty.call(state.pa_state, 'avatar'))
    const rawAvatar = hasConfigAvatar
      ? config.avatar
      : hasStateAvatar
        ? state.avatar
        : hasNestedAvatar
          ? state.pa_state.avatar
          : DEFAULT_PA_AVATAR
    const avatar = typeof rawAvatar === 'string' && rawAvatar.trim() ? rawAvatar.trim() : null
    const avatarImage = (config && Object.prototype.hasOwnProperty.call(config, 'avatar_image')
      ? config.avatar_image
      : (state && Object.prototype.hasOwnProperty.call(state, 'avatar_image')
        ? state.avatar_image
        : state?.pa_state?.avatar_image)) ?? null
    const rawSop = config?.sop_rules_count ?? state?.sop_rules_count ?? state?.pa_state?.sop_rules_count ?? 0
    const sopRulesCount = Number.isFinite(Number(rawSop)) && Number(rawSop) > 0 ? Math.floor(Number(rawSop)) : 0
    return { name, avatar, avatarImage, sopRulesCount }
  }
  function paAsPartnerSubject(summary) {
    const identity = resolvePaIdentity(summary?.state, summary?.config)
    return { ...identity, id: 'pa', kind: 'pa', avatar_image: identity.avatarImage,
      main_session_id: resolvePaSessionId(summary?.state) }
  }

  function buildPaIdentityUpdate(config, { name, avatar } = {}) {
    const body = {}
    if (name !== undefined) body.name = String(name ?? '').trim().slice(0, 80)
    if (avatar !== undefined) {
      const trimmed = typeof avatar === 'string' ? avatar.trim() : ''
      body.avatar = trimmed || null
    }
    if (Number.isInteger(config?.version)) body.expected_version = config.version
    return body
  }
  function hasPaLegacyMemoryContent(content) {
    if (typeof content !== 'string') return false
    // The seeded PA index is one H1 heading and nothing else; any line below it
    // is owner-authored content that needs a migration hint instead of an editor.
    const lines = content.split('\n')
    // i18n-allow-next-line: Match the exact persisted legacy file header in every locale.
    const seededHeading = lines[0]?.trim() === '# 长期经验与决策偏好索引'
    return lines.slice(seededHeading ? 1 : 0).join('\n').trim().length > 0
  }
  function buildPaGitUpdate(draft) {
    const inherit = Boolean(draft?.inherit_memory_remote)
    const body = {
      inherit_memory_remote: inherit,
      auto_sync: Boolean(draft?.auto_sync),
      auto_push: Boolean(draft?.auto_push),
    }
    if (!inherit) {
      const remote = String(draft?.remote ?? '').trim()
      body.remote = remote || null
      const branch = String(draft?.branch ?? '').trim()
      if (branch) body.branch = branch
    }
    return body
  }
  function formatPaGitStatusSummary(gitState, t = (text, params) => (
    params ? String(text).replace(/\{(\w+)\}/g, (_, key) => String(params[key] ?? '')) : text
  )) {
    if (!gitState) return t('正在读取 Git 同步状态…')
    const parts = []
    if (gitState.branch) parts.push(t('分支 {branch}', { branch: gitState.branch }))
    parts.push(gitState.head_sha ? `HEAD ${String(gitState.head_sha).slice(0, 7)}` : t('尚未提交'))
    if (gitState.last_sync_at_ms) {
      parts.push(t('最近同步 {time}', { time: paFormatTime(gitState.last_sync_at_ms) }))
    } else {
      parts.push(t('尚未同步'))
    }
    if (gitState.dirty) parts.push(t('有未提交变更'))
    else if (gitState.sync_pending) parts.push(t('待同步'))
    return parts.join(' · ')
  }
  function isPaTransientSummaryError(error) {
    const status = error?.status
    return !status || status >= 500 || status === 408 || status === 429
  }
  async function refreshPaSummary({ includeProfile = false } = {}) {
    if (includeProfile) paSummaryWantProfile = true
    if (paSummaryInFlight) return paSummaryInFlight
    clearPaSummaryRetry()
    const requestProfile = Boolean(includeProfile || paSummaryWantProfile || paSummarySnap.profile)
    paSummaryInFlight = (async () => {
      try {
        let profileTransientError = false
        const [stateRes, profileRes] = await Promise.all([
          paRequest('/state'),
          requestProfile
            ? paRequest('/profile').catch(err => {
              if (isPaTransientSummaryError(err)) profileTransientError = true
              return null
            })
            : Promise.resolve(null),
        ])
        if (profileRes?.data) paSummaryWantProfile = false
        if (!profileTransientError) {
          paSummaryRetryAttempts = 0
          clearPaSummaryRetry()
        }
        publishPaSummary({
          state: stateRes.data,
          config: null,
          ...(profileRes?.data ? { profile: profileRes.data } : {}),
          unavailable: false,
          loaded: true,
          transientError: profileTransientError,
        })
        if (profileTransientError) schedulePaSummaryRetry({ includeProfile: true })
        return paSummarySnap
      } catch (error) {
        if (error?.status === 404) {
          paSummaryRetryAttempts = 0
          paSummaryWantProfile = false
          clearPaSummaryRetry()
          publishPaSummary({ unavailable: true, loaded: true, transientError: false })
        } else if (isPaTransientSummaryError(error)) {
          if (!paSummarySnap.transientError || paSummarySnap.unavailable) {
            publishPaSummary({ unavailable: false, transientError: true })
          }
          schedulePaSummaryRetry({ includeProfile: requestProfile })
        }
        return paSummarySnap
      } finally {
        paSummaryInFlight = null
      }
    })()
    return paSummaryInFlight
  }
  const subscribePaSummary = listener => {
    paSummaryListeners.add(listener)
    return () => {
      paSummaryListeners.delete(listener)
      if (paSummaryListeners.size === 0 && typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
    }
  }
  const getPaSummarySnapshot = () => paSummarySnap
  function usePaSummary({ includeProfile = false } = {}) {
    const snap = useSyncExternalStore(subscribePaSummary, getPaSummarySnapshot)
    useEffect(() => {
      if (includeProfile && typeof paSummaryWantProfile === 'boolean') paSummaryWantProfile = true
      if (snap.unavailable) return
      if (!snap.loaded || (includeProfile && !snap.profile)) {
        void refreshPaSummary({ includeProfile })
      }
    }, [includeProfile, snap.loaded, snap.profile, snap.unavailable])
    useEffect(() => {
      const retryOnRecovery = () => {
        if (paSummarySnap.unavailable) return
        const needState = !paSummarySnap.loaded || paSummarySnap.transientError
        const needProfile = Boolean((includeProfile || (typeof paSummaryWantProfile === 'boolean' && paSummaryWantProfile)) && !paSummarySnap.profile)
        if (!needState && !needProfile) return
        if (typeof paSummaryRetryAttempts === 'number') paSummaryRetryAttempts = 0
        if (typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
        void refreshPaSummary({ includeProfile: Boolean(includeProfile || (typeof paSummaryWantProfile === 'boolean' && paSummaryWantProfile)) })
      }
      const notifications = typeof avatarContext === 'object'
        ? (avatarContext?.get?.('kodeNotifications') ?? avatarContext?.kodeNotifications)
        : undefined
      let prevStreamState = typeof notifications?.streamState === 'function' ? notifications.streamState('local') : undefined
      const offStream = typeof notifications?.onStreamState === 'function'
        ? notifications.onStreamState((host, nextState) => {
          if (host !== 'local') return
          const state = nextState ?? (typeof notifications.streamState === 'function' ? notifications.streamState('local') : undefined)
          const becameConnected = state === 'connected' && prevStreamState !== 'connected'
          prevStreamState = state
          if (becameConnected) retryOnRecovery()
        })
        : undefined
      const onOnline = () => { retryOnRecovery() }
      globalThis.window?.addEventListener?.('online', onOnline)
      return () => {
        offStream?.()
        globalThis.window?.removeEventListener?.('online', onOnline)
        if (paSummaryListeners.size === 0 && typeof clearPaSummaryRetry === 'function') clearPaSummaryRetry()
      }
    }, [includeProfile])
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

  function paSvgIcon(d, size = 14, strokeWidth = 1.8) {
    return h('svg', {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': true,
    }, ...(Array.isArray(d) ? d : [d]).map((path, idx) => h('path', { key: idx, d: path })))
  }

  function PaAvatar({ avatar, size = 28, preview = false, orb = true, compact = false }) {
    const custom = typeof avatar === 'string' && avatar.trim() ? avatar.trim() : null
    const radius = size >= 44 ? 13 : size >= 34 ? 10 : size >= 26 ? 8.5 : 6.5
    if (custom && typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar) && typeof botProfile === 'function') {
      return h('span', {
        className: `kode-pa-avatar-frame${orb ? ' is-orb' : ''}`,
        style: { width: `${size}px`, height: `${size}px`, borderRadius: `${radius}px` },
        'data-pa-avatar': custom,
      }, h(AgentAvatar, {
        profile: botProfile({ avatar: custom }),
        host: 'local',
        size,
        preview,
        compact,
      }))
    }
    const iconSize = Math.max(13, Math.round(size * 0.58))
    if (!orb) return paIcon(iconSize)
    return h('span', {
      className: 'kode-pa-avatar-orb',
      style: { width: `${size}px`, height: `${size}px`, borderRadius: `${radius}px` },
      'aria-hidden': true,
    }, paIcon(iconSize))
  }

  function normalizePaActivityStatus(status) {
    const key = String(status ?? '').trim().toLowerCase()
    const map = {
      running: '运行中',
      in_progress: '进行中',
      contacting: '联络中',
      dispatched: '已派单',
      active: '运行中',
      working: '运行中',
      waiting: '等待中',
      queued: '排队中',
      pending: '派单中',
    }
    return map[key] || (status ? String(status) : '运行中')
  }

  function collectPaInFlightActivity(devices) {
    const list = Array.isArray(devices) ? devices : []
    const terminal = new Set(['done', 'completed', 'cancelled', 'closed', 'failed', 'error', 'idle'])
    const contacts = []
    const tasks = []
    const seenSessions = new Set()
    const seenIds = new Set()

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const rawContacts = Array.isArray(device.active_contacts) ? device.active_contacts : []
      for (const c of rawContacts) {
        if (!c || typeof c !== 'object') continue
        const status = String(c.status ?? 'running').trim().toLowerCase()
        if (terminal.has(status)) continue
        const sessionId = normalizePaSessionId(c.target_session_id) ?? normalizePaSessionId(c.messaging_session_id)
        const id = String(c.dispatch_id || `${deviceId}:${c.bot_id || c.bot_name}:${sessionId || contacts.length}`)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        if (sessionId) seenSessions.add(sessionId)
        contacts.push({
          id,
          kind: 'contact',
          botId: String(c.bot_id ?? ''),
          botName: String(c.bot_name || c.bot_id || '伙伴'),
          deviceId: String(c.device_id || deviceId),
          summary: String(c.summary ?? '').trim(),
          status,
          statusLabel: normalizePaActivityStatus(status),
          sessionId,
          updatedAtMs: Number(c.updated_at_ms) || 0,
        })
      }
    }

    for (const device of list) {
      if (!device || typeof device !== 'object') continue
      const deviceId = String(device.device_id ?? '').trim()
      const rawTasks = Array.isArray(device.partner_tasks) ? device.partner_tasks : []
      for (const t of rawTasks) {
        if (!t || typeof t !== 'object' || t.idle) continue
        const status = String(t.status ?? 'running').trim().toLowerCase()
        if (terminal.has(status)) continue
        const sessionId = normalizePaSessionId(t.session_id) ?? normalizePaSessionId(t.messaging_session_id)
        if (sessionId && seenSessions.has(sessionId)) continue
        const id = String(t.task_id || `${deviceId}:${t.label}:${sessionId || tasks.length}`)
        if (seenIds.has(id)) continue
        seenIds.add(id)
        tasks.push({
          id,
          kind: 'task',
          botId: String(t.bot_id ?? ''),
          botName: String(t.bot_name || t.label || '伙伴'),
          deviceId: String(t.device_id || deviceId),
          summary: String(t.label ?? '').trim(),
          status,
          statusLabel: normalizePaActivityStatus(status),
          sessionId,
          updatedAtMs: Number(t.updated_at_ms) || 0,
        })
      }
    }

    contacts.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    tasks.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
    const items = [...contacts, ...tasks]
    return {
      contacts,
      tasks,
      items,
      primary: items[0] ?? null,
      totalCount: items.length,
    }
  }

  // The 24h collaboration trail deliberately keeps terminal states: the
  // in-flight collector above stays reserved for sidebar status dots.
  const PA_COLLAB_KINDS = new Set(['dispatch', 'return_to_partner', 'delivery_review', 'orchestration_nudge', 'receipt'])
  const PA_COLLAB_WINDOW_MS = 24 * 60 * 60 * 1000

  function collectPaCollabTimeline(paState, now = Date.now()) {
    const lists = [paState?.recent_collabs]
    for (const device of [...(Array.isArray(paState?.devices) ? paState.devices : []),
      ...(Array.isArray(paState?.snapshot?.devices) ? paState.snapshot.devices : [])]) {
      lists.push(device?.recent_collabs)
    }
    const seen = new Set()
    const rows = []
    for (const list of lists) {
      if (!Array.isArray(list)) continue
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue
        const updatedAtMs = Number(raw.updated_at_ms ?? raw.timestamp_ms) || 0
        if (updatedAtMs && (now - updatedAtMs > PA_COLLAB_WINDOW_MS || updatedAtMs - now > 60_000)) continue
        const id = String(raw.id ?? raw.entity_key ?? '')
        if (!id || seen.has(id)) continue
        seen.add(id)
        const kind = PA_COLLAB_KINDS.has(String(raw.collab_kind)) ? String(raw.collab_kind) : 'receipt'
        rows.push({
          id,
          entityKey: `collab:${id}`,
          kind,
          state: String(raw.state ?? raw.status ?? 'in_progress'),
          botId: String(raw.bot_id ?? ''),
          botName: String(raw.bot_name ?? raw.bot_id ?? '').trim(),
          deviceId: String(raw.device_id ?? ''),
          mode: String(raw.mode ?? 'task'),
          dispatchId: raw.dispatch_id || null,
          summary: String(raw.task_title || raw.summary || '').replace(/task-[0-9a-f]{24,}/gi, '').replace(/^\s*请只读核对\s*[:：]?\s*/, '').trim(),
          reason: String(raw.reason ?? raw.evidence ?? raw.summary ?? '').trim(),
          targetSessionId: normalizePaSessionId(raw.target_session_id ?? raw.session_id),
          taskId: raw.task_id == null ? null : String(raw.task_id),
          updatedAtMs,
          canOverride: raw.can_override === true,
        })
      }
    }
    rows.sort((a, b) => b.updatedAtMs - a.updatedAtMs ||
      (a.state === 'in_progress' ? -1 : 0) - (b.state === 'in_progress' ? -1 : 0))
    const taskByDispatch = new Map(rows.filter(r => r.taskId && r.dispatchId).map(r => [r.dispatchId, r.taskId]))
    const groups = new Map()
    for (const row of rows) {
      const key = row.taskId || taskByDispatch.get(row.dispatchId) || row.dispatchId || row.id
      if (!groups.has(key)) groups.set(key, row)
      else (groups.get(key).history ??= []).push(row)
    }
    return [...groups.values()].slice(0, 50)
  }

  function paCollabCounts(rows) {
    const counts = { total: rows.length, inProgress: 0, returned: 0, dispatch: 0, deliveryReview: 0, nudged: 0, receipt: 0 }
    for (const row of rows) {
      if (row.state === 'in_progress') counts.inProgress++
      if (row.state === 'returned') counts.returned++
      if (row.kind === 'dispatch') counts.dispatch++
      if (row.kind === 'delivery_review') counts.deliveryReview++
      if (row.kind === 'orchestration_nudge') counts.nudged++
      if (row.kind === 'receipt') counts.receipt++
    }
    return counts
  }

  function paCollabKindLabel(row) {
    switch (row?.kind) {
      case 'dispatch': return row.mode === 'ask' ? kodeT('已追问') : kodeT('已派单')
      case 'return_to_partner': return kodeT('已打回补证')
      case 'delivery_review': return row.state === 'returned' ? kodeT('初审打回') : kodeT('交付初审通过')
      case 'orchestration_nudge': return row.mode === 'reassign' ? kodeT('已改派') : kodeT('催办调度')
      default: return kodeT('代批')
    }
  }

  function paCollabRelativeTime(updatedAtMs, now = Date.now()) {
    const delta = Math.max(0, now - (Number(updatedAtMs) || now))
    const minutes = Math.floor(delta / 60_000)
    const time = minutes < 1 ? '1m' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`
    return kodeT('{time}前', { time })
  }

  function paCollabSummary(counts) {
    return [
      kodeT('今日协同 {n}', { n: counts.total }),
      counts.inProgress ? kodeT('进行中 {n}', { n: counts.inProgress }) : '',
      counts.returned ? kodeT('打回 {n}', { n: counts.returned }) : '',
      counts.dispatch ? kodeT('派单 {n}', { n: counts.dispatch }) : '',
      counts.deliveryReview ? kodeT('初审 {n}', { n: counts.deliveryReview }) : '',
      counts.nudged ? kodeT('催办 {n}', { n: counts.nudged }) : '',
      counts.receipt ? kodeT('代批 {n}', { n: counts.receipt }) : '',
    ].filter(Boolean).join(' · ')
  }

  function PaCollabTimelineList({ rows, onOpen, limit = 15, footer = true, now = Date.now() } = {}) {
    const items = (Array.isArray(rows) ? rows : []).slice()
      .sort((a, b) => (a.state === 'in_progress' ? -1 : 0) - (b.state === 'in_progress' ? -1 : 0)
        || b.updatedAtMs - a.updatedAtMs)
      .slice(0, limit)
    return h('div', { className: 'kode-pa-collab-list' },
      ...items.map(row => h('div', {
        key: row.id,
        className: 'kode-pa-collab-row',
        'data-collab-kind': row.kind,
        'data-collab-state': row.state,
        role: 'button',
        tabIndex: 0,
        title: row.reason || row.summary,
        onClick: () => onOpen?.(row),
        onKeyDown: event => { if (event.key === 'Enter' || event.key === ' ') onOpen?.(row) },
      },
        h('span', { className: 'kode-pa-collab-tone', 'data-tone': row.state === 'in_progress' ? 'active' : row.state === 'returned' ? 'returned' : '' }),
        h('span', { className: 'kode-pa-collab-badge', 'data-kind': row.kind, 'data-state': row.state }, paCollabKindLabel(row)),
        h('span', { className: 'kode-pa-collab-name' }, row.botName || kodeT('伙伴')),
        h('span', { className: 'kode-pa-collab-summary' }, row.summary),
        h('span', { className: 'kode-pa-collab-time' }, paCollabRelativeTime(row.updatedAtMs, now)),
        h('span', { className: 'kode-pa-collab-arrow', 'aria-hidden': true }, '↗'))),
      footer && h('div', { className: 'kode-pa-collab-foot' },
        h('span', null, kodeT('仅保留最近 24 小时协同轨迹')),
        h('span', null, kodeT('在收件箱查看完整回执 →'))))
  }

  function PaCollabStrip({ rows, expanded = false, onToggle, onOpen, onInbox, now = Date.now() } = {}) {
    const list = Array.isArray(rows) ? rows : []
    if (!list.length) return null
    const counts = paCollabCounts(list)
    const tone = counts.inProgress > 0 ? 'active' : counts.returned > 0 ? 'returned' : ''
    const latest = list[0]
    return h(React.Fragment, null,
      h('div', { className: 'kode-pa-collab-strip', 'data-pa-collab': counts.total },
        h('button', {
          type: 'button',
          className: 'kode-pa-collab-pill',
          'aria-expanded': expanded,
          'aria-label': kodeT('今日协同 {n}', { n: counts.total }),
          onClick: () => onToggle?.(),
        },
          h('span', { className: 'kode-pa-collab-tone', 'data-tone': tone }),
          h('span', null, paCollabSummary(counts)),
          h('span', { className: 'kode-pa-collab-chevron', 'aria-hidden': true }, expanded ? '⌃' : '⌄')),
        h('span', { className: 'kode-pa-collab-latest' },
          kodeT('最新：{summary} · {time}', { summary: latest.summary, time: paCollabRelativeTime(latest.updatedAtMs, now) }))),
      expanded && h('div', { className: 'kode-pa-collab-panel', role: 'region', 'aria-label': kodeT('PA 协同与回执') },
        h(PaCollabTimelineList, { rows: list, onOpen: row => row.canOverride ? onInbox?.(row) : onOpen?.(row), now })))
  }

  function resolvePaSidebarStatus({
    state = null,
    lastReceipt = null,
    localTasks = [],
    statuses = null,
    catalogById = null,
    dirSessions = null,
    streaming = false,
    incognito = false,
    incognitoSessionId = null,
    incognitoRuntimeSessionId = null,
  } = {}) {
    const incognitoIds = new Set(resolvePaIncognitoAliases({
      incognitoSessionId,
      incognitoRuntimeSessionId,
      catalogById,
    }))
    const aliases = resolvePaSessionAliases({
      paState: state,
      receipt: lastReceipt,
      catalogById,
      directorySessions: dirSessions,
    }).filter(id => !incognitoIds.has(id))
    const dirLookup = typeof getDirSessionsById === 'function'
      ? getDirSessionsById(dirSessions)
      : (Array.isArray(dirSessions) ? new Map(dirSessions.filter(row => row?.id != null).map(row => [row.id, row])) : dirSessions)
    const dirRowOf = id => (dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id])
    let livePendingKind = null
    let sessionRunning = !incognito && Boolean(streaming)
    let sessionDone = false
    for (const id of aliases) {
      const live = statuses?.get?.(id)
      const cat = catalogById?.[id]
      const dir = dirRowOf(id)
      if (!livePendingKind) {
        const kind = live?.pendingInteraction?.kind ?? cat?.pendingInteraction?.kind
        if (kind) livePendingKind = kind
      }
      const running = live && typeof live.running === 'boolean'
        ? live.running
        : (typeof cat?.running === 'boolean' ? cat.running : dir?.running === true)
      if (running) sessionRunning = true
      if (!running && Boolean(live?.completionUnread ?? cat?.completionUnread ?? cat?.completed ?? dir?.completed)) {
        sessionDone = true
      }
    }
    if (sessionRunning) sessionDone = false
    const inboxCount = Math.max(0, Number.isFinite(Number(state?.pending_inbox_count)) ? Math.floor(Number(state.pending_inbox_count)) : 0)
    const pendingReviewCount = paInboxReviewCount(state, localTasks)
    const totalPendingCount = pendingReviewCount + inboxCount
    const inFlight = collectPaInFlightActivity(state?.devices)
    const delegating = inFlight.totalCount > 0

    let visualState = 'idle'
    if (livePendingKind) visualState = 'awaiting'
    else if (sessionRunning) visualState = 'running'
    else if (delegating) visualState = 'delegating'
    else if (pendingReviewCount > 0) visualState = 'awaiting'
    else if (sessionDone || inboxCount > 0) visualState = 'done'

    let pending = null
    let pendingSource = null
    let unread = 0
    if (livePendingKind) {
      pending = { kind: livePendingKind, count: 1 }
      pendingSource = 'session'
    } else if (pendingReviewCount > 0) {
      pending = { kind: 'plan-review', count: pendingReviewCount }
      pendingSource = 'inbox'
    } else if (inboxCount > 0) {
      unread = inboxCount
    }

    return {
      state: visualState,
      pending,
      pendingSource,
      unread,
      totalPendingCount,
      running: sessionRunning,
      delegating,
    }
  }

  function usePaPanelSelected() {
    const panelInfo = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('layout')?.panelInfo : null
    const subscribe = useCallback(listener => panelInfo?.subscribe?.(listener) ?? (() => {}), [panelInfo])
    const getSnapshot = useCallback(() => panelInfo?.getSnapshot?.()?.activePanelId === 'kode-pa', [panelInfo])
    return useSyncExternalStore(subscribe, getSnapshot)
  }

  function PaSidebarCard({ wide = true } = {}) {
    const snap = usePaSummary()
    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const localTasks = typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : []
    const state = snap.unavailable ? null : snap.state
    const identity = resolvePaIdentity(state, snap.config)
    const library = typeof useAvatarLibrary === 'function'
      ? useAvatarLibrary(Boolean(identity.avatar))
      : { avatars: [], loaded: true, error: '' }
    const style = typeof useBotsSidebarStyle === 'function' ? useBotsSidebarStyle() : 'sections'
    const statusSource = typeof avatarContext !== 'undefined' ? avatarContext?.get?.('uiSession')?.sessionStatus : undefined
    const statusSourceKey = typeof cordisKey === 'function'
      ? cordisKey(statusSource)
      : (typeof Symbol === 'function' && statusSource && typeof statusSource === 'object' ? (statusSource[Symbol.for('cordis.original')] ?? statusSource) : statusSource)
    const statusSourceRef = typeof useRef === 'function' ? useRef(statusSource) : { current: statusSource }
    statusSourceRef.current = statusSource
    const catalogSource = typeof avatarContext !== 'undefined' ? avatarContext?.sessions?.list : undefined
    const catalogSourceKey = typeof cordisKey === 'function'
      ? cordisKey(catalogSource)
      : (typeof Symbol === 'function' && catalogSource && typeof catalogSource === 'object' ? (catalogSource[Symbol.for('cordis.original')] ?? catalogSource) : catalogSource)
    const catalogSourceRef = typeof useRef === 'function' ? useRef(catalogSource) : { current: catalogSource }
    catalogSourceRef.current = catalogSource
    const subscribeLive = useCallback(listener => {
      const a = statusSourceKey ? statusSourceRef.current?.subscribe?.(listener) : undefined
      const b = catalogSourceKey ? catalogSourceRef.current?.subscribe?.(listener) : undefined
      const d = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.subscribe?.(listener) : undefined
      return () => { a?.(); b?.(); d?.() }
    }, [statusSourceKey, catalogSourceKey])
    const getLiveSnapshot = useCallback(() => {
      const statuses = statusSourceRef.current?.getSnapshot?.()
      const catalogById = catalogSourceRef.current?.getSnapshot?.()?.byId
      const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
      const dirSessions = typeof getDirectoryHostSessions === 'function'
        ? getDirectoryHostSessions(dirSnap, 'local')
        : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
      const incognitoIds = new Set(resolvePaIncognitoAliases({
        incognitoSessionId: snap.incognitoSessionId,
        incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
        catalogById,
      }))
      const aliases = resolvePaSessionAliases({
        paState: state,
        receipt: snap.lastReceipt,
        catalogById,
        directorySessions: dirSessions,
      }).filter(id => !incognitoIds.has(id))
      if (!aliases.length) return ''
      const dirLookup = typeof getDirSessionsById === 'function'
        ? getDirSessionsById(dirSessions)
        : (Array.isArray(dirSessions) ? new Map(dirSessions.filter(row => row?.id != null).map(row => [row.id, row])) : null)
      return aliases.map(id => {
        const st = statuses?.get?.(id)
        const cat = catalogById?.[id]
        const dir = dirLookup instanceof Map ? dirLookup.get(id) : dirLookup?.[id]
        const pendingKind = st?.pendingInteraction?.kind ?? cat?.pendingInteraction?.kind ?? ''
        const running = st?.running === true || cat?.running === true || dir?.running === true ? '1' : '0'
        const done = (st?.completionUnread ?? cat?.completionUnread ?? cat?.completed ?? dir?.completed) ? '1' : '0'
        return `${id}:${pendingKind}:${running}:${done}`
      }).join('\x1f')
    }, [statusSourceKey, catalogSourceKey, state, snap.lastReceipt, snap.incognitoSessionId, snap.incognitoRuntimeSessionId])
    useSyncExternalStore(subscribeLive, getLiveSnapshot)

    const statuses = statusSourceRef.current?.getSnapshot?.()
    const catalogById = catalogSourceRef.current?.getSnapshot?.()?.byId
    const dirSnap = typeof workspaceDirectoryStore === 'object' ? workspaceDirectoryStore?.getSnapshot?.() : undefined
    const dirSessions = typeof getDirectoryHostSessions === 'function'
      ? getDirectoryHostSessions(dirSnap, 'local')
      : dirSnap?.hosts?.find?.(item => item.id === 'local')?.sessions
    const paStatus = resolvePaSidebarStatus({
      state,
      lastReceipt: snap.lastReceipt,
      localTasks,
      statuses,
      catalogById,
      dirSessions,
      streaming: Boolean(snap.streaming),
      incognito: Boolean(snap.incognitoSessionId),
      incognitoSessionId: snap.incognitoSessionId,
      incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
    })
    const selected = usePaPanelSelected()
    const openPa = tab => {
      if (tab) {
        requestedPaTab = tab
        window.dispatchEvent?.(new CustomEvent('kode-pa-open-tab', { detail: { tab } }))
      }
      if (typeof openPaPage === 'function') openPaPage()
      else avatarContext?.get?.('layout')?.selectPanel?.('kode-pa')
    }
    const onPendingClick = event => {
      event?.stopPropagation?.()
      openPa(paStatus.pendingSource === 'session' ? 'chat' : 'inbox')
    }
    const paBot = { id: 'kode-pa', name: identity.name, avatar: identity.avatar }
    const renderPaAvatar = size => {
      if (identity.avatar && typeof BotAvatar === 'function') {
        return h(BotAvatar, { bot: paBot, size, status: paStatus.state, host: 'local' })
      }
      if (identity.avatar && typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar) && typeof botProfile === 'function') {
        return h(AgentAvatar, { profile: botProfile(paBot), host: 'local', size, status: paStatus.state })
      }
      return h('span', {
        className: 'kode-bot-avatar',
        style: { width: `${size}px`, height: `${size}px` },
        'aria-hidden': true,
      }, paIcon(Math.max(13, Math.round(size * 0.56))))
    }
    const unreadTitle = kodeT('{n} 条待处理事项', { n: paStatus.unread })

    if (!wide) {
      return h('div', {
        className: 'kode-pa-sidebar-entry is-rail-compact',
        'data-kode-pa-sidebar-card': 'bot-card-b',
        'data-selected': selected ? 'true' : undefined,
      },
        h('div', { className: 'kode-bots-rail-compact', role: 'list', 'aria-label': identity.name },
          renderBotSidebarCompactItem({
            name: identity.name,
            title: identity.name,
            ariaLabel: identity.name,
            state: paStatus.state,
            selected,
            pinned: false,
            avatar: renderPaAvatar(28),
            pending: paStatus.pending,
            unread: paStatus.unread,
            unreadTitle,
            onOpen: () => openPa(),
          }),
          h('span', { className: 'kode-bots-rail-pin-divider', 'aria-hidden': true })))
    }

    if (style === 'rail') {
      return h('div', {
        className: 'kode-pa-sidebar-entry is-rail',
        'data-kode-pa-sidebar-card': 'bot-card-b',
        'data-selected': selected ? 'true' : undefined,
      },
        h('div', { className: 'kode-bots-list is-rail' },
          h('div', { className: 'kode-bot-pin-rail', role: 'list', 'aria-label': identity.name },
            renderBotSidebarRailItem({
              name: identity.name,
              title: identity.name,
              ariaLabel: identity.name,
              state: paStatus.state,
              selected,
              pinned: false,
              avatar: renderPaAvatar(36),
              pending: paStatus.pending,
              onPendingClick: paStatus.pending ? onPendingClick : undefined,
              unread: paStatus.unread,
              unreadTitle,
              onOpen: () => openPa(),
            }))))
    }

    const banner = typeof botBannerStyle === 'function' ? botBannerStyle(library, paBot, 'local') : null
    const bannerStyle = banner?.kind === 'image'
      ? { '--kode-bot-banner-img': `url(${JSON.stringify(banner.url)})` }
      : banner?.kind === 'gradient' ? { '--kode-bot-banner-bg': banner.css } : undefined

    return h('div', {
      className: 'kode-pa-sidebar-entry',
      'data-kode-pa-sidebar-card': 'bot-card-b',
      'data-selected': selected ? 'true' : undefined,
    },
      h('div', { className: 'kode-bots-list is-sections' },
        renderBotSidebarCard({
          name: identity.name,
          ariaLabel: identity.name,
          state: paStatus.state,
          selected,
          pinned: false,
          banner,
          bannerStyle,
          avatar: renderPaAvatar(32),
          pending: paStatus.pending,
          onPendingClick: paStatus.pending ? onPendingClick : undefined,
          unread: paStatus.unread,
          unreadTitle,
          onOpen: () => openPa(),
        })))
  }

  function PaPendingBadge() {
    const snap = usePaSummary()
    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const localTasks = typeof waitingInboxTasks === 'function' ? waitingInboxTasks(watchesSnap?.data?.tasks) : []
    const count = paInboxReviewCount(snap.unavailable ? null : snap.state, localTasks)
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
      running: '进行中',
      failed: '失败',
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

  function PaPlusMenu({ open, setOpen, incognito, attach, attachmentBusy, insert, pending, online,
    backendCatalog, runtimeDisabled, switchBackend, manage, devices, targetDevice, setTargetDevice }) {
    const current = backendCatalog.current || kodeT('默认运行时')
    const choice = (label, active) => h('span', { className: 'kode-pa-menu-choice' },
      label, active && h(IconCheckOutlineRegular, { size: 14 }))
    const items = [
      { type: 'label', id: 'add', text: kodeT('添加') },
      { id: 'attach', label: kodeT('添加附件'), icon: h(IconPaperclipOutlineRegular, { size: 16 }), disabled: attachmentBusy },
    ]
    if (!incognito) {
      items.push(
        { type: 'separator', id: 'commands-start' },
        { type: 'label', id: 'commands', text: kodeT('引用与指令') },
        { id: 'mention', label: kodeT('@ 提及伙伴或工作区') },
        { id: 'slash', label: kodeT('调用 / 指令') },
        { type: 'separator', id: 'context-start' },
        { type: 'label', id: 'context', text: kodeT('快捷上下文') },
        { id: 'pending', label: kodeT('插入待拍板摘要') },
        { id: 'status', label: kodeT('插入设备与伙伴状态') },
        { type: 'separator', id: 'runtime-start' },
        { type: 'label', id: 'runtime', text: kodeT('运行后端 / CLI') },
        { id: 'backend', label: h('span', { className: 'kode-pa-menu-choice' },
          kodeT('切换后端 CLI'), h('span', { className: 'kode-pa-cli-pill', title: current }, current)),
          submenu: [
            ...backendCatalog.options.map(({ key, label }) => ({
              id: 'backend:' + key, disabled: runtimeDisabled,
              label: choice(label === key ? key : label + ' (' + key + ')', key === current),
            })),
            { id: 'manage', label: kodeT('管理 CLI 配置…') },
          ] },
      )
      if (devices.length > 1) items.push({
        id: 'devices', label: kodeT('目标设备'),
        submenu: ['', ...devices.map(d => d.device_id)].map(id => ({
          id: 'device:' + id, label: choice(id || kodeT('自动选择主设备'), id === targetDevice),
        })),
      })
    }
    const select = id => {
      setOpen(false)
      if (id === 'attach') return attach()
      if (incognito) return
      if (id === 'manage') return manage()
      if (id.startsWith('device:')) return setTargetDevice(id.slice(7))
      if (id.startsWith('backend:')) {
        const key = id.slice(8)
        if (!runtimeDisabled && key !== backendCatalog.current) switchBackend(key)
        return
      }
      if (id === 'mention') insert('@')
      if (id === 'slash') insert('/')
      if (id === 'pending') insert(kodeT('请核对当前 {n} 条待拍板提案并给出建议：', { n: pending }))
      if (id === 'status') insert(kodeT('请同步当前 {n} 台在线设备的伙伴状态：', { n: online }))
    }
    return h(Menu, {
      open, items, portal: true, side: 'top', align: 'start', onSelect: select, onClose: () => setOpen(false),
      anchor: h('div', { className: 'kode-pa-comp-left' },
        h('button', {
          type: 'button', className: 'kode-pa-add', 'aria-label': kodeT('更多操作'),
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open),
        }, h(IconPlusOutlineRegular, { size: 18 })),
        !incognito && h('button', {
          type: 'button', className: 'kode-pa-cli-badge', title: current,
          'aria-haspopup': 'menu', 'aria-expanded': open, onClick: () => setOpen(!open),
        }, current)),
    })
  }

  function PaRuntimeMenu({ value, items, fallback, disabled, onSelect, ...attributes }) {
    const [open, setOpen] = useState(false)
    const label = items.find(item => item.id === value)?.label || value || fallback
    return h(Menu, {
      open: open && !disabled, portal: true, side: 'top', selectedId: value, items,
      onClose: () => setOpen(false),
      onSelect: id => { setOpen(false); onSelect(id) },
      anchor: h('button', {
        ...attributes, type: 'button', className: 'kode-pa-chip-picker ghost', title: label,
        disabled: disabled || !items.length, 'aria-haspopup': 'menu', 'aria-expanded': open,
        onClick: () => setOpen(current => !current),
      }, h('span', null, label), h(IconChevronDownOutlineRegular, { size: 16 })),
    })
  }

  function PaProcessRow({ title, icon, running, children, header = false }) {
    const [open, setOpen] = useState(false)
    return h(DisclosureRow, {
      icon: h(icon, { size: 16 }), title, open, running, expandable: React.Children.toArray(children).length > 0,
      expandOnRowClick: true, onToggle: () => setOpen(value => !value),
      rowClassName: header ? 'kode-pa-process-head' : undefined,
    }, children)
  }

  function PaTurnProcess({ turn, tools, live }) {
    const [now, setNow] = useState(Date.now)
    useEffect(() => {
      if (!live) return
      const timer = setInterval(() => setNow(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [live])
    const hasTrace = live || turn.thinking.length > 0 || tools.length > 0
    const toolCount = tools.length
    const traceSummary = [
      turn.thinking.length > 0 ? kodeT('已思考') : '',
      toolCount > 0 ? kodeT('调用 {n} 个工具', { n: toolCount }) : '',
    ].filter(Boolean).join(' · ')
    if (!hasTrace) return null
    const title = live
      ? [tools.at(-1)?.name || kodeT('运行中'), kodeT('第 {n} 步', { n: toolCount + 1 }), Math.max(0, Math.floor((now - (turn.ts || now)) / 1000)) + 's'].join(' · ')
      : traceSummary || kodeT('已完成')
    return h('div', { className: 'kode-pa-process' },
      h(PaProcessRow, { title, header: true, icon: IconSparkleRegular, running: live },
        turn.thinking.length > 0 && h(PaProcessRow, { title: kodeT('已思考'), icon: IconSparkleRegular },
          h('div', { className: 'kode-pa-thinking' }, turn.thinking.join('\n\n'))),
        ...tools.map(tool => h(PaProcessRow, {
          key: tool.id, title: tool.name, icon: IconApiOutlineRegular, running: tool.status === 'running',
        }, ...[['IN', tool.input], ['OUT', tool.output]].filter(([, value]) => value !== undefined)
          .map(([label, value]) => h('pre', { key: label, className: 'kode-pa-io' },
            label, '\n', typeof value === 'string' ? value : JSON.stringify(value, null, 2)))))))
  }

  function PaAssistantTurn({ onQuote, author, turn, sessionId, addReference, fallbackModel, busy, onRetry }) {
    const [copied, setCopied] = useState(false)
    const tools = turn.tools.filter(tool => !tool.relayTool)
    const communications = turn.tools.filter(tool => tool.relayTool)
    const live = turn.streaming || tools.some(tool => tool.status === 'running')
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
      ...communications.map(({ id, relayTool: step, status }) => h('div', { key: id, className: 'kode-pa-communication kode-pa-action-card' },
        h('strong', null, step.op === 'dispatch' ? kodeT(step.mode === 'task' ? '派单' : '询问') : kodeT('会话通信')),
        h('span', null, step.partner || step.bot_id || step.address || step.session_id || step.target),
        h('span', null, step.summary || step.message || step.title || step.content || step.query),
        h('small', null, paStatusText(status)))),
      h(PaTurnProcess, { turn, tools, live }),
      (turn.text || turn.streaming) && h('div', { className: 'kode-pa-assistant-body' },
        turn.text
          ? (sessionId && typeof RemoteMediaMarkdown === 'function'
              ? h(RemoteMediaMarkdown, { text: turn.text, streaming: turn.streaming, file: { host: 'local', sessionId },
                  preview: file => openConversationPreview({ ...file, addReference }), addReference })
              : h(MarkdownText, { text: turn.text, streaming: turn.streaming, labels: markdownLabels, omitHtml: true }))
          : null,
        turn.streaming && h(TextShimmer, { active: true }, kodeT('运行中'))),

      !turn.streaming && turn.text && h('div', { className: 'kode-pa-assistant-meta' },
        h('span', { className: 'kode-pa-msg-actions' },
          turn.retryPrompt && h('button', {
            type: 'button',
            className: 'kode-pa-icon-act',
            title: kodeT('重试'),
            'aria-label': kodeT('重试'),
            disabled: busy,
            onClick: () => onRetry(turn.retryPrompt),
          }, h(IconRefreshOutlineRegular, { size: 16 })),
          h('button', {
            type: 'button',
            className: 'kode-pa-icon-act',
            title: copied ? kodeT('已复制') : kodeT('复制'),
            'aria-label': copied ? kodeT('已复制') : kodeT('复制'),
            onClick: copyText,
          }, copied
            ? h(IconCheckOutlineRegular, { size: 16 })
            : h(IconCopyOutlineRegular, { size: 16 })),
          h(PaQuoteAction, { text: turn.text, author, insert: onQuote })),
        (clock || modelLabel) && h('span', null, [clock, modelLabel].filter(Boolean).join(' · '))))
  }

  function PaMemoryPanel({
    profile,
    revisions,
    revertingRevisionId,
    conflict,
    busy,
    notice,
    onRetryConflict,
    onDismissConflict,
    onRevertRevision,
    onSaveTaste,
    onSaveDod,
    onDeleteEpisode,
    onClearEpisodes,
  }) {
    const [editingSlot, setEditingSlot] = useState(null)
    const [slotDraft, setSlotDraft] = useState('')
    const [addingDod, setAddingDod] = useState(false)
    const [editingDodId, setEditingDodId] = useState(null)
    const [dodTaskType, setDodTaskType] = useState('')
    const [dodRuleText, setDodRuleText] = useState('')

    const profileVersion = Number.isInteger(profile?.version) ? profile.version : 0
    const [showEmpty, setShowEmpty] = useState(false)
    const tasteSlots = profile?.taste_slots ?? {}
    const ruleMeta = (meta, lock, undo) => h('div', { className: 'kode-pa-rule-meta', onClick: e => e.stopPropagation() },
      h('span', { className: 'kode-pa-source' }, meta?.source === 'auto' ? kodeT('自动沉淀') : meta?.source === 'approved' ? kodeT('审批') : kodeT('手动')),
      meta?.evidence && h('small', { title: meta.evidence }, String(meta.evidence).slice(0, 80)),
      meta?.updated_at_ms > 0 && h('small', null, new Date(meta.updated_at_ms).toLocaleDateString()),
      h('button', { type: 'button', className: 'kode-pa-btn-txt', 'aria-pressed': Boolean(meta?.locked), disabled: busy, onClick: lock }, meta?.locked ? kodeT('解锁') : kodeT('锁定')),
      meta?.previous_value != null && h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: undo }, kodeT('撤销')))
    const dodRules = Array.isArray(profile?.dod_rules) ? profile.dod_rules : []
    const activeThreads = Array.isArray(profile?.active_threads) ? profile.active_threads : []
    const episodes = Array.isArray(profile?.episodes) ? profile.episodes : []
    const revisionList = Array.isArray(revisions) ? revisions : []

    const startEditSlot = key => {
      if (busy) return
      setEditingSlot(key)
      setSlotDraft(tasteSlots[key] ?? '')
    }
    const commitSlot = async key => {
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
        ? dodRules.map(row => row.id === editingDodId ? { ...row, task_type: taskType, rule, meta: { ...row.meta, source: 'manual' } } : row)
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

    return h('div', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('偏好与标准') },
      h('div', { className: 'kode-pa-tab-inner' },
        h('div', { className: 'kode-pa-pane-head' },
          h('div', { className: 'kode-pa-pane-title' },
            kodeT('偏好与标准'),
            h('span', { className: 'kode-pa-version-tag', 'data-pa-profile-version': String(profileVersion) }, `v${profileVersion}`)),
          h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => openMemoryPage?.({ tab: 'facts' }) }, kodeT('查看共享记忆库')),
          h('span', { className: 'kode-pa-pane-sub' },
            revisionList.length > 0
              ? kodeT('{n} 条进化记录', { n: revisionList.length })
              : kodeT('跨设备同步'))),

        conflict && h('div', { className: 'kode-pa-conflict-bar', role: 'alert', 'data-pa-conflict': 'memory' },
          h('span', { className: 'kode-pa-conflict-main' },
            h('span', { className: 'kode-pa-dot amber' }),
            h('span', null, conflict.message)),
          h('div', { className: 'kode-pa-conflict-actions' },
            h('button', {
              type: 'button',
              className: 'kode-pa-btn-sec',
              'data-pa-action': 'memory-conflict-retry',
              disabled: busy,
              onClick: () => void onRetryConflict?.(),
            }, kodeT('拉取最新并重试')),
            h('button', {
              type: 'button',
              className: 'kode-pa-btn-txt',
              'aria-label': kodeT('关闭提示'),
              onClick: () => onDismissConflict?.(),
            }, '×'))),

        notice && h('div', { className: 'kode-pa-notice', style: { margin: 0, width: '100%' }, 'data-tone': notice.tone || 'info', role: 'status' },
          h('span', null, notice.text)),

        // Stage 3: Evolution Revisions & Metric Evaluation
        h('section', { className: 'kode-pa-sec', 'data-pa-section': 'revisions' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('进化版本与效果评估')}${revisionList.length > 0 ? ` (${revisionList.length})` : ''}`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('基线 vs 观测对比'))),
          revisionList.length > 0
            ? h('div', { className: 'kode-pa-rev-list' },
                ...revisionList.map(record => {
                  const lifecycle = resolvePaRevisionLifecycleMeta(record.lifecycle)
                  const metrics = buildPaRevisionMetricRows(record.baseline_metrics, record.observed_metrics)
                  const isReverting = revertingRevisionId === record.revision_id
                  const canRevert = lifecycle.key !== 'reverted'
                  const baseSamples = Number(record.baseline_metrics?.sample_count)
                  const obsSamples = Number(record.observed_metrics?.sample_count)
                  return h('article', {
                    key: record.revision_id,
                    className: 'kode-pa-rev-card',
                    'data-pa-revision': record.revision_id,
                  },
                    h('div', { className: 'kode-pa-rev-head' },
                      h('div', { className: 'kode-pa-rev-title-wrap' },
                        h('span', { className: `kode-pa-dot ${lifecycle.dot}`.trim() }),
                        h('span', { className: 'kode-pa-rev-title' }, kodeT(resolvePaRevisionKindLabel(record.kind)) + (record.kind === 'pa-file' && record.payload?.name ? ' · ' + record.payload.name : '')),
                        h('span', { className: 'kode-pa-version-tag' }, `v${record.version ?? 0}`),
                        record.scope_key && record.scope_key !== '*' && h('span', { className: 'kode-pa-hairline-tag' }, record.scope_key),
                        h('span', { className: 'kode-pa-rev-lifecycle', 'data-state': lifecycle.key }, kodeT(lifecycle.label))),
                      h('div', { className: 'kode-pa-rev-head-right' },
                        h('span', { className: 'kode-pa-rev-time' }, paFormatTime(record.evaluated_at_ms || record.created_at_ms)),
                        canRevert && h('button', {
                          type: 'button',
                          className: 'kode-pa-btn-sec',
                          'data-pa-revert-revision': record.revision_id,
                          disabled: busy || Boolean(revertingRevisionId),
                          onClick: () => void onRevertRevision?.(record.revision_id),
                        }, isReverting ? kodeT('回滚中…') : kodeT('一键回滚')))),
                    h('div', { className: 'kode-pa-rev-metrics' },
                      ...metrics.map(metric => h('div', { key: metric.key, className: 'kode-pa-rev-metric' },
                        h('span', { className: 'kode-pa-rev-metric-label' }, kodeT(metric.label)),
                        h('span', { className: 'kode-pa-rev-metric-val' },
                          metric.obsText ? `${metric.baseText} → ${metric.obsText}` : metric.baseText),
                        h('span', { className: 'kode-pa-rev-metric-delta', 'data-trend': metric.trend },
                          metric.deltaText
                            ? (metric.deltaText === '持平' ? kodeT('持平') : metric.deltaText)
                            : (metric.obsText ? '' : kodeT('待观测')))))),
                    h('div', { className: 'kode-pa-rev-foot' },
                      h('span', null, record.revision_id),
                      (Number.isFinite(baseSamples) || Number.isFinite(obsSamples)) && h('span', null, [
                        Number.isFinite(baseSamples) ? kodeT('基线样本 {n}', { n: baseSamples }) : '',
                        Number.isFinite(obsSamples) ? kodeT('观测样本 {n}', { n: obsSamples }) : '',
                      ].filter(Boolean).join(' · '))))
                }))
            : h('div', { className: 'kode-pa-list-card' },
                h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无进化版本记录，批准验证规则或路由修订提案后会在此追踪效果。'))))),

        // 8-slot Taste Profile
        h('section', { className: 'kode-pa-sec' },
          h('div', { className: 'kode-pa-sec-head' },
            h('span', null, `${kodeT('品位卡')} (${kodeT('8 槽位')})`),
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('点击单条可编辑'))),
          !Object.values(tasteSlots).some(Boolean) && !dodRules.length && h('p', { className: 'kode-pa-pane-sub' }, kodeT('使用中自动沉淀，无需手动填写')),
          h('button', { type: 'button', className: 'kode-pa-btn-sec', 'aria-expanded': showEmpty, onClick: () => setShowEmpty(!showEmpty) }, kodeT('手动补充偏好')),
          h('div', { className: 'kode-pa-taste-grid' },
            ...PA_TASTE_SLOT_META.map((slot, index) => {
              const value = tasteSlots[slot.key] ?? ''
              const meta = profile?.taste_meta?.[slot.key]
              if (!value && !showEmpty && !meta?.previous_value) return null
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
                !editing && (value || meta?.previous_value) && ruleMeta(meta,
                  () => onSaveTaste(slot.key, value, null, { ...meta, locked: !meta?.locked }),
                  () => onSaveTaste(slot.key, meta.previous_value)),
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
                        h('button', { type: 'button', className: 'kode-pa-btn-pri', disabled: busy, onClick: () => void commitSlot(slot.key) }, kodeT('保存'))))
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
                      h('span', null, row.rule)),
                    ruleMeta(row.meta,
                      () => onSaveDod(dodRules.map(r => r.id === row.id ? { ...r, meta: { ...r.meta, locked: !r.meta?.locked } } : r)),
                      () => row.meta.previous_value ? onSaveDod(dodRules.map(r => r.id === row.id ? { ...r, rule: row.meta.previous_value, meta: { ...r.meta, source: 'manual' } } : r)) : removeDod(row.id))),
                  h('div', { className: 'kode-pa-lr-right' },
                    h('button', { type: 'button', className: 'kode-pa-btn-txt', disabled: busy, onClick: () => startEditDod(row) }, kodeT('编辑')),
                    h('button', { type: 'button', className: 'kode-pa-del-btn', disabled: busy, onClick: () => void removeDod(row.id) }, kodeT('删除')))))
              : h('div', { className: 'kode-pa-list-row' },
                  h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无验证规则，点击右上角可添加。'))))),

        // Activity history is collapsed: taste cards, DoD rules and evolution
        // metrics are the primary surface of this tab.
        h('details', { className: 'kode-pa-sec kode-pa-activity', 'data-pa-section': 'recent-activity' },
          h('summary', { className: 'kode-pa-sec-head' },
            h('span', null, kodeT('近期活动轨迹')),
            h('span', { className: 'kode-pa-pane-sub' }, String(activeThreads.length + episodes.length))),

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
                    h('div', { className: 'kode-pa-lr-sub' }, kodeT('暂无蒸馏记录。'))))))))
  }

  function paReportMarkdown(markdown) {
    return markdown.replace(/^## 架构热点 architecture_smell$/gm, '## 架构热点')
      .replace(/^- (".*") · (\{.*\})$/gm, (line, text, json) => {
        try {
          const rule = JSON.parse(json)
          if (!rule.alter_ego_sop) return line
          return [
            '- **' + rule.trigger_scenario + '** · ' + text,
            '  - ' + rule.user_why,
            '  - ' + rule.target_file + ' · ' + rule.alter_ego_sop + ' (' + Math.round(rule.confidence * 100) + '%)',
          ].join('\n')
        } catch { return line }
      })
  }

  function PaAlterPanel({ refresh }) {
    const [reports, setReports] = useState(false)
    const [config, setConfig] = useState(null)
    const [nameDraft, setNameDraft] = useState('')
    const [gitState, setGitState] = useState(null)
    const [gitDraft, setGitDraft] = useState(null)
    const [gitNotice, setGitNotice] = useState('')
    const [legacyMemoryHint, setLegacyMemoryHint] = useState(false)
    const [files, setFiles] = useState({})
    const [name, setName] = useState('AGENT.md')
    const [items, setItems] = useState([])
    const [report, setReport] = useState(null)
    const [busy, setBusy] = useState('load')
    const [notice, setNotice] = useState('')
    const [hoveredAvatarId, setHoveredAvatarId] = useState(null)
    const [focusedAvatarId, setFocusedAvatarId] = useState(null)
    const library = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(true) : { loaded: true, avatars: [], error: '' }
    const file = files[name]
    const updateFile = data => setFiles(previous => ({ ...previous, [data.name]: data }))
    const patch = data => setConfig(previous => ({ ...previous, ...data, edited: true }))

    function syncConfigState(data) {
      setConfig(data)
      setNameDraft(data?.name ?? DEFAULT_PA_NAME)
      publishPaIdentityConfig(data)
    }

    function syncGitState(data) {
      setGitState(data)
      setGitDraft({
        inherit_memory_remote: Boolean(data?.inherit_memory_remote),
        remote: data?.remote ?? '',
        branch: data?.branch ?? 'kode-pa',
        auto_sync: Boolean(data?.auto_sync),
        auto_push: Boolean(data?.auto_push),
      })
    }

    async function perform(action, work) {
      setBusy(action)
      setNotice('')
      try {
        await work()
      } catch (error) {
        if (error.status === 409) {
          const latest = await paRequest('/config').catch(() => null)
          if (latest?.data) syncConfigState(latest.data)
          setNotice(kodeT('版本已变化，已自动刷新最新配置，请确认后重试'))
        } else {
          setNotice(paErrorMessage(error, kodeT))
        }
      } finally {
        setBusy('')
      }
    }

    async function load() {
      const [cfgRes, agentRes, gitRes, legacyMemoryRes] = await Promise.all([
        paRequest('/config'),
        paRequest('/files/AGENT.md'),
        paRequest('/git').catch(() => null),
        paRequest('/files/MEMORY.md').catch(() => null),
      ])
      syncConfigState(cfgRes.data)
      updateFile(agentRes.data)
      if (gitRes?.data) syncGitState(gitRes.data)
      setLegacyMemoryHint(hasPaLegacyMemoryContent(legacyMemoryRes?.data?.content))
    }
    useEffect(() => { void perform('load', load) }, [])

    async function saveIdentity(overrides = {}) {
      const body = buildPaIdentityUpdate(config, {
        name: overrides.name !== undefined ? overrides.name : nameDraft,
        avatar: overrides.avatar !== undefined ? overrides.avatar : (config?.avatar ?? null),
      })
      const { data } = await paRequest('/config', { method: 'PUT', body })
      syncConfigState(data)
      setNotice(kodeT('替身形象已保存'))
      void refresh()
    }

    async function saveGit() {
      setGitNotice('')
      const body = buildPaGitUpdate(gitDraft)
      const { data } = await paRequest('/git', { method: 'PUT', body })
      syncGitState(data)
      setGitNotice(kodeT('Git 设置已保存'))
    }

    async function syncGitNow() {
      setGitNotice('')
      const { data } = await paRequest('/git/sync', { method: 'POST', body: {} })
      syncGitState(data)
      setGitNotice(data?.last_error ? kodeT('同步完成但存在提示：{error}', { error: data.last_error }) : kodeT('Git 同步已完成'))
      void refresh()
    }

    async function savePolicy() {
      const { reflection_enabled, reflection_cron, default_autonomy_cap = 'alter_ego', architecture_smell_fix_threshold, version } = config
      const { data } = await paRequest('/config', { method: 'PUT', body: {
        reflection_enabled, reflection_cron, default_autonomy_cap, proxy_enabled: config.proxy_enabled,
        auto_drive_level: default_autonomy_cap === 'observe' ? 'observe_only' : 'l1_safe',
        architecture_smell_fix_threshold: Number(architecture_smell_fix_threshold), expected_version: version,
      } })
      syncConfigState(data)
      setNotice(kodeT('策略已保存'))
    }

    async function saveFile() {
      if (name !== 'AGENT.md' && name !== 'SOP.md') return
      const { data } = await paRequest('/files/' + name, { method: 'PUT', body: {
        content: file.content, expected_sha256: file.sha256, expected_version: file.version,
      } })
      updateFile(data)
      setNotice(kodeT('已保存并热同步至在线 PA'))
      void refresh()
    }

    async function showDate(date) {
      setReport((await paRequest('/reflections/' + date)).data)
    }
    async function archive(run) {
      const latest = run ? (await paRequest('/reflections/run', { method: 'POST', body: {} })).data : null
      if (latest) {
        setReport(latest)
        void refresh()
        // A run can advance the config version and rewrite SOP.md. Retain local edits.
        const { data: next } = await paRequest('/config')
        if (!config?.edited) syncConfigState(next)
        if (files['SOP.md'] && !files['SOP.md'].edited) updateFile((await paRequest('/files/SOP.md')).data)
      }
      const { data } = await paRequest('/reflections')
      setItems(data.items)
      const date = data.items[0]?.date
      if (!date) setReport(null)
      else if (date !== latest?.date) await showDate(date)
    }

    const tab = (label, selected, onClick) => h('button', {
      key: label, type: 'button', role: 'tab', className: 'kode-pa-tab', disabled: !!busy,
      'aria-selected': selected, onClick,
    }, label)
    const action = (label, key, work, variant = 'pri') => h('button', {
      type: 'button', className: variant === 'sec' ? 'kode-pa-btn-sec' : 'kode-pa-btn-pri', disabled: !!busy, onClick: () => perform(key, work),
    }, busy === key ? kodeT('处理中…') : kodeT(label))
    const field = (label, control) => h('label', null, kodeT(label), control)
    const input = (key, type) => h('input', {
      className: 'kode-pa-inline-input', type, min: type === 'number' ? 1 : undefined,
      value: config[key] ?? (type === 'number' ? 2 : ''), onChange: event => patch({ [key]: event.target.value }),
    })
    const time = ms => ms ? new Date(ms).toLocaleString() : '—'
    const currentAvatar = config?.avatar ?? null
    const resolvedCurrentAvatarId = (typeof findAvatarArtwork === 'function'
      ? findAvatarArtwork(library.avatars, currentAvatar)
      : library.avatars?.find?.(row => row.id === currentAvatar || row.aliases?.includes(currentAvatar)))?.id ?? currentAvatar
    const openPersonalization = () => {
      try {
        if (typeof openSettings === 'function' && avatarContext?.slots) {
          openSettings(avatarContext.slots, 'kode-personalization')
        }
      } catch { /* ignore */ }
    }
    return h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('替身') },
      h('div', { className: 'kode-pa-tab-inner kode-pa-alter' },
        h('nav', { className: 'kode-pa-tabs', role: 'tablist' },
          tab(kodeT('替身准则与配置'), !reports, () => { setReports(false); setNotice('') }),
          tab(kodeT('每日深度复盘'), reports, () => { setReports(true); void perform('archive', () => archive(false)) })),
        notice && h('div', { className: 'kode-pa-notice', role: 'status', style: { width: '100%', maxWidth: 'none', margin: 0 } }, notice),
        !reports && config && h('fieldset', { className: 'kode-pa-section', 'data-pa-section': 'identity', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('div', null,
              h('div', { className: 'kode-pa-pane-title' }, kodeT('替身形象')),
              h('div', { className: 'kode-pa-pane-sub' }, kodeT('自定义名称与头像将即时同步到侧边栏置顶卡与对话视图'))),
            action('保存形象', 'identity', () => saveIdentity())),
          h('div', { className: 'kode-pa-identity-row' },
            h(PaAvatar, { avatar: currentAvatar, size: 48, preview: true, orb: true }),
            h('label', { className: 'kode-pa-identity-name-field' },
              h('span', { className: 'kode-pa-identity-label' }, kodeT('替身名称')),
              h('input', {
                className: 'kode-pa-inline-input',
                type: 'text',
                maxLength: 80,
                placeholder: DEFAULT_PA_NAME,
                'aria-label': kodeT('替身名称'),
                value: nameDraft,
                onChange: event => setNameDraft(event.target.value),
              }),
              h('span', { className: 'kode-pa-identity-hint' }, kodeT('1–80 字符，留空保存将恢复默认名称 Kira')))),
          h('div', { className: 'kode-avatar-grid kode-bot-avatar-grid kode-pa-avatar-grid', 'aria-label': kodeT('替身头像选择') },
            h('button', {
              type: 'button',
              className: 'kode-avatar-choice',
              'aria-pressed': !currentAvatar,
              disabled: !!busy,
              onClick: () => void perform('identity', () => saveIdentity({ avatar: null })),
            },
              h(PaAvatar, { avatar: null, size: 36, orb: true }),
              h('span', { className: 'kode-avatar-caption' }, kodeT('默认星芒图标'))),
            ...library.avatars.map(avatar => h('button', {
              type: 'button',
              key: avatar.id,
              className: 'kode-avatar-choice',
              'aria-pressed': resolvedCurrentAvatarId === avatar.id,
              disabled: !!busy,
              title: avatar.name,
              onMouseEnter: () => setHoveredAvatarId(avatar.id),
              onMouseLeave: () => setHoveredAvatarId(prev => prev === avatar.id ? null : prev),
              onFocus: () => setFocusedAvatarId(avatar.id),
              onBlur: () => setFocusedAvatarId(prev => prev === avatar.id ? null : prev),
              onClick: () => void perform('identity', () => saveIdentity({ avatar: avatar.id })),
            },
              typeof AgentAvatar !== 'undefined' && Boolean(AgentAvatar)
                ? h(AgentAvatar, { profile: { type: 'custom', avatar }, host: 'local', size: 36, preview: Boolean(resolvedCurrentAvatarId === avatar.id || hoveredAvatarId === avatar.id || focusedAvatarId === avatar.id) })
                : h(PaAvatar, { avatar: avatar.id, size: 36, orb: true }),
              h('span', { className: 'kode-avatar-caption' }, h('span', null, avatar.name))))),
          h('div', { className: 'kode-pa-avatar-actions' },
            h('button', { type: 'button', className: 'kode-pa-btn-sec', disabled: !!busy, onClick: openPersonalization }, kodeT('前往个性化创建头像 ↗')),
            typeof loadAvatars === 'function' && h('button', {
              type: 'button', className: 'kode-pa-btn-txt', disabled: !!busy,
              onClick: () => void loadAvatars(true),
            }, kodeT('刷新头像库')))),
        !reports && gitDraft && h('fieldset', { className: 'kode-pa-section', 'data-pa-section': 'git-sync', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('div', null,
              h('div', { className: 'kode-pa-pane-title' }, kodeT('Git 版本同步')),
              h('div', { className: 'kode-pa-pane-sub' }, formatPaGitStatusSummary(gitState, kodeT))),
            h('button', {
              type: 'button',
              className: 'kode-pa-btn-pri',
              'data-pa-action': 'git-sync-now',
              disabled: !!busy || gitState?.backup_pa === false,
              onClick: () => void perform('git-sync', syncGitNow),
            }, busy === 'git-sync' ? kodeT('同步中…') : kodeT('立即同步'))),
          h('div', { className: 'kode-pa-git-hint-row' }, kodeT('同步开关已归口至共享记忆 → Git 设置'),
            h('button', { type: 'button', className: 'kode-pa-btn-sec', onClick: () => openMemoryPage?.({ gitSettings: true }) }, kodeT('打开共享记忆设置'))),
          gitNotice && h('div', { className: 'kode-pa-git-hint-row', role: 'status' }, gitNotice),
          gitState?.last_error && h('div', { className: 'kode-pa-git-error', role: 'status' },
            kodeT('最近同步提示：{error}', { error: gitState.last_error }))),
        !reports && config && h('fieldset', { className: 'kode-pa-section', disabled: !!busy },
          h('div', { className: 'kode-pa-pane-head' },
            h('span', { className: 'kode-pa-pane-sub' }, config.home_dir),
            action('保存策略', 'policy', savePolicy)),
          h('div', { className: 'kode-pa-policy' },
            field(decisionCopy('启用 PA 代决策'), h('button', { type: 'button', role: 'switch', className: 'kode-pa-switch',
              'aria-checked': !!config.proxy_enabled, onClick: () => patch({ proxy_enabled: !config.proxy_enabled }) })),
            field(decisionCopy('自主级别上限'), h('select', { className: 'kode-pa-inline-input', value: config.default_autonomy_cap || 'alter_ego',
              onChange: event => patch({ default_autonomy_cap: event.target.value }) },
              h('option', { value: 'observe' }, decisionCopy('观察模式 · 仅记录')),
              h('option', { value: 'L2' }, decisionCopy('L2 · PA 预审，由你拍板')),
              h('option', { value: 'L1' }, decisionCopy('L1 · 命中已授权策略时自动代批')),
              h('option', { value: 'alter_ego' }, kodeT('主动托管（默认）')))),
            config.default_autonomy_cap === 'alter_ego' && h('p', { className: 'kode-pa-pane-sub' },
              kodeT('在安全边界内，PA 结合跨项目记忆与上下文代你答复伙伴。每次决定都有回执，你可随时推翻。')),
            field('每日自动复盘', h('button', { type: 'button', role: 'switch', className: 'kode-pa-switch',
              'aria-checked': config.reflection_enabled, onClick: () => patch({ reflection_enabled: !config.reflection_enabled }) })),
            field('复盘 Cron', input('reflection_cron', 'text')),
            field('架构告警阈值（次）', input('architecture_smell_fix_threshold', 'number')))),
        !reports && file && h('div', { className: 'kode-pa-section' },
          h('div', { className: 'kode-pa-pane-head' },
            h('nav', { className: 'kode-pa-tabs', role: 'tablist' },
              ...['AGENT.md', 'SOP.md'].map(key => tab(key, key === name, () => perform('file', async () => {
                if (!files[key]) updateFile((await paRequest('/files/' + key)).data)
                setName(key)
              })))),
            h('span', { className: 'kode-pa-pane-sub' }, 'v' + file.version + ' · ' + time(file.updated_at_ms)),
            action('保存文件', 'save', saveFile)),
          h('textarea', { key: name, 'aria-label': name, disabled: !!busy, value: file.content, spellCheck: false,
            onChange: event => updateFile({ ...file, content: event.target.value, edited: true }) })),
        !reports && legacyMemoryHint && h('div', { className: 'kode-pa-git-hint-row', role: 'status', 'data-pa-legacy-memory': 'readonly' },
          kodeT('旧的 PA 记忆索引不再提供编辑，请将其内容迁入共享记忆。')),
        !reports && !file && action('重新连接', 'load', load),
        reports && h('div', { className: 'kode-pa-section' },
          h('div', { className: 'kode-pa-pane-head' },
            h('span', { className: 'kode-pa-pane-sub' }, kodeT('最近复盘') + ' · ' + time(items[0]?.generated_at_ms ?? config?.last_reflection_at_ms)),
            action('立即深度复盘', 'run', () => archive(true))),
          !busy && !items.length && !notice && kodeT('暂无复盘记录'),
          h('div', { className: 'kode-pa-reports' },
            h('aside', null, ...items.map(item => h('button', {
              type: 'button', key: item.date, disabled: !!busy, 'aria-current': report?.date === item.date,
              onClick: () => perform('date', () => showDate(item.date)),
            }, h('strong', null, item.date), h('span', null, item.summary),
            h('small', null, kodeT('架构隐患') + ' ' + item.architecture_smells_count + ' · SOP +' + item.sop_updates_count),
            h('small', null, kodeT('有效 Token') + ' ' + item.total_effective_tokens + ' / ' + kodeT('返工浪费') + ' ' + item.rework_wasted_tokens)))),
            report && h(PanelMarkdown, { text: paReportMarkdown(report.markdown), className: 'kode-pa-report' })))))
  }

  function paRailItems(turns, privateMedia) {
    return turns.filter(row => row.kind === 'user').map((row, index) => {
      const { text, attachments } = splitPaUserMessage(row.text, privateMedia)
      return {
        turn: index + 1,
        anchor: { kind: 'loaded' },
        prompt: 'Turn ' + (index + 1),
        response: text.trim().replace(/\s+/g, ' ').slice(0, 240) || attachments[0]?.name || '',
      }
    })
  }

  function paVisibleTurn(scroll, anchors) {
    if (scroll.scrollTop > 0 && scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 1) return anchors.length
    const edge = scroll.getBoundingClientRect().top + 25
    let low = 0, high = anchors.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (anchors[mid].getBoundingClientRect().top <= edge) low = mid + 1
      else high = mid
    }
    return Math.max(1, low)
  }

  function PaTurnRail({ turns, privateMedia, scrollRef }) {
    const items = useMemo(() => paRailItems(turns, privateMedia), [turns, privateMedia])
    const [activeTurn, setActiveTurn] = useState(1)
    const rail = useRef(null)
    useEffect(() => {
      const scroll = scrollRef.current
      if (!rail.current || !scroll) return
      const anchors = scroll.querySelectorAll('.kode-pa-turn-user')
      const update = () => setActiveTurn(paVisibleTurn(scroll, anchors))
      const resize = new ResizeObserver(() => {
        rail.current?.style.setProperty('--dsh-conversation-viewport-height', scroll.clientHeight + 'px')
        update()
      })
      resize.observe(scroll)
      resize.observe(scroll.querySelector('.kode-pa-chat-column'))
      scroll.addEventListener('scroll', update)
      return () => {
        resize.disconnect()
        scroll.removeEventListener('scroll', update)
      }
    }, [items, scrollRef])
    if (items.length < 2) return null
    // A mixed-version host may still have the previous chat bundle.
    let TurnNavigator
    try { TurnNavigator = require('@kode/dsh-chat').TurnNavigator } catch { return null }
    if (!TurnNavigator) return null
    return h('div', { className: 'kode-pa-turn-rail', ref: rail },
      h(TurnNavigator, {
        items, activeTurn,
        t: (_, params) => params ? 'Turn ' + params.turn : 'Turns',
        onNavigate: item => {
          const scroll = scrollRef.current
          const target = scroll.querySelectorAll('.kode-pa-turn-user')[item.turn - 1]
          if (!target) return
          scroll.scrollTo({
            top: scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - 24,
            behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
          })
        },
      }))
  }

  function KodePaPage({ sessions } = {}) {
    const [activeTab, setActiveTab] = useState(() => {
      const next = requestedPaTab
      requestedPaTab = null
      return PA_TABS.some(tab => tab.id === next) ? next : 'chat'
    })
    useEffect(() => {
      const onOpenTab = event => {
        const next = event?.detail?.tab ?? requestedPaTab
        requestedPaTab = null
        if (PA_TABS.some(tab => tab.id === next)) setActiveTab(next)
      }
      window.addEventListener?.('kode-pa-open-tab', onOpenTab)
      return () => window.removeEventListener?.('kode-pa-open-tab', onOpenTab)
    }, [])
    const [paState, setPaState] = useState(null)
    const [collabExpanded, setCollabExpanded] = useState(false)
    const [proposals, setProposals] = useState([])
    const [profile, setProfile] = useState(null)
    const [revisions, setRevisions] = useState([])
    const [revertingRevisionId, setRevertingRevisionId] = useState(null)
    const [memoryConflict, setMemoryConflict] = useState(null)
    const proposalFilter = 'pending'
    const [loading, setLoading] = useState(true)
    const [unavailable, setUnavailable] = useState(false)
    const [busy, setBusy] = useState(false)
    const [runtimeBusy, setRuntimeBusy] = useState(false)
    const [rotating, setRotating] = useState(false)
    const [incognito, setIncognito] = useState('')
    const [queue, setQueue] = useState([])
    const [submitting, setSubmitting] = useState(false)
    const mainDraft = useRef(null)
    const restoreScroll = useRef(null)
    const privateRef = useRef('')
    const sendingRef = useRef(false)
    useEffect(() => {
      const close = () => {
        if (!privateRef.current) return
        const id = privateRef.current
        privateRef.current = ''
        publishPaSummary({ incognitoSessionId: null, incognitoRuntimeSessionId: null })
        void paRequest('/incognito/' + id, { method: 'DELETE', keepalive: true }).catch(() => {})
      }
      window.addEventListener('pagehide', close)
      window.addEventListener('beforeunload', close)
      return () => {
        window.removeEventListener('pagehide', close)
        window.removeEventListener('beforeunload', close)
        close()
      }
    }, [])
    const [notice, setNotice] = useState(null)
    const [memoryNotice, setMemoryNotice] = useState(null)
    const [draft, setDraft] = useState(() => {
      try { return localStorage.getItem('kode.pa.draft') ?? '' } catch { return '' }
    })
    useEffect(() => {
      if (incognito || privateRef.current) return
      try { localStorage.setItem('kode.pa.draft', draft) } catch {}
    }, [draft, incognito])
    const [caretPos, setCaretPos] = useState(0)
    const [mentionActiveIdx, setMentionActiveIdx] = useState(0)
    const [mentionDismissedStart, setMentionDismissedStart] = useState(null)
    const [targetDevice, setTargetDevice] = useState('')
    const [lastReceipt, setLastReceipt] = useState(null)
    const [awaitingCursor, setAwaitingCursor] = useState(false)
    const [selectedBackend, setSelectedBackend] = useState('')
    const [selectedModel, setSelectedModel] = useState('')
    const [selectedEffort, setSelectedEffort] = useState('')
    const [agentDirData, setAgentDirData] = useState(null)
    const [backendModelDirData, setBackendModelDirData] = useState(null)
    const [streamEvents, setStreamEvents] = useState([])
    const [localMessages, setLocalMessages] = useState([])
    const [plusMenuOpen, setPlusMenuOpen] = useState(false)
    const [voiceActive, setVoiceActive] = useState(false)
    const [voiceStatus, setVoiceStatus] = useState('')

    const textareaRef = useRef(null)
    const chatScrollRef = useRef(null)
    const chatStickBottomRef = useRef(true)
    const chatForceScrollRef = useRef(true)
    const wakeStreamRef = useRef(null)
    const voiceRunRef = useRef(null)
    // The same composition settle window as the shipped DSH Lexical keymap.
    const composition = useMemo(() => composerEnterGuard(), [])
    const files = useComposerAttachments(incognito, activeTab === 'chat' && !submitting && !rotating, setDraft, textareaRef)
    const picker = useRef(null)
    const recall = useRef(null)
    useEffect(() => {
      recall.current = null
      return composerArrowGuard.register(() => textareaRef.current, { isComposing: () => composition.isComposing() })
    }, [incognito])

    const watchesSnap = typeof useWatches === 'function' ? useWatches() : { data: null }
    const botsSnap = typeof useBots === 'function' ? useBots() : { data: null }

    const activePaSessionId = incognito || resolvePaSessionId(paState, lastReceipt)

    const reply = usePaQuote(JSON.stringify([incognito, activePaSessionId]), textareaRef)
    useEffect(() => {
      const attach = () => {
        const quote = requestedActivityQuote
        if (!quote || incognito || loading) return
        requestedActivityQuote = null
        reply.insert(quote.text, quote.author, quote.itemRef)
        requestAnimationFrame(() => textareaRef.current?.focus())
      }
      attach()
      window.addEventListener('kode-pa-open-tab', attach)
      return () => window.removeEventListener('kode-pa-open-tab', attach)
    }, [incognito, activePaSessionId, activeTab, loading])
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
    const stateEffort = typeof paState?.pa_state?.reasoning_effort === 'string' ? paState.pa_state.reasoning_effort.trim() : ''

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
    const effortCatalog = useMemo(
      () => resolvePaEffortOptions(modelCatalog, selectedEffort || stateEffort
        || (backendModelDirData || agentDirData)?.selection?.reasoningEffort),
      [modelCatalog, selectedEffort, stateEffort, backendModelDirData, agentDirData],
    )
    const effectiveEffort = effortCatalog.current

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
          if (!incognito && value?.compact_status) setPaState(prev => prev && ({ ...prev, compact_status: value.compact_status }))
          const queued = value?.session?.queued_inputs ?? value?.dto?.queued_inputs ?? value?.queued_inputs
          if (Array.isArray(queued)) setQueue(queued)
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
    const mainStreaming = !incognito && Boolean(isRunning)
    useEffect(() => {
      if (Boolean(paSummarySnap.streaming) !== mainStreaming) {
        publishPaSummary({ streaming: mainStreaming })
      }
    }, [mainStreaming])
    useEffect(() => () => {
      if (paSummarySnap.streaming) publishPaSummary({ streaming: false })
    }, [])
    const compact = incognito ? null : streamEvents.findLast(e => e.type === 'pa.compact_status')?.payload ?? paState?.compact_status
    const queueAction = async (item, action, text) => {
      const path = '/sessions/' + activePaSessionId + '/queue/' + encodeURIComponent(item.id ?? item.item_id)
      if (action === 'edit' && !text?.trim()) return
      try {
        await paRequest(path + (action === 'steer' ? '/steer' : ''), {
          method: action === 'edit' ? 'PATCH' : action === 'steer' ? 'POST' : 'DELETE',
          body: text ? { text } : undefined,
        })
        setQueue(rows => rows.flatMap(row => row !== item ? [row] : text ? [{ ...row, text }] : []))
        wakeStreamRef.current?.()
      } catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
    }

    // Force scroll to bottom whenever entering/returning to chat or switching PA session.
    useEffect(() => {
      if (activeTab === 'chat') {
        chatForceScrollRef.current = true
        chatStickBottomRef.current = true
      }
    }, [activeTab, activePaSessionId])

    // Auto-scroll to bottom on initial history load, returning to chat, or streaming updates when pinned.
    useEffect(() => {
      const el = chatScrollRef.current
      if (!el || activeTab !== 'chat') return
      if (restoreScroll.current !== null && streamEvents.length) {
        el.scrollTop = restoreScroll.current
        restoreScroll.current = null
        chatForceScrollRef.current = chatStickBottomRef.current = false
        return
      }
      const force = chatForceScrollRef.current || chatStickBottomRef.current
      if (!shouldPaAutoScrollToBottom({
        force,
        scrollTop: el.scrollTop,
        clientHeight: el.clientHeight,
        scrollHeight: el.scrollHeight,
      })) return
      const snapToBottom = () => {
        const node = chatScrollRef.current
        if (!node) return
        node.scrollTop = node.scrollHeight
      }
      snapToBottom()
      const frame = requestAnimationFrame(() => {
        snapToBottom()
        if (timelineTurns.length > 0) chatForceScrollRef.current = false
      })
      return () => cancelAnimationFrame(frame)
    }, [timelineTurns.length, streamEvents.length, localMessages.length, activeTab, activePaSessionId, reply.quote])

    // Auto-resize composer textarea cleanly.
    useEffect(() => {
      const el = textareaRef.current
      if (!el) return
      el.style.height = 'auto'
      el.style.height = `${Math.min(180, Math.max(44, el.scrollHeight))}px`
    }, [draft])

    // Cleanup voice recognition on unmount.
    useEffect(() => () => {
      voiceRunRef.current?.stop?.()
      voiceRunRef.current?.dispose?.()
      voiceRunRef.current = null
    }, [])

    const loadAll = useCallback(async (status = proposalFilter) => {
      try {
        const [stateRes, propRes, profRes, revRes] = await Promise.all([
          paRequest('/state'),
          paRequest(`/proposals?status=${encodeURIComponent(status)}`),
          paRequest('/profile').catch(() => ({ data: null })),
          paRequest('/revisions').catch(() => ({ data: null })),
        ])
        const nextProposals = Array.isArray(propRes.data?.proposals) ? propRes.data.proposals : []
        const nextRevisions = Array.isArray(revRes?.data?.revisions) ? [...revRes.data.revisions].reverse() : null
        setPaState(stateRes.data)
        setProposals(nextProposals)
        if (profRes?.data) setProfile(profRes.data)
        if (nextRevisions !== null) setRevisions(nextRevisions)
        setUnavailable(false)
        publishPaSummary({ state: stateRes.data, config: null, ...(profRes?.data ? { profile: profRes.data } : {}), unavailable: false, loaded: true })
        return { state: stateRes.data, proposals: nextProposals, profile: profRes?.data ?? null, revisions: nextRevisions ?? [] }
      } catch (error) {
        if (error?.status === 404 || !error?.status) {
          setUnavailable(true)
          publishPaSummary({ unavailable: true, loaded: true })
        } else {
          setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return null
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

    const applyRuntimeUpdate = async ({ backendKey, model, reasoningEffort }) => {
      if (runtimeBusy) return
      const payload = buildPaRuntimeUpdateRequest({ backendKey, model, reasoningEffort })
      if (!payload.backend_key && !payload.model && !payload.reasoning_effort) return
      const prevBackend = selectedBackend
      const prevModel = selectedModel
      const prevEffort = selectedEffort
      if (payload.backend_key) setSelectedBackend(payload.backend_key)
      if (payload.model) setSelectedModel(payload.model)
      else if (payload.backend_key && payload.backend_key !== effectiveBackend) setSelectedModel('')
      if (payload.reasoning_effort) setSelectedEffort(payload.reasoning_effort)
      else if (payload.model && payload.model !== effectiveModel) setSelectedEffort('')
      else if (payload.backend_key && payload.backend_key !== effectiveBackend) setSelectedEffort('')
      setRuntimeBusy(true)
      setNotice(null)
      try {
        const { data } = await paRequest('/runtime', {
          method: 'PUT',
          body: payload,
        })
        const nextBackend = typeof data?.backend_key === 'string' && data.backend_key.trim() ? data.backend_key.trim() : (payload.backend_key || effectiveBackend)
        const nextModel = typeof data?.model === 'string' && data.model.trim() ? data.model.trim() : (payload.model || '')
        const nextEffort = typeof data?.reasoning_effort === 'string' && data.reasoning_effort.trim()
          ? data.reasoning_effort.trim()
          : (payload.reasoning_effort || '')
        const nextSessionId = normalizePaSessionId(data?.session_id)
        setSelectedBackend(nextBackend)
        setSelectedModel(nextModel)
        setSelectedEffort(nextEffort)
        setPaState(prev => {
          const updated = {
            ...(prev ?? {}),
            pa_state: {
              ...(prev?.pa_state ?? {}),
              backend_key: nextBackend,
              model: nextModel,
              reasoning_effort: nextEffort || null,
              ...(nextSessionId ? { active_session_cursor: nextSessionId } : {}),
            },
          }
          publishPaSummary({ state: updated })
          return updated
        })
        if (nextSessionId) {
          const nextReceipt = { ...(lastReceipt ?? {}), session_id: nextSessionId, session: null }
          setLastReceipt(nextReceipt)
          publishPaSummary({ lastReceipt: nextReceipt })
          setLocalMessages([])
        }
        if (data?.rotated && nextSessionId) {
          setNotice({ tone: 'info', text: kodeT('已切换至新 PA 会话，偏好与标准已保留。') })
        } else {
          setNotice({ tone: 'info', text: kodeT('运行时配置已更新。') })
        }
      } catch (error) {
        setSelectedBackend(prevBackend)
        setSelectedModel(prevModel)
        setSelectedEffort(prevEffort)
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRuntimeBusy(false)
      }
    }

    const sendMessage = async (overrideText = null, mode = isRunning ? 'queue' : undefined) => {
      const body = String(overrideText ?? draft).trim()
      const text = paQuotedPrompt(body, overrideText === null ? reply.quote : null)
      const attachments = overrideText === null ? files.items.map(item => item.ref) : []
      if ((!body && !attachments.length) || (attachments.length && files.blocked) || sendingRef.current || rotating) return
      if (attachments.length && !incognito && (paState?.devices?.length && !paState.devices.some(device => device.online && (!paState.pa_state?.primary_device_id || device.device_id === paState.pa_state.primary_device_id)))) {
        setNotice({ tone: 'warn', text: kodeT('主设备离线时暂不支持发送附件') })
        return
      }
      sendingRef.current = true
      setSubmitting(true)
      const clientMsgId = typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : `pa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const ctxProp = !incognito && overrideText === null && reply.quote?.itemRef?.proposalId
        ? { id: reply.quote.itemRef.proposalId } : null
      if (overrideText === null) { setDraft(''); reply.clear() }
      setLocalMessages(prev => [...prev, {
        id: clientMsgId,
        kind: 'message',
        role: 'user',
        text: [text, ...attachments.map(file => 'Attached file: ' + file.path)].filter(Boolean).join('\n'),
        proposalId: ctxProp?.id ?? null,
        ts: Date.now(),
      }])

      setNotice(null)
      try {
        const { data } = await paRequest(incognito ? '/incognito/' + incognito + '/messages' : '/messages', {
          method: 'POST',
          body: incognito ? { text, mode, attachments } : buildPaMessageRequest({
            attachments,
            mode,
            text,
            clientMsgId,
            contextProposalId: ctxProp?.id,
            targetDeviceId: targetDevice,
            backendKey: effectiveBackend || undefined,
            model: effectiveModel || undefined,
            reasoningEffort: effectiveEffort || undefined,
          }),
        })
        if (privateRef.current !== incognito) return
        if (!incognito && text) archiveComposerText('pa', text, 'sent')
        if (attachments.length) files.commit()
        if (data?.session?.steer_fallback) setNotice({ tone: 'info', text: kodeT('不支持插话，已排队') })
        if (incognito) { wakeStreamRef.current?.(); return }
        if (data?.session_id || data?.session) {
          setLastReceipt(data)
          publishPaSummary({ lastReceipt: data })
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
        void loadAll(proposalFilter)
      } catch (error) {
        if (privateRef.current !== incognito) return
        setLocalMessages(rows => rows.filter(row => row.id !== clientMsgId))
        if (overrideText === null) { setDraft(current => current || body); reply.restore() }
        setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        sendingRef.current = false
        setSubmitting(false)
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

    const toggleIncognito = async () => {
      if (submitting || rotating) return
      setRotating(true)
      try {
        if (incognito) {
          files.clear()
          await paRequest('/incognito/' + incognito, { method: 'DELETE' })
          privateRef.current = ''
          setIncognito('')
          publishPaSummary({ incognitoSessionId: null, incognitoRuntimeSessionId: null })
          const saved = mainDraft.current
          setDraft(saved?.draft ?? '')
          setLocalMessages(saved?.messages ?? [])
          restoreScroll.current = saved?.scroll ?? 0
          mainDraft.current = null
        } else {
          const { data } = await paRequest('/incognito', { method: 'POST' })
          if (!data?.incognito_session_id) throw new Error(kodeT('服务暂不可用'))
          mainDraft.current = { draft, messages: localMessages, scroll: chatScrollRef.current?.scrollTop ?? 0 }
          privateRef.current = String(data.incognito_session_id)
          setIncognito(privateRef.current)
          publishPaSummary({
            incognitoSessionId: privateRef.current,
            incognitoRuntimeSessionId: data.incognito_runtime_session_id ? String(data.incognito_runtime_session_id) : null,
          })
          setDraft('')
          setLocalMessages([])
        }
        setQueue([])
        setStreamEvents([])
        setActiveTab('chat')
        setPlusMenuOpen(false)
        setNotice(null)
      } catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
      finally { setRotating(false) }
    }

    const saveTasteSlot = async (slotKey, value, overrideProfile = null, meta = null) => {
      setBusy(true)
      setMemoryNotice(null)
      setMemoryConflict(null)
      try {
        const latest = overrideProfile ?? profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: { ...buildTasteSlotUpdate(latest, slotKey, value), ...(meta ? { taste_meta: { [slotKey]: meta } } : {}) },
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('品位卡已保存。') })
        return true
      } catch (error) {
        if (error?.status === 409) {
          setMemoryConflict({
            kind: 'taste',
            slotKey,
            value,
            message: kodeT('偏好与标准已被其他设备更新，请刷新后重试。'),
          })
        } else {
          setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const saveDodRules = async (rules, overrideProfile = null) => {
      setBusy(true)
      setMemoryNotice(null)
      setMemoryConflict(null)
      try {
        const latest = overrideProfile ?? profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: { ...buildDodRulesUpdate(latest, rules), replace_dod: true },
        })
        setProfile(data)
        publishPaSummary({ profile: data })
        setMemoryNotice({ tone: 'info', text: kodeT('验证规则已保存。') })
        return true
      } catch (error) {
        if (error?.status === 409) {
          setMemoryConflict({
            kind: 'dod',
            rules,
            message: kodeT('偏好与标准已被其他设备更新，请刷新后重试。'),
          })
        } else {
          setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        }
        return false
      } finally {
        setBusy(false)
      }
    }

    const retryMemoryConflict = async () => {
      const pending = memoryConflict
      if (!pending || busy) return
      setMemoryConflict(null)
      setBusy(true)
      try {
        const fresh = await paRequest('/profile')
        if (fresh?.data) {
          setProfile(fresh.data)
          publishPaSummary({ profile: fresh.data })
        }
        setBusy(false)
        if (pending.kind === 'taste') {
          await saveTasteSlot(pending.slotKey, pending.value, fresh?.data ?? null)
        } else if (pending.kind === 'dod') {
          await saveDodRules(pending.rules, fresh?.data ?? null)
        }
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
        setBusy(false)
      }
    }

    const revertRevision = async revisionId => {
      if (!revisionId || busy || revertingRevisionId) return
      setRevertingRevisionId(revisionId)
      setMemoryNotice(null)
      try {
        const { data } = await paRequest(`/revisions/${encodeURIComponent(revisionId)}/revert`, {
          method: 'POST',
        })
        const updated = data?.revision
        if (updated?.revision_id) {
          setRevisions(prev => prev.map(item => item.revision_id === updated.revision_id ? updated : item))
        }
        setMemoryNotice({ tone: 'info', text: kodeT('已回滚进化版本 {id}。', { id: revisionId }) })
        await loadAll(proposalFilter)
      } catch (error) {
        setMemoryNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })
      } finally {
        setRevertingRevisionId(null)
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
    const collabRows = useMemo(() => incognito ? [] : collectPaCollabTimeline(paState), [paState, incognito])
    const openCollabRow = row => {
      if (!row) return
      if (row.canOverride) { setActiveTab('inbox'); return }
      if (row.targetSessionId && typeof openBotChat === 'function') {
        void Promise.resolve(openBotChat(row.targetSessionId)).catch(() => {})
        return
      }
      setActiveTab('inbox')
      if (row.botName && typeof insertComposerSnippet === 'function') {
        insertComposerSnippet(`@${row.botName} `)
      }
    }
    const onlineCount = devices.filter(d => d.online).length
    const allMentionItems = useMemo(() => collectPaMentionItems(devices), [devices])
    const mentionTrigger = useMemo(() => findPaMentionTrigger(draft, caretPos), [draft, caretPos])
    const mentionOpen = !incognito && Boolean(mentionTrigger && mentionTrigger.start !== mentionDismissedStart)
    const [fileMentions, setFileMentions] = useState([])
    useEffect(() => {
      setFileMentions([])
      if (!mentionOpen || !activePaSessionId) return
      const controller = new AbortController()
      const query = mentionTrigger.query
      const dir = query.slice(0, query.lastIndexOf('/') + 1) || '.'
      const timer = setTimeout(async () => {
        try {
          const params = new URLSearchParams({ session_id: activePaSessionId, path: dir })
          const response = await fetchHost('/api/kode/fs/list?' + params, { signal: controller.signal }, 'local')
          if (!response.ok) return
          const { entries } = await response.json()
          if (controller.signal.aborted) return
          setFileMentions(entries.filter(entry => !entry.name.startsWith('.') && !/["\r\n]/.test(entry.name)).map(entry => {
            const fullPath = (dir === '.' ? '' : dir) + entry.name + (entry.kind === 'directory' ? '/' : '')
            return { kind: 'workspace', id: 'file:' + fullPath, label: entry.name, fullPath,
              insertText: /\s/.test(fullPath) ? '@"' + fullPath + '" ' : '@' + fullPath + ' ' }
          }))
        } catch { /* Directory listings are optional for headless sessions. */ }
      }, 150)
      return () => { clearTimeout(timer); controller.abort() }
    }, [mentionOpen, activePaSessionId, mentionTrigger?.query])
    const mentionItems = useMemo(
      () => mentionOpen ? [...filterPaMentionItems(allMentionItems, mentionTrigger?.query), ...filterPaMentionItems(fileMentions, mentionTrigger?.query).slice(0, 20)] : [],
      [mentionOpen, allMentionItems, fileMentions, mentionTrigger],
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
    const totalPendingCount = useActivity().data?.summary?.actionCount ?? paInboxReviewCount(unavailable ? null : paState, localInboxTasks)
    const paSummary = usePaSummary()
    const paIdentity = resolvePaIdentity(paState ?? paSummary.state, paSummary.config)
    const paAvatarLibrary = typeof useAvatarLibrary === 'function' ? useAvatarLibrary(Boolean(paIdentity.avatar)) : { avatars: [], loaded: false }
    const [paBgDisplay] = typeof useBackgroundPreference === 'function' ? useBackgroundPreference() : ['still']
    const paArtwork = paBgDisplay !== 'off' && paIdentity.avatar
      ? ((typeof findAvatarArtwork === 'function'
        ? findAvatarArtwork(paAvatarLibrary?.avatars, paIdentity.avatar)
        : paAvatarLibrary?.avatars?.find?.(item => item.id === paIdentity.avatar || item.aliases?.includes(paIdentity.avatar))) ?? null)
      : null
    const paBgImage = typeof localArtworkUrl === 'function'
      ? localArtworkUrl(paArtwork?.background, typeof sceneBackgroundOptions === 'function' ? sceneBackgroundOptions() : undefined)
      : (paArtwork?.background ?? null)
    const paBgVideo = typeof localArtworkUrl === 'function' ? localArtworkUrl(paArtwork?.backgroundVideo) : (paArtwork?.backgroundVideo ?? null)
    const paHasScene = Boolean(!incognito && (paBgImage || paBgVideo))
    const paShowVideo = Boolean(paHasScene && paBgVideo && (paBgDisplay === 'motion' || !paBgImage))
    const paMotionActive = Boolean(paShowVideo && paBgDisplay === 'motion')
    const totalPartnerCount = devices.reduce((sum, device) => sum + resolveDevicePartnerRoster(device).partners.length, 0)
    const botNameFor = task => botsSnap?.data?.bots?.find(bot => bot.id === task.bot)?.name ?? task.bot ?? paIdentity.name
    const displayModelName = modelCatalog.options.find(opt => opt.id === (streamState.latestModel || effectiveModel))?.label
      || streamState.latestModel
      || effectiveModel
      || ''

    return h('div', {
      className: incognito ? 'kode-pa-page is-incognito' : 'kode-pa-page',
      'data-kode-scene-motion': activeTab === 'chat' && paMotionActive ? '' : undefined,
    },
      // Plan A Native Isomorphic Top Header Bar (clean, zero topbar selects)
      h('header', { className: 'kode-pa-topbar', 'data-window-drag': '' },
        h('div', { className: 'kode-pa-topbar-left' },
          h('span', { className: 'kode-pa-brand' },
            h(PaAvatar, { avatar: paIdentity.avatar, size: 22, orb: true, compact: true }),
            h('span', { className: 'kode-pa-brand-name' }, paIdentity.name),
            incognito && h('span', { className: 'kode-pa-incognito-status' },
              h(IconEyeOffOutlineRegular, { size: 12 }), kodeT('无痕中'))),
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
            className: 'kode-pa-incognito-btn',
            'data-pa-action': 'incognito-toggle',
            disabled: submitting || rotating || unavailable,
            'data-window-drag-exclude': '',
            title: incognito ? kodeT('退出无痕会话并返回主线（临时记录将被清除）') : kodeT('无痕会话'),
            onClick: () => void toggleIncognito(),
          }, paSvgIcon(['M3 12.5h18', 'M5.5 12.5l2.5-7.2h8l2.5 7.2', 'M5.5 16.3a2.7 2.7 0 1 0 5.4 0a2.7 2.7 0 1 0-5.4 0', 'M13.1 16.3a2.7 2.7 0 1 0 5.4 0a2.7 2.7 0 1 0-5.4 0', 'M10.9 16.3h2.2'], 14, 1.5),
            h('span', null, incognito ? kodeT('退出无痕') : kodeT('无痕会话'))))),
      incognito && activeTab === 'chat' && h('div', { className: 'kode-pa-incognito-banner' },
        kodeT('当前为无痕会话 · 不参与记忆提炼与活动记录，退出后自动清除')),

      notice && h('div', { className: 'kode-pa-notice', 'data-tone': notice.tone || 'info', role: 'status' },
        h('span', null, notice.text),
        h('button', { type: 'button', className: 'kode-pa-btn-txt', 'aria-label': kodeT('关闭提示'), onClick: () => setNotice(null) }, '×')),

      h('div', { className: 'kode-pa-body' },
        // Tab 1: Native-Style PA Chat View
        activeTab === 'chat' && h('section', {
          className: 'kode-pa-chat-panel',
          'data-empty': !timelineTurns.length,
          role: 'tabpanel',
          'aria-label': kodeT('对话'),
          'data-kode-scene': paHasScene ? '' : undefined,
          'data-kode-scene-motion': paMotionActive ? '' : undefined,
          style: paHasScene && paBgImage ? { '--kode-scene-image': `url(${JSON.stringify(paBgImage)})` } : undefined,
        },
          h(PaCollabStrip, {
            rows: collabRows,
            expanded: collabExpanded,
            onToggle: () => setCollabExpanded(value => !value),
            onOpen: openCollabRow,
            onInbox: () => setActiveTab('inbox'),
          }),
          paShowVideo && typeof BackgroundVideo === 'function' && h('div', {
            className: 'kode-scene-video kode-pa-scene-video',
            'data-scene-mode': paBgDisplay === 'motion' ? 'motion' : 'still',
            'aria-hidden': true,
          }, h(BackgroundVideo, { key: paBgVideo, src: paBgVideo, poster: paBgImage, animate: paBgDisplay === 'motion', reuse: true })),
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
                h('div', {
                  className: 'kode-pa-chat-scroll',
                  ref: chatScrollRef,
                  'aria-live': 'polite',
                  onScroll: event => {
                    const node = event.currentTarget
                    chatStickBottomRef.current = shouldPaAutoScrollToBottom({
                      scrollTop: node.scrollTop,
                      clientHeight: node.clientHeight,
                      scrollHeight: node.scrollHeight,
                    })
                  },
                },
                  h(PaTurnRail, {
                    key: activePaSessionId, turns: timelineTurns, scrollRef: chatScrollRef,
                    privateMedia: incognito ? files.privateMedia : null,
                  }),
                  h('div', { className: 'kode-pa-chat-column' },
                    timelineTurns.length > 0
                      ? timelineTurns.map(turn => {
                          if (turn.kind === 'relay') return h(HistoricalRelay, { key: turn.id, sessions, allowRemote: true, relay: turn.relay, time: turn.ts })
                          if (turn.kind === 'user') {
                            const input = paDisplayInput(turn.text, turn.meta)
                            if (input.event) return h(PaSystemEvent, { key: turn.id, event: input.event })
                            if (!input.text) return null
                            const split = splitPaUserMessage(input.text, incognito ? files.privateMedia : null)
                            return h('div', { key: turn.id, className: 'kode-pa-turn-user' },
                              turn.proposalId && h('span', { className: 'kode-pa-user-prop-tag' }, kodeT('关联提案 #{id}', { id: turn.proposalId })),
                              split.attachments.length > 0 && h(AttachmentPreviews, {
                                attachments: split.attachments, side: 'user', sessionId: activePaSessionId,
                                renderFileIcon: item => h(FileTypeIcon, item.kind === 'directory' ? { kind: 'folder' } : { path: item.name }),
                              }),
                              split.text && h(UserMessageBubble, { className: 'kode-pa-user-bubble' }, h(PaQuotedBody, { text: split.text })),
                              split.text && h(PaQuoteAction, { text: split.text, author: kodeT('你'), insert: reply.insert }))
                          }
                          if (turn.kind === 'notice') {
                            return h('div', { key: turn.id, className: 'kode-pa-inline-notice', role: 'status' }, turn.text)
                          }
                          return h(PaAssistantTurn, {
                            onQuote: reply.insert, author: paIdentity.name,
                            key: turn.id,
                            turn,
                            sessionId: activePaSessionId,
                            addReference: file => setDraft(value => value + ' @"' + (file.path ?? file) + '" '),
                            fallbackModel: displayModelName,
                            busy,
                            onRetry: prompt => void sendMessage(prompt),
                          })
                        })
                      : h('div', { className: 'kode-pa-welcome-hero' },
                          h('h2', { className: 'kode-pa-welcome-title' },
                            h(PaAvatar, { avatar: paIdentity.avatar, size: 32, preview: true, orb: true }), paIdentity.name),
                          h('p', { className: 'kode-pa-welcome-sub' },
                            loading
                              ? kodeT('正在同步状态…')
                              : awaitingCursor
                                ? kodeT('正在连接 PA 会话…')
                                : kodeT('向 PA 下发任务、核对待拍板提案，或跨设备协调你的伙伴。')),
                          !incognito && h('div', { className: 'kode-pa-suggestions' },
                            ...PA_QUICK_SUGGESTIONS.map(item => h('button', {
                              key: item.id,
                              type: 'button',
                              className: 'kode-pa-suggestion-card',
                              disabled: busy,
                              onClick: () => void sendMessage(kodeT(item.prompt)),
                            },
                              h('span', { className: 'kode-pa-suggestion-title' }, kodeT(item.title)),
                              h('span', { className: 'kode-pa-suggestion-sub' }, kodeT(item.subtitle)))))),
                    compact && h('div', { className: 'kode-pa-compact-row', 'data-phase': compact.phase },
                      h('details', null, h('summary', null, compact.phase === 'reinjected' ? kodeT('已恢复上下文') : compact.phase === 'degraded' ? kodeT('恢复失败') : kodeT('正在整理上下文')),
                        h('small', null, paFormatClock(compact.at_ms), ' · ', compact.summary)),
                      compact.phase === 'degraded' && h('button', { className: 'kode-pa-btn-sec', onClick: () => void paRequest('/reconcile', { method: 'POST' }).then(() => loadAll(proposalFilter)).catch(error => setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) })) }, kodeT('重试重注'))))),

                // Native DSH Composer Dock
                h('div', { className: 'kode-pa-composer-dock' },
                  !incognito && paOfflineQueueCount(paState) > 0 && h('small', { role: 'status' },
                    kodeT('{n} 条消息离线排队中，主设备恢复在线后自动派发', { n: paOfflineQueueCount(paState) })),
                  !incognito && queue.length > 0 && h(PaQueueDock, { queue, queueAction }),
                  h(ComposerShell, { files },
                    h(PaQuotePreview, reply),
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
                      placeholder: incognito ? kodeT('无痕会话') : kodeT('向 PA 下发任务、核对待拍板提案或跨设备协调，/ 调用指令，@ 伙伴或工作区'),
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
                      onCompositionStart: composition.onCompositionStart,
                      onCompositionEnd: composition.onCompositionEnd,
                      onKeyDown: event => {
                        if (mentionOpen && !composition.isComposing(event)) {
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
                          if (event.key === 'Escape') {
                            event.preventDefault()
                            setMentionDismissedStart(mentionTrigger?.start ?? null)
                            return
                          }
                        }
                        if (!incognito && !mentionOpen && !composition.isComposing(event) && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
                          const key = composerArrowName(event)
                          if (key === 'ArrowUp' || key === 'ArrowDown') {
                            const el = event.currentTarget
                            const step = composerRecallStep(recall.current, key === 'ArrowUp' ? 'up' : 'down', draft,
                              { start: el.selectionStart, end: el.selectionEnd }, () => composerRecallEntries('pa', [], draft))
                            recall.current = step.nav
                            if (step.text !== undefined) {
                              event.preventDefault()
                              setDraft(step.text)
                              requestAnimationFrame(() => el.setSelectionRange(step.text.length, step.text.length))
                              return
                            }
                          }
                        }
                        // Do not preventDefault on a composing Enter: the IME
                        // needs it to commit the candidate into the textarea.
                        if (!composerShouldSubmitOnEnter(event, composition)) return
                        if (mentionOpen && mentionItems.length > 0) {
                          event.preventDefault()
                          selectMentionItem(mentionItems[clampedMentionIdx])
                          return
                        }
                        event.preventDefault()
                        void sendMessage(null, isRunning && (event.metaKey || event.ctrlKey) ? 'steer' : undefined)
                      },
                    }),
                    h('div', { className: 'kode-pa-comp-bar' },
                      h('div', { className: 'kode-pa-comp-left' },
                        h('input', { type: 'file', multiple: true, hidden: true, ref: picker, onChange: event => {
                          files.add(Array.from(event.target.files))
                          event.target.value = ''
                        } }),
                        h(PaPlusMenu, {
                          open: plusMenuOpen, setOpen: setPlusMenuOpen, incognito,
                          attach: () => picker.current?.click(), attachmentBusy: submitting || rotating,
                          insert: insertComposerSnippet, pending: totalPendingCount, online: onlineCount || devices.length,
                          backendCatalog, runtimeDisabled: runtimeBusy || unavailable,
                          switchBackend: backendKey => void applyRuntimeUpdate({ backendKey }),
                          manage: () => {
                            try { openSettings(avatarContext.slots, 'kode-agents') }
                            catch (error) { setNotice({ tone: 'warn', text: paErrorMessage(error, kodeT) }) }
                          },
                          devices, targetDevice, setTargetDevice,
                        })),

                      h('div', { className: 'kode-pa-comp-right' },
                        h(PaRuntimeMenu, {
                          'data-pa-runtime': 'model', 'aria-label': kodeT('切换模型'),
                          value: effectiveModel, fallback: kodeT('默认模型'), items: modelCatalog.options,
                          disabled: incognito || runtimeBusy || unavailable,
                          onSelect: model => void applyRuntimeUpdate({ backendKey: effectiveBackend || undefined, model }),
                        }),
                        h(PaRuntimeMenu, {
                          'data-pa-runtime': 'effort', 'aria-label': kodeT('推理强度'),
                          value: effectiveEffort, fallback: kodeT('默认'), items: effortCatalog.options,
                          disabled: incognito || runtimeBusy || unavailable,
                          onSelect: id => void applyRuntimeUpdate({ reasoningEffort: id || effortCatalog.defaultEffort }),
                        }),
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
                          : h(IconMicrophoneOutlineRegular, { size: 16 })),
                        isRunning && h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn stop',
                              title: kodeT('停止生成'),
                              'aria-label': kodeT('停止生成'),
                              onClick: () => void interruptStream(),
                            }, h('svg', { width: 12, height: 12, viewBox: '0 0 12 12', fill: 'currentColor', 'aria-hidden': true },
                              h('rect', { x: 2, y: 2, width: 8, height: 8, rx: 1.5 })))
                          , h('button', {
                              type: 'button',
                              className: 'kode-pa-send-btn',
                              title: isRunning ? kodeT('排队发送') : kodeT('发送'),
                              'aria-label': isRunning ? kodeT('排队发送') : kodeT('发送'),
                              disabled: submitting || files.blocked || (!draft.trim() && !files.items.length),
                              onClick: () => void sendMessage(),
                            }, h(IconPaperPlaneOutlineRegular, { size: 16 }))))))))),

        activeTab === 'inbox' && h('section', { className: 'kode-pa-tab-scroll', role: 'tabpanel', 'aria-label': kodeT('收件箱') },
          h(UnifiedActivityFeed, { embedded: true, openSession: openBotChat, proposals, reload: loadAll })),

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
                    const { partners, tasks } = resolveDevicePartnerRoster(device)
                    return h('section', { key: device.device_id, className: 'kode-pa-board-card', 'data-pa-device': device.device_id },
                      h('div', { className: 'kode-pa-board-head' },
                        h('span', { className: 'kode-pa-dev-node' },
                          h('strong', null, paDeviceDisplayName(device)),
                          device.os_arch && h('span', { className: 'kode-pa-board-count' }, device.os_arch),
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
                                modelSig && h('div', { className: 'kode-pa-partner-meta' }, modelSig),
                                ...(() => {
                                  const rows = collabRows.filter(row => row.botId === String(partner.bot_id ?? ''))
                                  const counts = paCollabCounts(rows)
                                  return counts.total ? [h('div', {
                                    className: 'kode-pa-partner-collab',
                                    'data-pa-partner-collab': counts.total,
                                  }, paCollabSummary(counts))] : []
                                })())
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
                            h('span', { className: 'kode-pa-board-task-state' }, task.idle ? kodeT('等待中') : kodeT('运行中')))))))
                  }))
              : h('div', { className: 'kode-pa-empty' },
                  h('h4', null, kodeT('暂无在线设备')),
                  h('p', null, kodeT('设备上线后，将在此展示伙伴任务与工作区摘要。'))))),

        // Tab 4: Memory (Profile Version, Stage 3 Revisions, 8-slot Taste Profile, DoD Rules, Active Threads, Distilled Episodes)
        activeTab === 'alter' && h(PaAlterPanel, { refresh: loadAll }),
        activeTab === 'memory' && h(PaMemoryPanel, {
          profile,
          revisions,
          revertingRevisionId,
          conflict: memoryConflict,
          busy,
          notice: memoryNotice,
          onRetryConflict: retryMemoryConflict,
          onDismissConflict: () => setMemoryConflict(null),
          onRevertRevision: revertRevision,
          onSaveTaste: saveTasteSlot,
          onSaveDod: saveDodRules,
          onDeleteEpisode: deleteEpisode,
          onClearEpisodes: clearEpisodes,
        })))
  }

  const PA_PENDING_IDS_MAX_RETRIES = 4
  const PA_PENDING_IDS_BASE_DELAY_MS = 400
  const paPendingIdsRetry = { cursor: '', attempts: 0, timer: 0, watchers: 0 }

  // PA session "Private Session" switch (panel section + header quick toggle; strictly PA-only).
  function useSessionPaPrivacy(sessionId, sessions) {
    const directoryState = typeof useWorkspaceDirectory === 'function' ? useWorkspaceDirectory() : null
    const transportHost = useSyncExternalStore(
      useCallback(listener => (typeof transport === 'object' && transport?.subscribe ? transport.subscribe(listener) : () => {}), []),
      useCallback(() => (typeof transport === 'object' && typeof transport?.current === 'string' && transport.current ? transport.current : null), []),
    )
    const host = transportHost ?? directoryState?.current ?? 'local'
    const roster = typeof useBotsData === 'function' ? useBotsData() : (typeof botsSnapshot === 'object' ? botsSnapshot?.data : null)
    const treeLinks = typeof useSessionTreeLinks === 'function' ? useSessionTreeLinks() : (typeof sessionTreeStore === 'object' ? sessionTreeStore?.links : undefined)
    const hookCatalogById = typeof useSessionCatalog === 'function' ? useSessionCatalog() : null
    const catalogById = sessions?.list?.getSnapshot?.()?.byId ?? hookCatalogById
    const directorySessions = directoryState?.hosts?.find?.(item => item?.id === 'local')?.sessions
    const snap = usePaSummary()
    const [busy, setBusy] = useState(false)
    const context = {
      paState: snap.state,
      receipt: snap.lastReceipt,
      incognitoSessionId: snap.incognitoSessionId,
      incognitoRuntimeSessionId: snap.incognitoRuntimeSessionId,
      host,
      roster,
      catalogById,
      treeLinks,
      directorySessions,
    }
    const sessionKind = resolvePaPrivacySessionKind(sessionId, context)
    const isPaSession = sessionKind !== null
    const isIncognito = sessionKind === 'incognito'
    const locked = isIncognito
    const mainAliases = sessionKind === 'main' ? resolvePaSessionAliases(context) : []
    const pendingRuntimeIds = Boolean(
      sessionId
      && host === 'local'
      && sessionKind === null
      && !isPartnerOwnedSession(sessionId, context)
      && !snap.unavailable
      && snap.state?.pa_state?.active_runtime_ids_pending === true,
    )
    const pendingCursor = pendingRuntimeIds
      ? (normalizePaSessionId(snap.state?.pa_state?.active_session_cursor) ?? '')
      : ''

    useEffect(() => {
      if (!pendingCursor || typeof refreshPaSummary !== 'function') {
        if (!snap.state?.pa_state?.active_runtime_ids_pending) {
          if (paPendingIdsRetry.timer) {
            clearTimeout(paPendingIdsRetry.timer)
            paPendingIdsRetry.timer = 0
          }
          paPendingIdsRetry.cursor = ''
          paPendingIdsRetry.attempts = 0
        }
        return undefined
      }
      if (paPendingIdsRetry.cursor !== pendingCursor) {
        if (paPendingIdsRetry.timer) {
          clearTimeout(paPendingIdsRetry.timer)
          paPendingIdsRetry.timer = 0
        }
        paPendingIdsRetry.cursor = pendingCursor
        paPendingIdsRetry.attempts = 0
      }
      paPendingIdsRetry.watchers += 1
      if (!paPendingIdsRetry.timer && paPendingIdsRetry.attempts < PA_PENDING_IDS_MAX_RETRIES) {
        const delay = PA_PENDING_IDS_BASE_DELAY_MS * (2 ** paPendingIdsRetry.attempts)
        const timer = setTimeout(() => {
          paPendingIdsRetry.timer = 0
          paPendingIdsRetry.attempts += 1
          void refreshPaSummary()
        }, delay)
        timer?.unref?.()
        paPendingIdsRetry.timer = timer
      }
      return () => {
        paPendingIdsRetry.watchers = Math.max(0, paPendingIdsRetry.watchers - 1)
        if (paPendingIdsRetry.watchers === 0 && paPendingIdsRetry.timer) {
          clearTimeout(paPendingIdsRetry.timer)
          paPendingIdsRetry.timer = 0
        }
      }
    }, [pendingCursor, snap.state])

    useEffect(() => {
      if (sessionKind === 'main' && !snap.profile && !snap.unavailable && typeof refreshPaSummary === 'function') {
        void refreshPaSummary({ includeProfile: true })
      }
    }, [sessionKind, snap.profile, snap.unavailable])

    const isPrivate = isIncognito
      ? true
      : (sessionKind === 'main' && isSessionPaPrivate(snap.profile, sessionId, mainAliases))

    const toggle = useCallback(async () => {
      if (!sessionId || sessionKind !== 'main' || busy || snap.unavailable) return
      setBusy(true)
      const nextValue = !isPrivate
      try {
        const latest = snap.profile ?? (await paRequest('/profile')).data
        const { data } = await paRequest('/profile', {
          method: 'PUT',
          body: buildPrivateScopeUpdate(latest, sessionId, nextValue, mainAliases),
        })
        publishPaSummary({ profile: data })
      } catch (error) {
        if (error?.status === 409) {
          try {
            const fresh = (await paRequest('/profile')).data
            const { data } = await paRequest('/profile', {
              method: 'PUT',
              body: buildPrivateScopeUpdate(fresh, sessionId, nextValue, mainAliases),
            })
            publishPaSummary({ profile: data })
          } catch { /* graceful degrade */ }
        }
      } finally {
        setBusy(false)
      }
    }, [sessionId, sessionKind, busy, snap.unavailable, snap.profile, isPrivate, mainAliases])

    return { isPaSession, isIncognito, isPrivate, locked, busy, unavailable: snap.unavailable, toggle }
  }

  function SessionPaPrivacyAction({ sessionId, sessions }) {
    const { isPaSession, isPrivate, locked, busy, unavailable, toggle } = useSessionPaPrivacy(sessionId, sessions)
    if (!sessionId || !isPaSession || unavailable || (typeof catalogBlank === 'function' && catalogBlank(sessions, sessionId))) return null
    return h('button', {
      type: 'button',
      className: 'kode-pa-privacy-pill',
      'aria-pressed': isPrivate,
      disabled: busy || locked,
      title: kodeT('私密会话（不参与记忆提炼与 PA 活动记录）'),
      onClick: () => { if (!locked) void toggle() },
    }, isPrivate ? kodeT('私密已开启') : kodeT('私密会话'))
  }

  function SessionPaPrivacySection({ sessionId, sessions }) {
    const { isPaSession, isPrivate, locked, busy, unavailable, toggle } = useSessionPaPrivacy(sessionId, sessions)
    if (!sessionId || !isPaSession || unavailable) return null
    const ShieldIcon = typeof IconShieldOutlineRegular !== 'undefined' && IconShieldOutlineRegular
      ? IconShieldOutlineRegular
      : IconShieldOutlineMedium
    return h(SessionPanelRow, {
      compact: true,
      detailInteractive: true,
      icon: h(ShieldIcon, { size: 16 }),
      label: kodeT('私密会话'),
      detail: h('button', {
        type: 'button',
        role: 'switch',
        className: 'kode-pa-switch',
        'aria-checked': isPrivate,
        'aria-label': kodeT('私密会话（不参与记忆提炼与 PA 活动记录）'),
        disabled: busy || locked,
        onClick: event => { event.stopPropagation(); if (!locked) void toggle() },
      }),
      detailTitle: kodeT('私密会话（不参与记忆提炼与 PA 活动记录）'),
      onClick: locked ? undefined : () => void toggle(),
      actionLabel: kodeT('切换私密会话'),
    })
  }
