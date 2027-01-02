  // Modular PA Liquid Glass Evolution Cards, Trial Strip, Habit Promotion,
  // Incognito Hero, System Event Micro-Capsules & Governance Ledger (Stage 4B).
  const PA_EVOLUTION_STYLES = `
  :root {
    --kode-pa-glass-card: rgba(255, 255, 255, 0.86);
    --kode-pa-glass-sub: rgba(244, 246, 250, 0.78);
    --kode-pa-glass-border: rgba(15, 23, 42, 0.085);
    --kode-pa-glass-border-strong: rgba(15, 23, 42, 0.14);
    --kode-pa-glass-divider: rgba(15, 23, 42, 0.065);
    --kode-pa-glass-specular: inset 0 1px 0 rgba(255, 255, 255, 0.90);
    --kode-pa-glass-shadow: 0 2px 10px rgba(15, 23, 42, 0.045), 0 1px 2px rgba(15, 23, 42, 0.03), inset 0 1px 0 rgba(255, 255, 255, 0.88);
    --kode-pa-ok: #16A34A;
    --kode-pa-ok-ink: #15803D;
    --kode-pa-ok-soft: rgba(22, 163, 74, 0.10);
    --kode-pa-ok-border: rgba(22, 163, 74, 0.24);
    --kode-pa-warn: #D97706;
    --kode-pa-warn-ink: #9A4D00;
    --kode-pa-warn-soft: rgba(217, 119, 6, 0.10);
    --kode-pa-warn-border: rgba(217, 119, 6, 0.28);
    --kode-pa-danger: #DC2626;
    --kode-pa-danger-ink: #B91C1C;
    --kode-pa-danger-soft: rgba(220, 38, 38, 0.09);
    --kode-pa-danger-border: rgba(220, 38, 38, 0.26);
    --kode-pa-violet: #7C3AED;
    --kode-pa-violet-ink: #5B21B6;
    --kode-pa-violet-soft: rgba(124, 58, 237, 0.10);
    --kode-pa-violet-border: rgba(124, 58, 237, 0.26);
    --kode-pa-accent-ink: #1D4ED8;
    --kode-pa-seg-track: rgba(15, 23, 42, 0.055);
    --kode-pa-seg-thumb: rgba(255, 255, 255, 0.96);
    --kode-pa-seg-thumb-shadow: 0 2px 7px rgba(15, 23, 42, 0.10), inset 0 1px 0 #FFFFFF;
    --kode-pa-diff-del-bg: rgba(220, 38, 38, 0.08);
    --kode-pa-diff-del-fg: #B91C1C;
    --kode-pa-diff-add-bg: rgba(22, 163, 74, 0.09);
    --kode-pa-diff-add-fg: #15803D;
    --kode-pa-incog-canvas: #F3F4F8;
    --kode-pa-incog-mist: radial-gradient(620px 320px at 50% 34%, rgba(124, 58, 237, 0.075), rgba(71, 85, 105, 0.03) 56%, transparent 78%);
    --kode-pa-incog-border: rgba(100, 116, 139, 0.26);
  }

  body[data-ds-dark-theme] {
    --kode-pa-glass-card: rgba(26, 30, 42, 0.78);
    --kode-pa-glass-sub: rgba(20, 23, 33, 0.74);
    --kode-pa-glass-border: rgba(255, 255, 255, 0.095);
    --kode-pa-glass-border-strong: rgba(255, 255, 255, 0.16);
    --kode-pa-glass-divider: rgba(255, 255, 255, 0.075);
    --kode-pa-glass-specular: inset 0 1px 0 rgba(255, 255, 255, 0.14);
    --kode-pa-glass-shadow: 0 4px 16px rgba(0, 0, 0, 0.26), inset 0 1px 0 rgba(255, 255, 255, 0.09);
    --kode-pa-ok: #4ADE80;
    --kode-pa-ok-ink: #6EE7A0;
    --kode-pa-ok-soft: rgba(74, 222, 128, 0.13);
    --kode-pa-ok-border: rgba(74, 222, 128, 0.28);
    --kode-pa-warn: #F5B942;
    --kode-pa-warn-ink: #FCD34D;
    --kode-pa-warn-soft: rgba(245, 185, 66, 0.14);
    --kode-pa-warn-border: rgba(245, 185, 66, 0.30);
    --kode-pa-danger: #F87171;
    --kode-pa-danger-ink: #FCA5A5;
    --kode-pa-danger-soft: rgba(248, 113, 113, 0.14);
    --kode-pa-danger-border: rgba(248, 113, 113, 0.32);
    --kode-pa-violet: #A78BFA;
    --kode-pa-violet-ink: #C4B5FD;
    --kode-pa-violet-soft: rgba(167, 139, 250, 0.16);
    --kode-pa-violet-border: rgba(167, 139, 250, 0.34);
    --kode-pa-accent-ink: #A5C7FF;
    --kode-pa-seg-track: rgba(255, 255, 255, 0.07);
    --kode-pa-seg-thumb: rgba(255, 255, 255, 0.16);
    --kode-pa-seg-thumb-shadow: 0 2px 8px rgba(0, 0, 0, 0.28), inset 0 1px 0 rgba(255, 255, 255, 0.24);
    --kode-pa-diff-del-bg: rgba(248, 113, 113, 0.14);
    --kode-pa-diff-del-fg: #FCA5A5;
    --kode-pa-diff-add-bg: rgba(74, 222, 128, 0.13);
    --kode-pa-diff-add-fg: #86EFAC;
    --kode-pa-incog-canvas: #13151C;
    --kode-pa-incog-mist: radial-gradient(620px 320px at 50% 34%, rgba(167, 139, 250, 0.085), rgba(148, 163, 184, 0.025) 56%, transparent 78%);
    --kode-pa-incog-border: rgba(148, 163, 184, 0.25);
  }

  /* Shared Tag Pills */
  .kode-pa-tag {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 20px;
    padding: 0 7px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 600;
    white-space: nowrap;
    border: 0.5px solid var(--kode-pa-glass-border);
    background: var(--pa-subtle, rgba(15, 23, 42, 0.045));
    color: var(--pa-ink-2);
  }
  .kode-pa-tag.is-mono { font-family: var(--pa-mono); font-size: 10.5px; font-weight: 550; }
  .kode-pa-tag.is-accent { background: var(--pa-accent-soft); border-color: var(--pa-accent-border); color: var(--kode-pa-accent-ink); }
  .kode-pa-tag.is-violet { background: var(--kode-pa-violet-soft); border-color: var(--kode-pa-violet-border); color: var(--kode-pa-violet-ink); }
  .kode-pa-tag.is-ok { background: var(--kode-pa-ok-soft); border-color: var(--kode-pa-ok-border); color: var(--kode-pa-ok-ink); }
  .kode-pa-tag.is-warn { background: var(--kode-pa-warn-soft); border-color: var(--kode-pa-warn-border); color: var(--kode-pa-warn-ink); }
  .kode-pa-tag.is-danger { background: var(--kode-pa-danger-soft); border-color: var(--kode-pa-danger-border); color: var(--kode-pa-danger-ink); }

  /* Module 1: 6 Evolution & Fleet Approval Cards */
  .kode-pa-evo-stack {
    display: flex;
    flex-direction: column;
    gap: 10px;
    width: 100%;
  }
  .kode-pa-evo-card {
    position: relative;
    border-radius: 15px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-l2-card-bg, var(--kode-pa-glass-card));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    box-shadow: var(--kode-pa-glass-shadow);
    overflow: hidden;
    transition: border-color 180ms cubic-bezier(0.22, 1, 0.36, 1), opacity 180ms ease;
  }
  .kode-pa-evo-card[data-risk="l3"] { border-color: var(--kode-pa-danger-border); }
  .kode-pa-evo-card[data-state="trial"] { border-color: var(--kode-pa-ok-border); }
  .kode-pa-evo-card[data-state="rejected"] { opacity: 0.68; }

  .kode-pa-evo-topband {
    height: 2.5px;
    width: 100%;
    background: linear-gradient(90deg, var(--pa-accent), transparent 85%);
  }
  .kode-pa-evo-card[data-tone="violet"] .kode-pa-evo-topband { background: linear-gradient(90deg, var(--kode-pa-violet), transparent 85%); }
  .kode-pa-evo-card[data-tone="warn"] .kode-pa-evo-topband { background: linear-gradient(90deg, var(--kode-pa-warn), transparent 85%); }
  .kode-pa-evo-card[data-risk="l3"] .kode-pa-evo-topband { background: linear-gradient(90deg, var(--kode-pa-danger), rgba(220, 38, 38, 0.25)); }
  .kode-pa-evo-card[data-state="trial"] .kode-pa-evo-topband { background: linear-gradient(90deg, var(--kode-pa-ok), rgba(22, 163, 74, 0.25)); }

  .kode-pa-evo-head {
    padding: 12px 15px 10px;
    border-bottom: 0.5px solid var(--kode-pa-glass-divider);
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-evo-head-left {
    display: flex;
    align-items: flex-start;
    gap: 10px;
    min-width: 0;
    flex: 1 1 220px;
  }
  .kode-pa-evo-icon {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    display: grid;
    place-items: center;
    flex: none;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-sub);
    color: var(--kode-pa-accent-ink);
  }
  .kode-pa-evo-icon.is-violet { background: var(--kode-pa-violet-soft); border-color: var(--kode-pa-violet-border); color: var(--kode-pa-violet-ink); }
  .kode-pa-evo-icon.is-warn { background: var(--kode-pa-warn-soft); border-color: var(--kode-pa-warn-border); color: var(--kode-pa-warn-ink); }
  .kode-pa-evo-icon.is-danger { background: var(--kode-pa-danger-soft); border-color: var(--kode-pa-danger-border); color: var(--kode-pa-danger-ink); }
  .kode-pa-evo-icon.is-ok { background: var(--kode-pa-ok-soft); border-color: var(--kode-pa-ok-border); color: var(--kode-pa-ok-ink); }

  .kode-pa-evo-titles {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
    flex: 1;
  }
  .kode-pa-evo-kicker {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-evo-kicker code {
    font-family: var(--pa-mono);
    font-size: 10.5px;
    color: var(--pa-muted);
  }
  .kode-pa-evo-title {
    margin: 0;
    font-size: 14px;
    font-weight: 650;
    letter-spacing: -0.012em;
    color: var(--pa-ink);
    line-height: 1.38;
  }
  .kode-pa-evo-head-tags {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
  }

  .kode-pa-evo-body {
    padding: 12px 15px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-evidence-strip {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 8px 11px;
    border-radius: 10px;
    background: var(--kode-pa-glass-sub);
    border: 0.5px solid var(--kode-pa-glass-border);
    font-size: 12px;
    color: var(--pa-ink-2);
    line-height: 1.48;
  }
  .kode-pa-evidence-strip.is-warn {
    background: var(--kode-pa-warn-soft);
    border-color: var(--kode-pa-warn-border);
    color: var(--pa-ink);
  }
  .kode-pa-evidence-strip.is-safe {
    background: var(--kode-pa-ok-soft);
    border-color: var(--kode-pa-ok-border);
    color: var(--pa-ink);
  }

  .kode-pa-diff-route {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
    align-items: center;
    gap: 10px;
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--kode-pa-glass-sub);
    border: 0.5px solid var(--kode-pa-glass-border);
  }
  .kode-pa-diff-side {
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kode-pa-diff-label {
    font-size: 10.5px;
    font-weight: 620;
    letter-spacing: 0.02em;
    color: var(--pa-muted);
  }
  .kode-pa-diff-val {
    font-family: var(--pa-mono);
    font-size: 12px;
    font-weight: 600;
    color: var(--pa-ink);
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    overflow-wrap: anywhere;
  }
  .kode-pa-diff-side.is-old .kode-pa-diff-val {
    color: var(--pa-muted);
    text-decoration: line-through;
    text-decoration-color: var(--kode-pa-danger);
  }
  .kode-pa-diff-side.is-danger .kode-pa-diff-label,
  .kode-pa-diff-side.is-danger .kode-pa-diff-val {
    color: var(--kode-pa-danger-ink);
  }
  .kode-pa-diff-arrow {
    width: 24px;
    height: 24px;
    border-radius: 999px;
    background: var(--pa-accent-soft);
    color: var(--kode-pa-accent-ink);
    display: grid;
    place-items: center;
    flex: none;
    font-size: 12px;
    font-weight: 700;
  }
  .kode-pa-diff-arrow.is-danger {
    background: var(--kode-pa-danger-soft);
    color: var(--kode-pa-danger-ink);
  }

  .kode-pa-l3-redline {
    padding: 10px 12px;
    border-radius: 10px;
    background: var(--kode-pa-danger-soft);
    border: 1px solid var(--kode-pa-danger-border);
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .kode-pa-l3-head {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    font-weight: 650;
    color: var(--kode-pa-danger-ink);
  }
  .kode-pa-l3-check {
    display: inline-flex;
    align-items: flex-start;
    gap: 7px;
    font-size: 12px;
    color: var(--pa-ink);
    cursor: pointer;
    user-select: none;
    line-height: 1.45;
  }
  .kode-pa-l3-check input {
    width: 14px;
    height: 14px;
    margin-top: 2px;
    accent-color: var(--kode-pa-danger);
    cursor: pointer;
    flex: none;
  }

  .kode-pa-kit-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .kode-pa-kit-cell {
    padding: 9px 11px;
    border-radius: 10px;
    background: var(--kode-pa-glass-sub);
    border: 0.5px solid var(--kode-pa-glass-border);
    display: flex;
    flex-direction: column;
    gap: 5px;
    min-width: 0;
  }
  .kode-pa-kit-label {
    font-size: 10.5px;
    font-weight: 640;
    color: var(--pa-muted);
  }
  .kode-pa-kit-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .kode-pa-kit-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 7px;
    border-radius: 6px;
    background: var(--pa-surface);
    border: 0.5px solid var(--kode-pa-glass-border);
    font-size: 11.5px;
    color: var(--pa-ink);
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .kode-pa-kit-chip.is-mono { font-family: var(--pa-mono); font-size: 11px; }
  .kode-pa-kit-chip.is-add {
    background: var(--kode-pa-diff-add-bg);
    border-color: var(--kode-pa-ok-border);
    color: var(--kode-pa-diff-add-fg);
    font-weight: 560;
  }

  .kode-pa-inline-diff {
    border-radius: 10px;
    border: 0.5px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-sub);
    overflow: hidden;
    font-family: var(--pa-mono);
    font-size: 11.5px;
    line-height: 1.55;
  }
  .kode-pa-inline-diff-head {
    padding: 5px 10px;
    border-bottom: 0.5px solid var(--kode-pa-glass-divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11px;
    color: var(--pa-muted);
    background: color-mix(in srgb, var(--pa-subtle) 70%, transparent);
  }
  .kode-pa-diff-line {
    padding: 3.5px 10px;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .kode-pa-diff-line.is-del { background: var(--kode-pa-diff-del-bg); color: var(--kode-pa-diff-del-fg); }
  .kode-pa-diff-line.is-add { background: var(--kode-pa-diff-add-bg); color: var(--kode-pa-diff-add-fg); }

  .kode-pa-tweak-drawer {
    padding: 9px 12px;
    border-radius: 10px;
    border: 1px dashed var(--pa-accent-border);
    background: color-mix(in srgb, var(--pa-accent-soft) 35%, var(--kode-pa-glass-sub));
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 12px;
  }
  .kode-pa-tweak-seg:not([role="tablist"]) {
    display: inline-flex;
    padding: 2px;
    gap: 2px;
    border-radius: 8px;
    background: var(--kode-pa-seg-track);
  }
  .kode-pa-tweak-seg:not([role="tablist"]) button {
    border: 0;
    background: transparent;
    padding: 3px 9px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 550;
    color: var(--pa-ink-2);
    cursor: pointer;
  }
  .kode-pa-tweak-seg:not([role="tablist"]) button.is-active {
    background: var(--kode-pa-seg-thumb);
    color: var(--pa-ink);
    box-shadow: var(--kode-pa-seg-thumb-shadow);
    font-weight: 640;
  }
  .kode-pa-tweak-seg[role="tablist"] {
    background: var(--kode-pa-seg-track);
  }

  .kode-pa-trial-strip {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 9px 14px;
    background: color-mix(in srgb, var(--kode-pa-ok-soft) 65%, var(--kode-pa-glass-sub));
    border-top: 0.5px solid var(--kode-pa-ok-border);
  }
  .kode-pa-trial-meta {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
    font-size: 12px;
    color: var(--pa-ink);
    font-variant-numeric: tabular-nums;
  }
  .kode-pa-trial-pulse {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--kode-pa-ok);
    box-shadow: 0 0 0 3px var(--kode-pa-ok-soft);
    animation: kode-pa-pulse-soft 2s ease-in-out infinite;
    flex: none;
  }
  @keyframes kode-pa-pulse-soft { 50% { opacity: 0.45; transform: scale(0.84); } }
  .kode-pa-trial-bar {
    width: 72px;
    height: 5px;
    border-radius: 999px;
    background: var(--kode-pa-glass-border);
    overflow: hidden;
    display: inline-block;
  }
  .kode-pa-trial-bar-fill {
    display: block;
    height: 100%;
    border-radius: 999px;
    background: var(--kode-pa-ok);
  }

  .kode-pa-evo-foot {
    padding: 10px 15px;
    border-top: 0.5px solid var(--kode-pa-glass-divider);
    background: color-mix(in srgb, var(--kode-pa-glass-sub) 55%, transparent);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .kode-pa-evo-foot-note {
    font-size: 11.5px;
    color: var(--pa-muted);
  }
  .kode-pa-evo-actions {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    margin-left: auto;
    flex-wrap: wrap;
  }
  .kode-pa-evo-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 27px;
    padding: 0 11px;
    border-radius: 8px;
    font-size: 11.5px;
    font-weight: 580;
    border: 1px solid transparent;
    cursor: pointer;
    transition: all 130ms cubic-bezier(0.22, 1, 0.36, 1);
    white-space: nowrap;
  }
  .kode-pa-evo-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .kode-pa-evo-btn.is-pri { background: var(--pa-primary); color: var(--pa-on-primary); }
  .kode-pa-evo-btn.is-accent { background: var(--pa-accent); color: #FFFFFF; }
  body[data-ds-dark-theme] .kode-pa-evo-btn.is-accent { color: #0B1326; }
  .kode-pa-evo-btn.is-danger { background: var(--kode-pa-danger); color: #FFFFFF; }
  .kode-pa-evo-btn.is-sec { background: var(--kode-pa-glass-card); border-color: var(--kode-pa-glass-border-strong); color: var(--pa-ink); }
  .kode-pa-evo-btn.is-sec:hover:not(:disabled) { background: var(--pa-subtle-hover); }
  .kode-pa-evo-btn.is-ghost { background: transparent; color: var(--pa-muted); padding: 0 8px; }
  .kode-pa-evo-btn.is-ghost:hover:not(:disabled) { background: var(--pa-subtle); color: var(--pa-ink); }

  /* L2 -> L1 Habit Promotion Micro-Card */
  .kode-pa-promo-micro {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 11px 14px;
    border-radius: 13px;
    border: 1px solid var(--pa-accent-border);
    background: color-mix(in srgb, var(--pa-accent-soft) 52%, var(--kode-l2-card-bg, var(--kode-pa-glass-card)));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    box-shadow: var(--kode-pa-glass-shadow);
  }
  .kode-pa-promo-micro.is-promoted {
    border-color: var(--kode-pa-ok-border);
    background: color-mix(in srgb, var(--kode-pa-ok-soft) 55%, var(--kode-pa-glass-card));
  }
  .kode-pa-promo-left {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
    flex: 1 1 240px;
  }
  .kode-pa-promo-spark {
    width: 30px;
    height: 30px;
    border-radius: 9px;
    background: var(--pa-accent-soft);
    color: var(--kode-pa-accent-ink);
    display: grid;
    place-items: center;
    flex: none;
  }
  .kode-pa-promo-micro.is-promoted .kode-pa-promo-spark {
    background: var(--kode-pa-ok-soft);
    color: var(--kode-pa-ok-ink);
  }
  .kode-pa-promo-copy {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .kode-pa-promo-copy strong { font-size: 12.5px; font-weight: 640; color: var(--pa-ink); }
  .kode-pa-promo-copy span { font-size: 11.5px; color: var(--pa-ink-2); }

  /* Module 3B: System Event Micro-Capsules */
  .kode-pa-sys-capsule {
    border-radius: 12px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-sub);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    box-shadow: var(--kode-pa-glass-specular);
    overflow: hidden;
    width: 100%;
    transition: border-color 140ms ease;
  }
  .kode-pa-sys-capsule:hover { border-color: var(--kode-pa-glass-border-strong); }
  .kode-pa-sys-capsule[data-tone="warn"] {
    border-color: var(--kode-pa-warn-border);
    background: color-mix(in srgb, var(--kode-pa-warn-soft) 55%, var(--kode-pa-glass-sub));
  }
  .kode-pa-sys-capsule > summary {
    list-style: none;
    cursor: pointer;
    padding: 7px 11px;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--pa-ink);
    user-select: none;
  }
  .kode-pa-sys-capsule > summary::-webkit-details-marker { display: none; }
  .kode-pa-sys-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 50%;
    flex: none;
    background: var(--pa-accent);
    box-shadow: 0 0 0 3px var(--pa-accent-soft);
  }
  .kode-pa-sys-capsule[data-tone="warn"] .kode-pa-sys-dot {
    background: var(--kode-pa-warn);
    box-shadow: 0 0 0 3px var(--kode-pa-warn-soft);
  }
  .kode-pa-sys-capsule[data-tone="ok"] .kode-pa-sys-dot {
    background: var(--kode-pa-ok);
    box-shadow: 0 0 0 3px var(--kode-pa-ok-soft);
  }
  .kode-pa-sys-capsule[data-tone="violet"] .kode-pa-sys-dot {
    background: var(--kode-pa-violet);
    box-shadow: 0 0 0 3px var(--kode-pa-violet-soft);
  }
  .kode-pa-sys-kind {
    flex: none;
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 620;
    line-height: 17px;
    background: var(--pa-accent-soft);
    color: var(--kode-pa-accent-ink);
  }
  .kode-pa-sys-capsule[data-tone="warn"] .kode-pa-sys-kind { background: var(--kode-pa-warn-soft); color: var(--kode-pa-warn-ink); }
  .kode-pa-sys-capsule[data-tone="ok"] .kode-pa-sys-kind { background: var(--kode-pa-ok-soft); color: var(--kode-pa-ok-ink); }
  .kode-pa-sys-capsule[data-tone="violet"] .kode-pa-sys-kind { background: var(--kode-pa-violet-soft); color: var(--kode-pa-violet-ink); }
  .kode-pa-mini-av {
    width: 18px;
    height: 18px;
    border-radius: 50%;
    display: inline-grid;
    place-items: center;
    font-size: 9.5px;
    font-weight: 700;
    color: #FFFFFF;
    flex: none;
    background: linear-gradient(135deg, #2563EB, #4F46E5);
  }
  .kode-pa-sys-capsule[data-tone="warn"] .kode-pa-mini-av { background: linear-gradient(135deg, #D97706, #EA580C); }
  .kode-pa-sys-capsule[data-tone="ok"] .kode-pa-mini-av { background: linear-gradient(135deg, #0D9488, #059669); }
  .kode-pa-sys-partner { flex: none; font-weight: 600; color: var(--pa-ink); font-size: 12px; }
  .kode-pa-sys-summary {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--pa-ink-2);
  }
  .kode-pa-sys-state { flex: none; font-size: 11px; color: var(--pa-muted); font-variant-numeric: tabular-nums; }
  .kode-pa-sys-chev { flex: none; color: var(--pa-muted); transition: transform 160ms ease; }
  .kode-pa-sys-raw {
    margin: 8px 0 0;
    padding: 8px 10px;
    border-radius: 8px;
    background: var(--pa-subtle);
    border: 1px solid var(--pa-border);
    font-family: var(--pa-font-mono);
    font-size: 11px;
    line-height: 1.5;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
    max-height: 200px;
    overflow: auto;
    color: var(--pa-ink-2);
  }
  .kode-workspace-access-heading {
    display: block;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--pa-ink, inherit);
    margin-bottom: 4px;
  }
  .kode-workspace-access-path {
    display: inline-block;
    font-family: var(--pa-font-mono, monospace);
    font-size: 11.5px;
    padding: 2px 7px;
    border-radius: 6px;
    background: rgba(56, 132, 255, 0.08);
    border: 1px solid rgba(56, 132, 255, 0.22);
    color: var(--pa-accent, #2563EB);
    overflow-wrap: anywhere;
  }
  .kode-pa-subtask-open {
    flex: none;
    font-size: 11px;
    color: var(--pa-muted);
    margin-left: 2px;
  }
  .kode-pa-sys-capsule[open] .kode-pa-sys-chev { transform: rotate(180deg); }
  .kode-pa-sys-body {
    padding: 8px 12px 10px 26px;
    border-top: 0.5px solid var(--kode-pa-glass-divider);
    font-size: 12px;
    color: var(--pa-ink-2);
    line-height: 1.55;
  }
  .kode-pa-sys-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 14px;
    margin-top: 6px;
    font-family: var(--pa-mono);
    font-size: 11px;
    color: var(--pa-muted);
  }

  /* Module 2: PA Settings -> Partner Board Liquid Glass Overhaul */
  .kode-pa-board-root {
    display: flex;
    flex-direction: column;
    gap: 14px;
    width: 100%;
    min-width: 0;
  }
  .kode-pa-fleet-health {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(150px, 100%), 1fr));
    gap: 10px;
  }
  .kode-pa-health-kpi {
    padding: 11px 13px;
    border-radius: 13px;
    background: var(--kode-pa-glass-card);
    border: 1px solid var(--kode-pa-glass-border);
    box-shadow: var(--kode-pa-glass-shadow);
    display: flex;
    flex-direction: column;
    gap: 3px;
    min-width: 0;
  }
  .kode-pa-health-kpi.is-warn {
    border-color: var(--kode-pa-warn-border);
    background: color-mix(in srgb, var(--kode-pa-warn-soft) 45%, var(--kode-pa-glass-card));
  }
  .kode-pa-health-label { font-size: 11px; color: var(--pa-muted); font-weight: 550; }
  .kode-pa-health-val {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 4px 6px;
    color: var(--pa-ink);
    min-width: 0;
  }
  .kode-pa-health-kpi.is-warn .kode-pa-health-val { color: var(--kode-pa-warn-ink); }
  .kode-pa-health-sub { font-size: 11px; color: var(--pa-muted); font-weight: 450; }

  .kode-pa-idle-gov {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    padding: 10px 14px;
    border-radius: 12px;
    border: 0.5px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-sub);
    font-size: 12px;
    color: var(--pa-ink-2);
  }

  .kode-pa-board-toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-device-pills {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .kode-pa-device-pill,
  .kode-pa-device-pills .kode-ui-filter-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 11px;
    border-radius: 999px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-card);
    color: var(--pa-ink-2);
    font: inherit;
    font-size: 12px;
    font-weight: 540;
    cursor: pointer;
    transition: all 140ms ease;
  }
  .kode-pa-device-pills .kode-ui-filter-chip-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .kode-pa-device-pill:hover,
  .kode-pa-device-pills .kode-ui-filter-chip:hover { border-color: var(--kode-pa-glass-border-strong); color: var(--pa-ink); }
  .kode-pa-device-pill.is-active,
  .kode-pa-device-pills .kode-ui-filter-chip.kode-ui-filter-chip--active,
  .kode-pa-device-pills .kode-ui-filter-chip[aria-pressed="true"] {
    background: var(--pa-accent-soft);
    border-color: var(--pa-accent-border);
    color: var(--kode-pa-accent-ink);
    font-weight: 620;
  }
  .kode-pa-dot-mini {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--kode-pa-ok);
    flex: none;
  }
  .kode-pa-dot-mini.is-off { background: var(--pa-muted); opacity: 0.55; }

  .kode-pa-segmented:not([role="tablist"]) {
    display: inline-flex;
    align-items: center;
    padding: 2.5px;
    gap: 2px;
    border-radius: 999px;
    background: var(--kode-pa-seg-track);
    border: 0.5px solid var(--kode-pa-glass-divider);
  }
  .kode-pa-segmented:not([role="tablist"]) button {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    height: 26px;
    padding: 0 10px;
    border: 0;
    border-radius: 999px;
    background: transparent;
    color: var(--pa-ink-2);
    font-size: 12px;
    font-weight: 530;
    white-space: nowrap;
    cursor: pointer;
    transition: all 140ms ease;
  }
  .kode-pa-segmented:not([role="tablist"]) button:hover { color: var(--pa-ink); }
  .kode-pa-segmented:not([role="tablist"]) button.is-active {
    background: var(--kode-pa-seg-thumb);
    color: var(--pa-ink);
    font-weight: 620;
    box-shadow: var(--kode-pa-seg-thumb-shadow);
  }
  .kode-pa-segmented[role="tablist"] {
    background: var(--kode-pa-seg-track);
    border: 0.5px solid var(--kode-pa-glass-divider);
  }

  .kode-pa-fleet-group {
    border-radius: 16px;
    border: 1px solid var(--kode-pa-glass-border);
    background: color-mix(in srgb, var(--kode-pa-glass-sub) 68%, transparent);
    overflow: hidden;
  }
  .kode-pa-fleet-group > summary {
    list-style: none;
    cursor: pointer;
    padding: 11px 15px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    color: var(--pa-ink);
    font-size: 13px;
    font-weight: 640;
  }
  .kode-pa-fleet-group > summary::-webkit-details-marker { display: none; }
  .kode-pa-fleet-group-title {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .kode-pa-fleet-grid {
    padding: 2px 14px 14px;
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(260px, 100%), 1fr));
    gap: 11px;
  }
  .kode-pa-partner-card {
    padding: 13px 14px;
    border-radius: 14px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-card);
    box-shadow: var(--kode-pa-glass-shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
    transition: border-color 140ms ease;
  }
  .kode-pa-partner-card:hover { border-color: var(--kode-pa-glass-border-strong); }
  .kode-pa-partner-card.is-alert { border-color: var(--kode-pa-warn-border); }
  .kode-pa-partner-top { display: flex; align-items: flex-start; gap: 11px; }
  .kode-pa-av-halo {
    position: relative;
    width: 38px;
    height: 38px;
    border-radius: 50%;
    padding: 2px;
    flex: none;
    display: grid;
    place-items: center;
    background: var(--kode-pa-glass-border-strong);
  }
  .kode-pa-av-halo.is-running {
    background: conic-gradient(from 0deg, var(--pa-accent), rgba(59, 102, 245, 0.25), var(--pa-accent));
    box-shadow: 0 0 0 2px var(--pa-accent-soft);
  }
  .kode-pa-av-halo.is-warn {
    background: var(--kode-pa-warn);
    box-shadow: 0 0 0 2px var(--kode-pa-warn-soft);
  }
  .kode-pa-av-halo.is-ready {
    background: var(--kode-pa-ok);
    box-shadow: 0 0 0 2px var(--kode-pa-ok-soft);
  }
  .kode-pa-av-halo-inner {
    width: 100%;
    height: 100%;
    border-radius: 50%;
    overflow: hidden;
    border: 2px solid var(--pa-surface);
    display: grid;
    place-items: center;
    background: var(--pa-surface);
  }
  .kode-pa-av-dot {
    position: absolute;
    right: -1px;
    bottom: -1px;
    width: 10px;
    height: 10px;
    border-radius: 50%;
    border: 2px solid var(--pa-surface);
    background: var(--kode-pa-ok);
  }
  .kode-pa-av-halo.is-running .kode-pa-av-dot { background: var(--pa-accent); }
  .kode-pa-av-halo.is-warn .kode-pa-av-dot { background: var(--kode-pa-warn); }
  .kode-pa-av-halo.is-idle .kode-pa-av-dot { background: var(--pa-muted); }

  .kode-pa-partner-meta { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
  .kode-pa-partner-name-row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .kode-pa-partner-name { font-size: 14px; font-weight: 660; color: var(--pa-ink); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kode-pa-partner-tagline { font-size: 12px; color: var(--pa-ink-2); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kode-pa-partner-spec {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    margin-top: 2px;
    font-family: var(--pa-mono);
    font-size: 11px;
    color: var(--pa-muted);
  }
  .kode-pa-quota-row {
    display: flex;
    flex-direction: column;
    gap: 5px;
    padding: 8px 10px;
    border-radius: 9px;
    background: var(--kode-pa-glass-sub);
    border: 0.5px solid var(--kode-pa-glass-divider);
  }
  .kode-pa-quota-row.is-high {
    background: color-mix(in srgb, var(--kode-pa-warn-soft) 58%, var(--kode-pa-glass-sub));
    border-color: var(--kode-pa-warn-border);
  }
  .kode-pa-quota-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--pa-ink-2);
  }
  .kode-pa-quota-row.is-high .kode-pa-quota-head { color: var(--kode-pa-warn-ink); font-weight: 600; }
  .kode-pa-quota-track { height: 4.5px; border-radius: 999px; background: var(--kode-pa-glass-border); overflow: hidden; }
  .kode-pa-quota-fill { height: 100%; border-radius: 999px; background: var(--pa-accent); }
  .kode-pa-quota-fill.is-warn { background: var(--kode-pa-warn); }
  .kode-pa-quota-fill.is-ok { background: var(--kode-pa-ok); }

  .kode-pa-subtask-tree { display: flex; flex-direction: column; gap: 4px; padding-left: 4px; }
  .kode-pa-subtask-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
    border: 0;
    border-left: 1.5px solid var(--kode-pa-glass-border-strong);
    border-radius: 0 8px 8px 0;
    background: transparent;
    font-size: 12px;
    color: var(--pa-ink-2);
    text-align: left;
    cursor: pointer;
  }
  .kode-pa-subtask-item:hover:not(:disabled) { background: var(--pa-subtle); color: var(--pa-ink); }
  .kode-pa-subtask-item:disabled { opacity: 0.6; cursor: default; }
  .kode-pa-subtask-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .kode-pa-partner-foot {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    padding-top: 8px;
    border-top: 0.5px solid var(--kode-pa-glass-divider);
    margin-top: auto;
  }

  /* Module 3A: Incognito High-Craft Empty State */
  .kode-pa-page.is-incognito .kode-pa-chat-panel {
    background: var(--kode-pa-incog-canvas);
    background-image: var(--kode-pa-incog-mist);
  }
  .kode-pa-incog-hero {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    text-align: center;
    padding: 36px 20px 24px;
    gap: 14px;
    margin: auto 0;
  }
  .kode-pa-incog-emblem {
    position: relative;
    width: 60px;
    height: 60px;
    border-radius: 18px;
    background: var(--kode-pa-glass-card);
    border: 1px solid var(--kode-pa-violet-border);
    box-shadow: 0 12px 32px rgba(124, 58, 237, 0.14), var(--kode-pa-glass-specular);
    color: var(--kode-pa-violet-ink);
    display: grid;
    place-items: center;
  }
  .kode-pa-incog-emblem::after {
    content: "";
    position: absolute;
    inset: -7px;
    border-radius: 23px;
    border: 1px solid color-mix(in srgb, var(--kode-pa-violet) 28%, transparent);
    animation: kode-pa-incog-breathe 3.6s ease-in-out infinite;
    pointer-events: none;
  }
  @keyframes kode-pa-incog-breathe {
    0%, 100% { opacity: 0.45; transform: scale(1); }
    50% { opacity: 0.9; transform: scale(1.045); }
  }
  .kode-pa-incog-title {
    margin: 0;
    font-size: 22px;
    font-weight: 640;
    letter-spacing: -0.025em;
    color: var(--pa-ink);
  }
  .kode-pa-incog-sub {
    margin: -6px 0 0;
    max-width: 420px;
    font-size: 13px;
    color: var(--pa-ink-2);
    line-height: 1.55;
  }
  .kode-pa-incog-promises {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(170px, 100%), 1fr));
    gap: 10px;
    width: 100%;
    max-width: 620px;
    margin-top: 4px;
  }
  .kode-pa-incog-card {
    padding: 11px 12px;
    border-radius: 13px;
    background: var(--kode-l2-card-bg, var(--kode-pa-glass-card));
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: 1px solid var(--kode-pa-glass-border);
    box-shadow: var(--kode-pa-glass-shadow);
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    text-align: left;
    gap: 4px;
  }
  .kode-pa-incog-card-head {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12px;
    font-weight: 640;
    color: var(--pa-ink);
  }
  .kode-pa-incog-card-head svg { color: var(--kode-pa-violet-ink); flex: none; }
  .kode-pa-incog-card span { font-size: 11px; color: var(--pa-muted); line-height: 1.45; }
  .kode-pa-page.is-incognito .kode-pa-composer-shell,
  .kode-pa-composer-shell.is-incog {
    border: 1px dashed var(--kode-pa-incog-border);
    background: color-mix(in srgb, var(--kode-pa-glass-card) 88%, var(--kode-pa-violet-soft));
  }

  /* Module 4: Governance Read-Only Lock Banner + Habit & Trial Ledger */
  .kode-pa-lock-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
    padding: 13px 16px;
    border-radius: 14px;
    border: 1px solid var(--pa-accent-border);
    background: color-mix(in srgb, var(--pa-accent-soft) 45%, var(--kode-pa-glass-card));
    box-shadow: var(--kode-pa-glass-shadow);
    min-width: 0;
  }
  .kode-pa-lock-banner .kode-ui-banner-body { min-width: 0; flex: 1 1 200px; }
  .kode-pa-lock-banner .kode-ui-banner-action { flex-wrap: wrap; max-width: 100%; }
  .kode-pa-lock-left {
    display: flex;
    align-items: flex-start;
    gap: 11px;
    min-width: 0;
    flex: 1 1 280px;
  }
  .kode-pa-lock-icon {
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: var(--pa-accent-soft);
    border: 1px solid var(--pa-accent-border);
    color: var(--kode-pa-accent-ink);
    display: grid;
    place-items: center;
    flex: none;
  }
  .kode-pa-lock-copy strong { display: block; font-size: 13px; font-weight: 650; color: var(--pa-ink); }
  .kode-pa-lock-copy span { display: block; margin-top: 2px; font-size: 12px; color: var(--pa-ink-2); line-height: 1.5; }

  .kode-pa-habit-list {
    border-radius: 14px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-card);
    box-shadow: var(--kode-pa-glass-shadow);
    overflow: hidden;
  }
  .kode-pa-habit-row {
    padding: 12px 15px;
    border-bottom: 0.5px solid var(--kode-pa-glass-divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .kode-pa-habit-row:last-child { border-bottom: 0; }
  .kode-pa-habit-main { display: flex; flex-direction: column; gap: 3px; min-width: 0; flex: 1 1 260px; }
  .kode-pa-habit-title-line { display: flex; align-items: center; gap: 7px; flex-wrap: wrap; }
  .kode-pa-habit-title { font-size: 13px; font-weight: 620; color: var(--pa-ink); }
  .kode-pa-habit-sub { font-size: 11.5px; color: var(--pa-muted); }

  .kode-pa-ledger-card {
    padding: 14px 16px;
    border-radius: 14px;
    border: 1px solid var(--kode-pa-glass-border);
    background: var(--kode-pa-glass-card);
    box-shadow: var(--kode-pa-glass-shadow);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .kode-pa-ledger-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .kode-pa-metrics-4 {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(120px, 100%), 1fr));
    gap: 8px;
  }
  .kode-pa-metric-box {
    padding: 8px 10px;
    border-radius: 10px;
    background: var(--kode-pa-glass-sub);
    border: 0.5px solid var(--kode-pa-glass-divider);
    display: flex;
    flex-direction: column;
    gap: 2px;
  }
  .kode-pa-metric-box span { font-size: 11px; color: var(--pa-muted); }
  .kode-pa-metric-box strong { font-size: 12.5px; font-weight: 650; font-variant-numeric: tabular-nums; color: var(--pa-ink); }
  .kode-pa-metric-delta { font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
  .kode-pa-metric-delta.is-good { color: var(--kode-pa-ok-ink); }
  .kode-pa-metric-delta.is-warn { color: var(--kode-pa-warn-ink); }

  .kode-pa-readonly-scrim {
    position: fixed;
    inset: 0;
    z-index: 120;
    background: var(--kode-modal-mask, rgba(15, 23, 42, 0.28));
    backdrop-filter: blur(8px);
    -webkit-backdrop-filter: blur(8px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 20px;
  }
  body[data-ds-dark-theme] .kode-pa-readonly-scrim {
    background: var(--kode-modal-mask, rgba(4, 8, 18, 0.52));
  }
  body[data-kode-scene-motion] .kode-pa-readonly-scrim,
  [data-kode-scene-motion] .kode-pa-readonly-scrim {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .kode-pa-readonly-dialog {
    width: min(600px, 100%);
    max-height: 82vh;
    border-radius: 18px;
    background: var(--kode-modal-panel, var(--pa-surface));
    backdrop-filter: blur(28px) saturate(185%);
    -webkit-backdrop-filter: blur(28px) saturate(185%);
    border: 1px solid var(--kode-float-border, var(--kode-pa-glass-border-strong));
    box-shadow: 0 24px 56px rgba(0, 0, 0, 0.28), var(--kode-float-highlight, inset 0 1px 0 rgba(255, 255, 255, 0.94));
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  body[data-kode-scene-motion] .kode-pa-readonly-dialog {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
  }
  .kode-pa-readonly-head {
    padding: 13px 16px;
    border-bottom: 0.5px solid var(--kode-pa-glass-divider);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .kode-pa-readonly-body {
    padding: 14px 16px;
    overflow-y: auto;
    font-family: var(--pa-mono);
    font-size: 12px;
    line-height: 1.6;
    color: var(--pa-ink-2);
    white-space: pre-wrap;
    background: var(--pa-sidebar);
    margin: 0;
  }

  /* Responsive Breakpoints */
  @media (max-width: 720px) {
    .kode-pa-fleet-health { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .kode-pa-fleet-grid,
    .kode-pa-kit-grid,
    .kode-pa-incog-promises { grid-template-columns: 1fr; }
    .kode-pa-diff-route { grid-template-columns: 1fr; }
    .kode-pa-metrics-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  }

  /* Zero-GPU frosted fallback when scene motion wallpaper is active */
  [data-kode-scene-motion] .kode-pa-evo-card,
  [data-kode-scene-motion] .kode-pa-promo-micro,
  [data-kode-scene-motion] .kode-pa-incog-card {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: color-mix(in srgb, var(--pa-surface) 88%, transparent);
  }
  body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-evo-card,
  body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-promo-micro,
  body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-incog-card {
    background: color-mix(in srgb, var(--pa-surface) 84%, transparent);
  }
  [data-kode-scene-motion] .kode-pa-sys-capsule {
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    background: color-mix(in srgb, var(--pa-surface) 82%, transparent);
  }
  body[data-ds-dark-theme] [data-kode-scene-motion] .kode-pa-sys-capsule {
    background: color-mix(in srgb, var(--pa-surface) 78%, transparent);
  }
  @media (prefers-reduced-transparency: reduce) {
    .kode-pa-evo-card,
    .kode-pa-promo-micro,
    .kode-pa-sys-capsule,
    .kode-pa-incog-card,
    .kode-pa-partner-card,
    .kode-pa-health-kpi,
    .kode-pa-fleet-group,
    .kode-pa-lock-banner,
    .kode-pa-habit-list,
    .kode-pa-ledger-card,
    .kode-pa-readonly-dialog {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      background: var(--pa-surface);
      background-image: none;
    }
    .kode-pa-readonly-scrim {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  @media (prefers-contrast: more) {
    .kode-pa-evo-card,
    .kode-pa-promo-micro,
    .kode-pa-sys-capsule,
    .kode-pa-incog-card,
    .kode-pa-partner-card,
    .kode-pa-health-kpi,
    .kode-pa-fleet-group,
    .kode-pa-lock-banner,
    .kode-pa-habit-list,
    .kode-pa-ledger-card,
    .kode-pa-readonly-dialog {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
      background: var(--pa-surface);
      background-image: none;
      border: 1px solid var(--kode-a11y-border, var(--pa-border));
    }
    .kode-pa-readonly-scrim {
      backdrop-filter: none;
      -webkit-backdrop-filter: none;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .kode-pa-trial-pulse,
    .kode-pa-incog-emblem::after { animation: none; }
  }
  `

  function installPaEvolutionStyles(ctx) {
    if (typeof document === 'undefined' || !document.head) return
    const style = document.createElement('style')
    style.textContent = PA_EVOLUTION_STYLES
    document.head.append(style)
    ctx?.effect?.(() => () => style.remove(), 'kode.pa-evolution-styles')
  }

  function paEvoSvg(d, size = 15, extra = null) {
    return h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
      'aria-hidden': true,
    }, ...(Array.isArray(d) ? d : [d]).map((path, idx) => h('path', { key: idx, d: path })), extra)
  }

  const PA_EVO_KINDS = new Set([
    'tune_delegation_role',
    'tune_partner_config',
    'create_partner',
    'equip_partner',
    'archive_partner',
    'evolve_pa_sop',
    'evolve_pa_dod',
  ])

  function parsePaEvolutionProposal(proposal) {
    if (!proposal || typeof proposal !== 'object') return null
    const outer = proposal.payload && typeof proposal.payload === 'object' ? proposal.payload : proposal
    const inner = outer.proposal && typeof outer.proposal === 'object' ? outer.proposal : outer
    const evo = inner.evolution && typeof inner.evolution === 'object'
      ? inner.evolution
      : (outer.evolution && typeof outer.evolution === 'object' ? outer.evolution : null)
    const rawKind = String(
      evo?.evolution_action
      || inner.evolution_action
      || outer.evolution_action
      || proposal.evolution_action
      || '',
    ).trim()
    const category = String(proposal.category || inner.category || outer.category || '').trim()
    let kind = PA_EVO_KINDS.has(rawKind) ? rawKind : ''
    if (!kind) {
      if (category === 'verification_dod') kind = 'evolve_pa_dod'
      else if (category === 'delegation_route_revision') kind = 'tune_delegation_role'
      else if (PA_EVO_KINDS.has(category)) kind = category
    }
    if (!kind) return null
    const riskRaw = String(inner.risk || outer.risk || proposal.risk || 'medium').toLowerCase()
    const perm = String(evo?.permission_ceiling || inner.permission_ceiling || '').trim()
    const isL3 = perm === 'bypassPermissions'
      || (kind === 'tune_partner_config' && riskRaw === 'high')
      || (kind === 'create_partner' && (perm === 'bypassPermissions' || (evo?.outbound && evo.outbound !== 'draft')))
    const statusRaw = String(proposal.status || outer.status || 'pending').toLowerCase()
    const actionTaken = String(inner.action_taken || outer.action_taken || '').toLowerCase()
    const state = statusRaw === 'cancelled' || actionTaken === 'ignore_demote'
      ? 'rejected'
      : (statusRaw === 'done' || actionTaken === 'approve_once' || statusRaw === 'approved')
        ? 'trial'
        : 'pending'
    const evidenceText = typeof proposal.evidence === 'string' && proposal.evidence.trim()
      ? proposal.evidence.trim()
      : typeof proposal.detail === 'string' && proposal.detail.trim()
        ? proposal.detail.trim()
        : typeof inner.evidence === 'string'
          ? inner.evidence.trim()
          : Array.isArray(inner.evidence)
            ? inner.evidence.map(row => row?.summary || row?.ref || '').filter(Boolean).join(' · ')
            : ''
    const title = String(
      proposal.title
      || outer.title
      || inner.title
      || evo?.name
      || kind,
    ).trim()
    const target = [
      evo?.role_id || inner.role_id || '',
      evo?.bot_id || (Array.isArray(evo?.bot_ids) ? evo.bot_ids.join(', ') : '') || proposal.bot || '',
      evo?.name || '',
      proposal.target_device_id || '',
    ].filter(Boolean).join(' · ')
    return {
      id: String(proposal.id || outer.id || ''),
      version: proposal.version ?? outer.version,
      kind,
      category,
      risk: isL3 ? 'l3' : 'l2',
      isL3,
      state,
      title,
      target,
      evidence: evidenceText,
      evo: evo || inner || {},
      raw: proposal,
    }
  }

  function paEvoKindMeta(kind, isL3) {
    if (kind === 'tune_delegation_role') return { tone: 'warn', iconTone: 'is-warn', label: kodeT('委派路由调优') }
    if (kind === 'tune_partner_config') return { tone: isL3 ? 'danger' : 'accent', iconTone: isL3 ? 'is-danger' : '', label: kodeT('伙伴权限调优') }
    if (kind === 'create_partner') return { tone: 'violet', iconTone: 'is-violet', label: kodeT('新建全装备伙伴') }
    if (kind === 'equip_partner') return { tone: 'accent', iconTone: '', label: kodeT('老伙伴装备升级') }
    if (kind === 'archive_partner') return { tone: 'warn', iconTone: 'is-warn', label: kodeT('无损归档伙伴') }
    if (kind === 'evolve_pa_dod') return { tone: 'accent', iconTone: '', label: kodeT('PA 自我进化 · DoD') }
    return { tone: 'accent', iconTone: '', label: kodeT('PA 自我进化 · SOP') }
  }

  function paEvoKindIcon(kind) {
    if (kind === 'tune_delegation_role') return paEvoSvg('M22 12h-4l-3 9L9 3l-3 9H2')
    if (kind === 'tune_partner_config') return paEvoSvg(['M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 'M12 8v4', 'M12 16h.01'])
    if (kind === 'create_partner') return paEvoSvg(['M16 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2', 'M20 8v6', 'M23 11h-6'], 15, h('circle', { cx: 8.5, cy: 7, r: 4 }))
    if (kind === 'equip_partner') return paEvoSvg('M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z')
    if (kind === 'archive_partner') return paEvoSvg(['M21 8v13H3V8', 'M1 3h22v5H1z', 'M10 12h4'])
    return paEvoSvg(['M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z', 'M14 2v6h6', 'M9 15h6'])
  }

  function formatPaTrialProgress(revision) {
    if (!revision) {
      return { dayLabel: kodeT('第 1/7 天'), runsLabel: kodeT('试用观测中'), deltaLabel: '', pct: 18 }
    }
    const now = Date.now()
    const created = Number(revision.created_at_ms) || now
    const elapsedDays = Math.max(1, Math.min(7, Math.floor((now - created) / 86_400_000) + 1))
    const obsSamples = Number(revision.observed_metrics?.sample_count ?? 0)
    const rows = typeof buildPaRevisionMetricRows === 'function'
      ? buildPaRevisionMetricRows(revision.baseline_metrics, revision.observed_metrics)
      : []
    const best = rows.find(row => row.trend === 'improved' && row.deltaText)
    const pct = Math.max(14, Math.min(100, Math.round((elapsedDays / 7) * 100)))
    return {
      dayLabel: kodeT('第 {n}/7 天', { n: elapsedDays }),
      runsLabel: kodeT('已跑 {n}/5 单', { n: obsSamples }),
      deltaLabel: best ? `${kodeT(best.label)} ${best.deltaText}` : '',
      pct,
    }
  }

  function paPrimBtn(variant, props, ...children) {
    if (typeof Button !== 'undefined' && Button) {
      return h(Button, { type: 'button', size: 'sm', variant, ...props }, ...children)
    }
    return h('button', { type: 'button', ...props }, ...children)
  }

  function paPrimTag(tone, props, ...children) {
    if (typeof KodeTag === 'function') {
      return h(KodeTag, { tone, size: 'xs', ...props }, ...children)
    }
    return h('span', props, ...children)
  }

  function PaTrialStrip({ revision, busy, onRevert }) {
    const progress = formatPaTrialProgress(revision)
    const reverted = String(revision?.lifecycle || '').toLowerCase() === 'reverted'
    return h('div', { className: 'kode-pa-trial-strip', 'data-pa-trial': revision?.revision_id || 'active' },
      h('div', { className: 'kode-pa-trial-meta' },
        h('span', { className: 'kode-pa-trial-pulse' }),
        h('strong', null, reverted ? kodeT('已回滚至变更前快照') : kodeT('7 天试用监控中')),
        !reverted && h('span', null, '· ', progress.dayLabel),
        !reverted && h('span', null, '· ', progress.runsLabel),
        !reverted && progress.deltaLabel && paPrimTag('success', { className: 'kode-pa-tag is-ok' }, progress.deltaLabel),
        !reverted && h('span', { className: 'kode-pa-trial-bar' },
          h('span', { className: 'kode-pa-trial-bar-fill', style: { width: `${progress.pct}%` } }))),
      !reverted && onRevert && h('div', { className: 'kode-pa-evo-actions' },
        paPrimBtn('outline', {
          className: 'kode-pa-evo-btn is-sec',
          disabled: busy,
          'data-pa-trial-revert': revision?.revision_id || '',
          onClick: () => onRevert(revision?.revision_id),
        }, busy ? kodeT('回滚中…') : kodeT('一键回滚'))))
  }

  function PaEvolutionApprovalCard({ proposal, revision, busy = false, onApprove, onReject, onRevert, onDiscuss }) {
    const parsed = useMemo(() => parsePaEvolutionProposal(proposal), [proposal])
    const [l3Checked, setL3Checked] = useState(false)
    const [tweaking, setTweaking] = useState(false)
    const [effortDraft, setEffortDraft] = useState(() => String(parsed?.evo?.reasoning_effort || 'medium'))
    if (!parsed) return null
    const meta = paEvoKindMeta(parsed.kind, parsed.isL3)
    const effectiveState = revision && String(revision.lifecycle || '').toLowerCase() !== 'reverted'
      ? 'trial'
      : parsed.state
    const evo = parsed.evo || {}
    const approveDisabled = busy || (parsed.isL3 && !l3Checked)
    const approveLabel = parsed.kind === 'archive_partner'
      ? kodeT('确认无损归档')
      : parsed.isL3
        ? kodeT('本人确认提权')
        : kodeT('批准并开启 7 天试用')

    const renderBody = () => {
      if (parsed.kind === 'tune_delegation_role') {
        const oldRoute = evo.previous_route || evo.before || [evo.role_id || parsed.target || kodeT('当前路由'), evo.previous_model || ''].filter(Boolean).join(' · ')
        const newRoute = [evo.profile_id || evo.agent || evo.backend_key || '', evo.model || '', tweaking ? effortDraft : (evo.reasoning_effort || '')].filter(Boolean).join(' / ') || kodeT('推荐路由')
        return h(React.Fragment, null,
          parsed.evidence && h('div', { className: 'kode-pa-evidence-strip is-warn' },
            paEvoSvg(['M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z', 'M12 9v4', 'M12 17h.01'], 15),
            h('span', null, parsed.evidence)),
          h('div', { className: 'kode-pa-diff-route' },
            h('div', { className: 'kode-pa-diff-side is-old' },
              h('span', { className: 'kode-pa-diff-label' }, kodeT('当前劣化路由')),
              h('span', { className: 'kode-pa-diff-val' }, oldRoute)),
            h('div', { className: 'kode-pa-diff-arrow', 'aria-hidden': true }, '→'),
            h('div', { className: 'kode-pa-diff-side' },
              h('span', { className: 'kode-pa-diff-label' }, kodeT('推荐切换目标')),
              h('span', { className: 'kode-pa-diff-val' },
                paPrimTag('success', { className: 'kode-pa-tag is-ok' }, kodeT('推荐')),
                newRoute))),
          tweaking && effectiveState === 'pending' && h('div', { className: 'kode-pa-tweak-drawer' },
            h('span', { style: { fontWeight: 600, color: 'var(--pa-ink)' } }, kodeT('微调推理档位后再批准：')),
            typeof KodeSegmentedChoice === 'function'
              ? h(KodeSegmentedChoice, {
                label: kodeT('推理强度'),
                className: 'kode-pa-tweak-seg',
                value: effortDraft,
                options: ['low', 'medium', 'high'].map(opt => ({ value: opt, label: opt })),
                onChange: setEffortDraft,
              })
              : h('div', { className: 'kode-pa-tweak-seg', role: 'group', 'aria-label': kodeT('推理强度') },
                ...['low', 'medium', 'high'].map(opt => h('button', {
                  key: opt, type: 'button', className: effortDraft === opt ? 'is-active' : '',
                  onClick: () => setEffortDraft(opt),
                }, opt)))))
      }

      if (parsed.kind === 'tune_partner_config') {
        const oldVal = evo.previous_permission_ceiling
          ? `permission_ceiling: ${evo.previous_permission_ceiling}`
          : (evo.permission_ceiling ? 'permission_ceiling: acceptEdits' : [evo.previous_model || kodeT('当前配置')].join(''))
        const newVal = evo.permission_ceiling
          ? `permission_ceiling: ${evo.permission_ceiling}`
          : [evo.backend_key, evo.model, evo.reasoning_effort].filter(Boolean).join(' / ') || evo.tagline || kodeT('目标配置')
        const l3Label = kodeT('我已核实该高危变更并确认本人授权执行，同时接受 7 天试用监控与随时一键回滚。')
        return h(React.Fragment, null,
          parsed.evidence && h('div', { className: 'kode-pa-evidence-strip' }, h('span', null, parsed.evidence)),
          h('div', { className: 'kode-pa-diff-route' },
            h('div', { className: 'kode-pa-diff-side is-old' },
              h('span', { className: 'kode-pa-diff-label' }, parsed.isL3 ? kodeT('当前权限上限') : kodeT('变更前配置')),
              h('span', { className: 'kode-pa-diff-val' }, oldVal)),
            h('div', { className: `kode-pa-diff-arrow${parsed.isL3 ? ' is-danger' : ''}`, 'aria-hidden': true }, '→'),
            h('div', { className: `kode-pa-diff-side${parsed.isL3 ? ' is-danger' : ''}` },
              h('span', { className: 'kode-pa-diff-label' }, parsed.isL3 ? kodeT('高危提权目标') : kodeT('变更后配置')),
              h('span', { className: 'kode-pa-diff-val' }, newVal))),
          parsed.isL3 && effectiveState === 'pending' && h('div', { className: 'kode-pa-l3-redline' },
            h('div', { className: 'kode-pa-l3-head' },
              paEvoSvg('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 14),
              h('span', null, kodeT('L3 本人确认红线：涉及高危权限变更，禁止 PA 自动代批'))),
            typeof Checkbox !== 'undefined' && Checkbox
              ? h('div', { className: 'kode-pa-l3-check', 'data-pa-l3-gate': parsed.id },
                h(Checkbox, { checked: l3Checked, label: l3Label, onChange: next => setL3Checked(Boolean(next)) }))
              : h('label', { className: 'kode-pa-l3-check' },
                h('input', {
                  type: 'checkbox',
                  checked: l3Checked,
                  'data-pa-l3-gate': parsed.id,
                  onChange: event => setL3Checked(event.target.checked),
                }),
                h('span', null, l3Label))))
      }

      if (parsed.kind === 'create_partner') {
        const workspaces = Array.isArray(evo.workspaces) ? evo.workspaces : []
        const skills = Array.isArray(evo.skills) ? evo.skills : []
        const schedules = Array.isArray(evo.schedules) ? evo.schedules : []
        const runtime = [evo.backend_key, evo.model, evo.reasoning_effort].filter(Boolean).join(' / ') || kodeT('默认引擎')
        const l3Label = kodeT('我已核实该高危变更并确认本人授权执行，同时接受 7 天试用监控与随时一键回滚。')
        return h(React.Fragment, null,
          (evo.gap_reason || parsed.evidence) && h('div', { className: 'kode-pa-evidence-strip' },
            h('span', null, evo.gap_reason || parsed.evidence)),
          h('div', { className: 'kode-pa-kit-grid' },
            h('div', { className: 'kode-pa-kit-cell' },
              h('span', { className: 'kode-pa-kit-label' }, kodeT('绑定工作区 ({n})', { n: workspaces.length })),
              h('div', { className: 'kode-pa-kit-chips' },
                ...(workspaces.length ? workspaces : ['—']).map((w, idx) => h('span', { key: idx, className: 'kode-pa-kit-chip is-mono', title: String(w) }, String(w))))),
            h('div', { className: 'kode-pa-kit-cell' },
              h('span', { className: 'kode-pa-kit-label' }, kodeT('预装四端技能 ({n})', { n: skills.length })),
              h('div', { className: 'kode-pa-kit-chips' },
                ...(skills.length ? skills : ['—']).map((s, idx) => h('span', { key: idx, className: skills.length ? 'kode-pa-kit-chip is-add' : 'kode-pa-kit-chip' }, String(s))))),
            h('div', { className: 'kode-pa-kit-cell' },
              h('span', { className: 'kode-pa-kit-label' }, kodeT('默认引擎与推理档位')),
              h('div', { className: 'kode-pa-kit-chips' }, h('span', { className: 'kode-pa-kit-chip is-mono' }, runtime))),
            h('div', { className: 'kode-pa-kit-cell' },
              h('span', { className: 'kode-pa-kit-label' }, kodeT('例行巡检 Cron')),
              h('div', { className: 'kode-pa-kit-chips' },
                ...(schedules.length
                  ? schedules.map((sc, idx) => h('span', { key: idx, className: 'kode-pa-kit-chip' }, sc?.name ? `${sc.name} (${sc.cron || ''})` : String(sc?.cron || sc)))
                  : [h('span', { key: 'none', className: 'kode-pa-kit-chip' }, kodeT('按需派单'))])))),
          parsed.isL3 && effectiveState === 'pending' && h('div', { className: 'kode-pa-l3-redline' },
            h('div', { className: 'kode-pa-l3-head' },
              paEvoSvg('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 14),
              h('span', null, kodeT('L3 本人确认红线：新建伙伴包含高危权限或外发能力'))),
            typeof Checkbox !== 'undefined' && Checkbox
              ? h('div', { className: 'kode-pa-l3-check', 'data-pa-l3-gate': parsed.id },
                h(Checkbox, { checked: l3Checked, label: l3Label, onChange: next => setL3Checked(Boolean(next)) }))
              : h('label', { className: 'kode-pa-l3-check' },
                h('input', { type: 'checkbox', checked: l3Checked, 'data-pa-l3-gate': parsed.id, onChange: event => setL3Checked(event.target.checked) }),
                h('span', null, l3Label))))
      }

      if (parsed.kind === 'equip_partner') {
        const addWs = Array.isArray(evo.add_workspaces) ? evo.add_workspaces : []
        const addSkills = Array.isArray(evo.add_skills) ? evo.add_skills : []
        const upsertSchedules = Array.isArray(evo.upsert_schedules) ? evo.upsert_schedules : []
        const cells = [
          addWs.length > 0 && { label: kodeT('新增工作区'), items: addWs.map(w => `+ ${w}`), add: true },
          addSkills.length > 0 && { label: kodeT('增量技能 Skills'), items: addSkills.map(s => `+ ${s}`), add: true },
          upsertSchedules.length > 0 && { label: kodeT('例行巡检 Cron'), items: upsertSchedules.map(sc => `+ ${sc?.name || sc?.cron || ''}`), add: true },
          { label: kodeT('引擎档位（保持不变）'), items: [[evo.backend_key, evo.model, evo.reasoning_effort].filter(Boolean).join(' / ') || kodeT('保持当前引擎配置')], add: false },
        ].filter(Boolean)
        return h(React.Fragment, null,
          (evo.gap_reason || parsed.evidence) && h('div', { className: 'kode-pa-evidence-strip' },
            h('span', null, evo.gap_reason || parsed.evidence)),
          h('div', { className: 'kode-pa-kit-grid' },
            ...cells.map((cell, idx) => h('div', { key: idx, className: 'kode-pa-kit-cell' },
              h('span', { className: 'kode-pa-kit-label' }, cell.label),
              h('div', { className: 'kode-pa-kit-chips' },
                ...cell.items.map((item, j) => h('span', { key: j, className: cell.add ? 'kode-pa-kit-chip is-add' : 'kode-pa-kit-chip is-mono' }, item)))))))
      }

      if (parsed.kind === 'archive_partner') {
        return h(React.Fragment, null,
          parsed.evidence && h('div', { className: 'kode-pa-evidence-strip' }, h('span', null, parsed.evidence)),
          h('div', { className: 'kode-pa-evidence-strip is-safe' },
            paEvoSvg(['M22 11.08V12a10 10 0 1 1-5.93-9.14', 'M22 4L12 14.01l-3-3'], 15),
            h('span', null, kodeT('无损归档承诺：仅停用定时巡检 Cron 并从侧栏隐藏；完整保留专属记忆库与伙伴空间目录，随时可一键恢复。'))))
      }

      // evolve_pa_sop / evolve_pa_dod
      const beforeLine = String(evo.before || '').trim()
      const afterLine = String(evo.after || '').trim()
      const diffTitle = parsed.kind === 'evolve_pa_dod'
        ? `DoD · ${evo.task_type || evo.rule_id || 'rule'}`
        : 'SOP.md'
      return h(React.Fragment, null,
        parsed.evidence && h('div', { className: 'kode-pa-evidence-strip' }, h('span', null, parsed.evidence)),
        (beforeLine || afterLine) && h('div', { className: 'kode-pa-inline-diff' },
          h('div', { className: 'kode-pa-inline-diff-head' },
            h('span', null, diffTitle),
            h('span', null, kodeT('原子补丁 · 7天试用保护'))),
          beforeLine && h('div', { className: 'kode-pa-diff-line is-del' }, `- ${beforeLine}`),
          afterLine && h('div', { className: 'kode-pa-diff-line is-add' }, `+ ${afterLine}`)))
    }

    return h('article', {
      className: 'kode-pa-evo-card',
      'data-kind': parsed.kind,
      'data-tone': meta.tone,
      'data-risk': parsed.risk,
      'data-state': effectiveState,
      'data-pa-evo-id': parsed.id,
    },
      h('div', { className: 'kode-pa-evo-topband' }),
      h('div', { className: 'kode-pa-evo-head' },
        h('div', { className: 'kode-pa-evo-head-left' },
          h('div', { className: `kode-pa-evo-icon ${meta.iconTone}`.trim() }, paEvoKindIcon(parsed.kind)),
          h('div', { className: 'kode-pa-evo-titles' },
            h('div', { className: 'kode-pa-evo-kicker' },
              h('span', null, meta.label),
              parsed.target && h('span', null, '·'),
              parsed.target && h('code', null, parsed.target)),
            h('h3', { className: 'kode-pa-evo-title' }, parsed.title))),
        h('div', { className: 'kode-pa-evo-head-tags' },
          paPrimTag('version', { mono: true, className: 'kode-pa-tag is-mono' }, parsed.kind),
          effectiveState === 'trial'
            ? paPrimTag('success', { className: 'kode-pa-tag is-ok' }, kodeT('试用监控中'))
            : effectiveState === 'rejected'
              ? paPrimTag('neutral', { className: 'kode-pa-tag' }, kodeT('已驳回'))
              : paPrimTag(parsed.isL3 ? 'danger' : 'info', { className: `kode-pa-tag ${parsed.isL3 ? 'is-danger' : 'is-accent'}` },
                  parsed.isL3 ? kodeT('L3 本人确认红线') : kodeT('L2 预审拍板')))),
      h('div', { className: 'kode-pa-evo-body' }, renderBody()),
      effectiveState === 'trial'
        ? h(PaTrialStrip, { revision, busy, onRevert })
        : h('div', { className: 'kode-pa-evo-foot' },
            h('span', { className: 'kode-pa-evo-foot-note' },
              effectiveState === 'rejected'
                ? kodeT('已驳回 · 不会写入配置')
                : kodeT('批准后生成版本快照并受 7 天试用保护')),
            h('div', { className: 'kode-pa-evo-actions' },
              onDiscuss && paPrimBtn('ghost', {
                className: 'kode-pa-evo-btn is-ghost', disabled: busy,
                onClick: () => onDiscuss(parsed),
              }, kodeT('和 PA 讨论')),
              effectiveState === 'pending' && onReject && paPrimBtn('ghost', {
                className: 'kode-pa-evo-btn is-ghost', disabled: busy,
                onClick: () => onReject(parsed),
              }, kodeT('驳回')),
              effectiveState === 'pending' && parsed.kind === 'tune_delegation_role' && paPrimBtn('outline', {
                className: 'kode-pa-evo-btn is-sec', disabled: busy,
                onClick: () => setTweaking(v => !v),
              }, tweaking ? kodeT('收起参数') : kodeT('修改参数后批准')),
              effectiveState === 'pending' && onApprove && paPrimBtn('primary', {
                className: `kode-pa-evo-btn ${parsed.isL3 ? 'is-danger' : 'is-pri'}`,
                disabled: approveDisabled,
                'data-pa-evo-approve': parsed.id,
                onClick: () => onApprove(parsed, tweaking ? { reasoning_effort: effortDraft } : undefined),
              }, approveLabel))))
  }

  function PaHabitPromotionCard({ policy, busy = false, promoted = false, onPromote, onKeepReview }) {
    if (!policy) return null
    const p = policy.policy || policy
    const streak = Number(p.stats?.consecutive ?? 3)
    const ruleName = p.trigger_condition || p.decision_rule || p.policy_id || ''
    return h('div', {
      className: `kode-pa-promo-micro${promoted ? ' is-promoted' : ''}`,
      'data-pa-promo-policy': p.policy_id || '',
    },
      h('div', { className: 'kode-pa-promo-left' },
        h('div', { className: 'kode-pa-promo-spark', 'aria-hidden': true },
          paEvoSvg('M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z', 15)),
        h('div', { className: 'kode-pa-promo-copy' },
          h('strong', null, promoted
            ? kodeT('已晋升为 L1 自动代办 · 下次同类场景将自动执行并附回执')
            : kodeT('已连续 {n} 次按此偏好处理（零推翻）· 建议升为 L1 自动代办', { n: Math.max(1, streak) })),
          h('span', null, kodeT('规则「{rule}」已持续获得你的一致采纳', { rule: ruleName })))),
      h('div', { className: 'kode-pa-evo-actions' },
        !promoted && onKeepReview && paPrimBtn('ghost', {
          className: 'kode-pa-evo-btn is-ghost', disabled: busy,
          onClick: () => onKeepReview(p.policy_id),
        }, kodeT('保持 L2')),
        onPromote && paPrimBtn(promoted ? 'outline' : 'primary', {
          className: `kode-pa-evo-btn ${promoted ? 'is-sec' : 'is-accent'}`,
          disabled: busy,
          onClick: () => onPromote(p.policy_id, promoted),
        }, promoted ? kodeT('撤销回 L2') : kodeT('一键升为 L1 自动代办'))))
  }

  function PaIncognitoEmptyState({ paName }) {
    const promises = [
      {
        title: kodeT('独立临时上下文'),
        body: kodeT('仅在当前会话窗口存活，不读取也不污染主线上下文与队列。'),
        icon: paEvoSvg(['M7 11V7a5 5 0 0 1 10 0v4'], 14, h('rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 })),
      },
      {
        title: kodeT('记忆复盘旁路'),
        body: kodeT('不触发每日深度复盘、品位卡蒸馏，也不会记录到统一收件箱。'),
        icon: paEvoSvg('M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z', 14),
      },
      {
        title: kodeT('退出即刻销毁'),
        body: kodeT('点击顶栏无痕图标返回主线或关闭页面时，临时记录自动清除。'),
        icon: paEvoSvg(['M3 6h18', 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6', 'M10 11v6', 'M14 11v6'], 14),
      },
    ]
    return h('div', { className: 'kode-pa-incog-hero', 'data-pa-incognito-empty': '1' },
      h('div', { className: 'kode-pa-incog-emblem', 'aria-hidden': true },
        typeof IconEyeOffOutlineRegular === 'function'
          ? h(IconEyeOffOutlineRegular, { size: 26 })
          : paEvoSvg(['M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94', 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19', 'M1 1l22 22'], 26)),
      h('h2', { className: 'kode-pa-incog-title' }, kodeT('无痕会话')),
      h('p', { className: 'kode-pa-incog-sub' },
        kodeT('与 {name} 进行私密、一次性的临时讨论。此空间完全旁路记忆沉淀与跨设备活动轨迹。', { name: paName || DEFAULT_PA_NAME })),
      h('div', { className: 'kode-pa-incog-promises' },
        ...promises.map((item, idx) => h('div', { key: idx, className: 'kode-pa-incog-card' },
          h('div', { className: 'kode-pa-incog-card-head' }, item.icon, h('span', { style: { color: 'inherit', fontSize: 'inherit' } }, item.title)),
          h('span', null, item.body)))))
  }

  function PaGovernanceLedger({
    files = {},
    revisions = [],
    policies = [],
    busy = false,
    onOpenFile,
    onPolicyAction,
    onRevertRevision,
  }) {
    const [inspectFile, setInspectFile] = useState(null)
    const activeDoc = inspectFile ? files[inspectFile] : null
    const openDoc = async name => {
      setInspectFile(name)
      if (!files[name] && onOpenFile) await onOpenFile(name)
    }
    const habitRows = Array.isArray(policies) ? policies : []
    const revisionRows = Array.isArray(revisions) ? revisions : []
    const lockActions = h('div', { className: 'kode-pa-evo-actions' },
      paPrimBtn('outline', { className: 'kode-pa-evo-btn is-sec', onClick: () => void openDoc('AGENT.md') },
        kodeT('查看 AGENT.md') + (files['AGENT.md']?.version ? ` (v${files['AGENT.md'].version})` : '')),
      paPrimBtn('outline', { className: 'kode-pa-evo-btn is-sec', onClick: () => void openDoc('SOP.md') },
        kodeT('查看 SOP.md') + (files['SOP.md']?.version ? ` (v${files['SOP.md'].version})` : '')))
    return h('div', { className: 'kode-pa-board-root', 'data-pa-governance': '1' },
      typeof KodeBanner === 'function'
        ? h(KodeBanner, {
          tone: 'info',
          className: 'kode-pa-lock-banner',
          'data-pa-lock-banner': '1',
          title: kodeT('底层文件直写已封锁 · SOP / DoD 处于受保护只读状态'),
          description: kodeT('AGENT.md 与 SOP.md 已启用 0444 只读锁；所有变更必须经进化提案留痕并受 7 天试用保护。'),
          action: lockActions,
        })
        : h('div', { className: 'kode-pa-lock-banner', 'data-pa-lock-banner': '1' },
          h('div', { className: 'kode-pa-lock-left' },
            h('div', { className: 'kode-pa-lock-icon', 'aria-hidden': true },
              paEvoSvg(['M7 11V7a5 5 0 0 1 10 0v4'], 16, h('rect', { x: 3, y: 11, width: 18, height: 11, rx: 2 }))),
            h('div', { className: 'kode-pa-lock-copy' },
              h('strong', null, kodeT('底层文件直写已封锁 · SOP / DoD 处于受保护只读状态')),
              h('span', null, kodeT('AGENT.md 与 SOP.md 已启用 0444 只读锁；所有变更必须经进化提案留痕并受 7 天试用保护。')))),
          lockActions),

      h('section', { className: 'kode-pa-sec', 'data-pa-section': 'habit-ledger' },
        h('div', { className: 'kode-pa-sec-head' },
          h('span', null, kodeT('已习得习惯与分层授权规则')),
          paPrimTag('neutral', { className: 'kode-pa-tag' }, kodeT('{n} 条规则', { n: habitRows.length }))),
        h('div', { className: 'kode-pa-habit-list' },
          habitRows.length > 0
            ? habitRows.map(entry => {
                const p = entry.policy || entry
                const autonomy = String(p.autonomy || 'L2_pre_review')
                const isL1 = autonomy === 'L1_auto' || autonomy === 'Auto'
                const isL3 = autonomy === 'L3_human_only' || autonomy === 'Human' || Boolean(entry.redline)
                const tierClass = isL1 ? 'is-ok' : isL3 ? 'is-danger' : 'is-accent'
                const tierTone = isL1 ? 'success' : isL3 ? 'danger' : 'info'
                const tierLabel = isL1 ? kodeT('L1 自动代办') : isL3 ? kodeT('L3 本人确认红线') : kodeT('L2 预审拍板')
                const promotable = Boolean(entry.promotable)
                return h('div', { key: p.policy_id, className: 'kode-pa-habit-row', 'data-policy-id': p.policy_id },
                  h('div', { className: 'kode-pa-habit-main' },
                    h('div', { className: 'kode-pa-habit-title-line' },
                      paPrimTag(tierTone, { className: `kode-pa-tag ${tierClass}` }, tierLabel),
                      h('span', { className: 'kode-pa-habit-title' }, p.trigger_condition || p.decision_rule || p.policy_id)),
                    h('span', { className: 'kode-pa-habit-sub' },
                      [
                        p.decision_rule && p.decision_rule !== p.trigger_condition ? p.decision_rule : '',
                        p.stats?.auto_applied ? kodeT('自动执行 {n} 次', { n: p.stats.auto_applied }) : '',
                        p.stats?.consecutive ? kodeT('连续采纳 {n} 次', { n: p.stats.consecutive }) : '',
                      ].filter(Boolean).join(' · ') || p.scope || '')),
                  h('div', { className: 'kode-pa-evo-actions' },
                    isL3
                      ? paPrimTag('danger', { className: 'kode-pa-tag is-danger' }, kodeT('不可降级保护'))
                      : isL1
                        ? h(React.Fragment, null,
                            paPrimBtn('outline', {
                              className: 'kode-pa-evo-btn is-sec', disabled: busy,
                              onClick: () => onPolicyAction?.(p.policy_id, 'demote'),
                            }, kodeT('降级为 L2')),
                            paPrimBtn('ghost', {
                              className: 'kode-pa-evo-btn is-ghost', disabled: busy,
                              onClick: () => onPolicyAction?.(p.policy_id, 'human_only'),
                            }, kodeT('锁定 L3')))
                        : h(React.Fragment, null,
                            promotable && paPrimBtn('primary', {
                              className: 'kode-pa-evo-btn is-accent', disabled: busy,
                              onClick: () => onPolicyAction?.(p.policy_id, 'promote'),
                            }, kodeT('升为 L1 自动代办')),
                            p.candidate && paPrimBtn('outline', {
                              className: 'kode-pa-evo-btn is-sec', disabled: busy,
                              onClick: () => onPolicyAction?.(p.policy_id, 'confirm'),
                            }, kodeT('确认 L2 策略')))))
              })
            : typeof KodeEmptyState === 'function'
              ? h(KodeEmptyState, { compact: true, description: kodeT('暂无已习得习惯规则，日常审批决策会自动沉淀至此。') })
              : h('div', { className: 'kode-pa-habit-row' },
                h('span', { className: 'kode-pa-habit-sub' }, kodeT('暂无已习得习惯规则，日常审批决策会自动沉淀至此。'))))),

      h('section', { className: 'kode-pa-sec', 'data-pa-section': 'trial-ledger' },
        h('div', { className: 'kode-pa-sec-head' },
          h('span', null, kodeT('7 天 Trial 修订账本与基线观测')),
          paPrimTag('success', { className: 'kode-pa-tag is-ok' }, kodeT('实时追踪'))),
        revisionRows.length > 0
          ? revisionRows.map(record => {
              const lifecycle = typeof resolvePaRevisionLifecycleMeta === 'function'
                ? resolvePaRevisionLifecycleMeta(record.lifecycle)
                : { key: String(record.lifecycle || 'trial').toLowerCase(), label: '试用评估 · Trial' }
              const delegationAudit = typeof extractPaPartnerDelegationAudit === 'function'
                ? extractPaPartnerDelegationAudit(record)
                : null
              const hasMetrics = Boolean(record.baseline_metrics || record.observed_metrics)
              const metrics = typeof buildPaRevisionMetricRows === 'function'
                ? buildPaRevisionMetricRows(record.baseline_metrics, record.observed_metrics)
                : []
              const pillCls = lifecycle.key === 'validated'
                ? (delegationAudit ? 'is-accent' : 'is-ok')
                : lifecycle.key === 'reverted'
                  ? ''
                  : 'is-warn'
              const pillTone = lifecycle.key === 'validated'
                ? (delegationAudit ? 'info' : 'success')
                : lifecycle.key === 'reverted'
                  ? 'neutral'
                  : 'warning'
              const kindTitle = typeof resolvePaRevisionKindLabel === 'function'
                ? kodeT(resolvePaRevisionKindLabel(record.kind))
                : record.kind
              return h('article', {
                key: record.revision_id,
                className: 'kode-pa-ledger-card',
                style: lifecycle.key === 'reverted' ? { opacity: 0.65 } : undefined,
                'data-pa-trial-record': record.revision_id,
                'data-pa-revision-kind': record.kind || '',
              },
                h('div', { className: 'kode-pa-ledger-head' },
                  h('div', { style: { display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' } },
                    h('strong', { style: { fontSize: 13.5, color: 'var(--pa-ink)' } },
                      kindTitle + (record.kind === 'pa-file' && record.payload?.name ? ` · ${record.payload.name}` : '')),
                    paPrimTag('version', { mono: true, className: 'kode-pa-tag is-mono' }, `v${record.version ?? 0}`),
                    delegationAudit?.targetPartner && paPrimTag('kind', { className: 'kode-pa-tag', 'data-pa-delegation-target': delegationAudit.targetPartner }, `${kodeT('目标伙伴')} · ${delegationAudit.targetPartner}`),
                    delegationAudit?.autoApplied && paPrimTag('info', { className: 'kode-pa-tag is-accent', 'data-pa-auto-applied': '1' }, kodeT('免批自动生效')),
                    paPrimTag(pillTone, { className: `kode-pa-tag ${pillCls}`.trim() }, kodeT(lifecycle.label))),
                  h('div', { className: 'kode-pa-evo-actions' },
                    lifecycle.key !== 'reverted' && onRevertRevision && paPrimBtn('outline', {
                      className: 'kode-pa-evo-btn is-sec', disabled: busy,
                      'data-pa-revert-revision': record.revision_id,
                      onClick: () => onRevertRevision(record.revision_id),
                    }, kodeT('一键回滚')))),
                delegationAudit && (delegationAudit.reason || delegationAudit.diffs.length > 0) && h('div', { className: 'kode-pa-rev-audit', 'data-pa-delegation-audit': '1' },
                  delegationAudit.reason && h('div', { className: 'kode-pa-rev-audit-reason' }, `${kodeT('触发原因')}：${delegationAudit.reason}`),
                  delegationAudit.diffs.length > 0 && h('div', { className: 'kode-pa-rev-audit-diffs' },
                    ...delegationAudit.diffs.map(diff => h('div', { key: diff.key, className: 'kode-pa-rev-audit-row', 'data-pa-delegation-diff': diff.key },
                      h('span', { className: 'kode-pa-rev-audit-key' }, kodeT(diff.label)),
                      h('span', { className: 'kode-pa-rev-audit-val' },
                        diff.changed
                          ? h(React.Fragment, null,
                              h('span', { className: 'kode-pa-rev-audit-before' }, diff.beforeText),
                              h('span', { className: 'kode-pa-rev-audit-arrow', 'aria-hidden': true }, '→'),
                              h('span', { className: 'kode-pa-rev-audit-after' }, diff.afterText))
                          : h('span', { className: 'kode-pa-rev-audit-after' }, diff.afterText)))))),
                (!delegationAudit || hasMetrics) && h('div', { className: 'kode-pa-metrics-4' },
                  ...metrics.map(m => h('div', { key: m.key, className: 'kode-pa-metric-box' },
                    h('span', null, kodeT(m.label)),
                    h('strong', null, m.obsText ? `${m.baseText} → ${m.obsText}` : m.baseText),
                    h('span', { className: `kode-pa-metric-delta ${m.trend === 'improved' ? 'is-good' : m.trend === 'regressed' ? 'is-warn' : ''}`.trim() },
                      m.deltaText ? (m.deltaText === '持平' ? kodeT('持平') : m.deltaText) : kodeT('待观测'))))))
            })
          : h('div', { className: 'kode-pa-habit-list' },
              typeof KodeEmptyState === 'function'
                ? h(KodeEmptyState, { compact: true, description: kodeT('暂无进化版本记录，批准验证规则或路由修订提案后会在此追踪效果。') })
                : h('div', { className: 'kode-pa-habit-row' },
                  h('span', { className: 'kode-pa-habit-sub' }, kodeT('暂无进化版本记录，批准验证规则或路由修订提案后会在此追踪效果。'))))),

      inspectFile && h('div', {
        className: 'kode-pa-readonly-scrim',
        role: 'dialog',
        'aria-modal': true,
        'aria-label': inspectFile,
        onClick: event => { if (event.target === event.currentTarget) setInspectFile(null) },
      },
        h('div', { className: 'kode-pa-readonly-dialog' },
          h('div', { className: 'kode-pa-readonly-head' },
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8 } },
              h('strong', { style: { fontSize: 13.5, color: 'var(--pa-ink)' } }, inspectFile),
              paPrimTag('info', { className: 'kode-pa-tag is-accent' }, kodeT('只读受保护 · 仅提案可改'))),
            paPrimBtn('ghost', { className: 'kode-pa-evo-btn is-ghost', onClick: () => setInspectFile(null) }, kodeT('关闭'))),
          h('pre', { className: 'kode-pa-readonly-body' }, activeDoc?.content ?? kodeT('正在读取…')))))
  }
