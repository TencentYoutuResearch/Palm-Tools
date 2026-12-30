    // Keep graph styles scoped to the memory browser and its zoomed view.
    const memoryGraphStyle = document.createElement('style')
    memoryGraphStyle.textContent = `
.kode-digest-anchor{position:relative}
.kode-digest-trigger{display:inline-flex;align-items:center;gap:7px;min-height:32px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;white-space:nowrap;cursor:pointer}
.kode-digest-trigger:hover,.kode-digest-trigger[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover)}
.kode-digest-trigger svg{transition:transform .15s ease}
.kode-digest-trigger[aria-expanded=true] svg{transform:rotate(180deg)}
.kode-digest-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}
.kode-digest-dot[data-enabled=true]{background:var(--kode-mem-green,var(--dsw-alias-state-success-primary))}
.kode-digest-trigger-summary{color:var(--dsw-alias-label-secondary)}
.kode-scope-popover.kode-digest-popover{box-sizing:border-box;width:min(400px,calc(100vw - 32px));max-height:min(520px,65dvh);overflow:auto}
.kode-digest-inline,.kode-digest-popover{display:grid;gap:10px}
/* Status belongs to the switch; the two groups below own the knobs, so the head
   stays one row at any width instead of wrapping a long sentence into the pill. */
.kode-digest-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}
.kode-digest-head-copy{display:grid;gap:2px;min-width:0}
.kode-digest-head-copy strong{font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary)}
.kode-digest-head-status{font-size:11px;line-height:16px;color:var(--dsw-alias-label-secondary)}
.kode-digest-head-status[data-enabled=true]{color:var(--kode-mem-green,var(--dsw-alias-state-success-primary))}
.kode-digest-description{line-height:1.6}
.kode-digest-loading{display:grid;gap:8px;padding:8px 0}
/* In the settings card the digest block belongs to the Shared memory switch above it: the
   12px indent says so, with no rule or box of its own, and every part of the block is
   separated the way the card separates its rows. The popover keeps its own frame. */
.kode-host-memory-children{margin:0;padding:0 0 14px 12px}
.kode-host-memory-children .kode-digest-inline{padding:0;border:0;border-radius:0;background:transparent}
.kode-digest-inline .kode-config-note{margin:0}
.kode-digest-inline[data-inactive=true]{opacity:.55}
.kode-digest-disabled-note{margin:6px 0 0}
.kode-host-memory-children .kode-digest-group,.kode-host-memory-children .kode-digest-language{padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-host-memory-children+.kode-memory-approval-row{border-top:.5px solid var(--dsw-alias-border-l2)}
.kode-memory-approval-row>button{flex:none;white-space:nowrap}
.kode-memory-approval-note{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-digest-group{display:grid;gap:10px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l3)}
.kode-digest-group h4,.kode-digest-group p,.kode-digest-popover p{margin:0}
.kode-digest-group h4{font-size:11px;font-weight:600;letter-spacing:.04em;color:var(--dsw-alias-label-secondary)}
.kode-digest-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px 12px;font-size:12px}
.kode-digest-row-copy{flex:1 1 220px;min-width:0;display:grid;gap:2px;color:var(--dsw-alias-label-primary)}
.kode-digest-row-copy .kode-config-note{font-size:11px;line-height:1.5;color:var(--dsw-alias-label-tertiary)}
.kode-digest-row .kode-fast-switch,.kode-digest-row .kode-segmented,.kode-digest-row .kode-digest-select{flex:none}
.kode-digest-choices{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform))}
.kode-digest-choices>button{border-radius:999px;padding:4px 9px;font-size:12px}
.kode-digest-row .kode-segmented button[aria-pressed=true]{background:var(--dsw-alias-bg-surface-l1);color:var(--dsw-alias-label-primary)}
.kode-digest-select{min-width:72px;height:28px;padding:4px 8px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-surface-l1,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer}
.kode-digest-select:disabled{opacity:.55;cursor:default}
.kode-digest-capsule{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;width:fit-content;max-width:100%;margin:4px auto;padding:4px 10px;border:1px solid var(--dsw-alias-border-l3);border-radius:12px;color:var(--dsw-alias-label-secondary);font-size:12px}
.kode-digest-preview{max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
@media(max-width:600px){.kode-digest-trigger-summary{display:none}.kode-digest-row{align-items:flex-start}.kode-digest-row-copy{flex-basis:100%}.kode-digest-popover{padding:10px}}
/* Card parts inside the audit comparison: flat body text with inline code and diff marks. */
.kode-audit .kode-memory-body{padding:0;border-radius:0;background:none;line-height:1.65}
/* Lossless height-fade truncation: render the full safe Markdown tree first, then fold visually. */
.kode-memory-card .kode-memory-body[data-clamped]{position:relative;max-height:152px;overflow:hidden}
.kode-memory-card .kode-memory-body[data-clamped]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:44px;pointer-events:none;background:linear-gradient(to bottom,transparent,var(--kode-mem-clamp-fade,var(--dsw-alias-settings-card-fill)) 88%)}
.kode-audit .kode-memory-body code{padding:1px 5px;border-radius:5px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;overflow-wrap:anywhere}
.kode-audit .kode-memory-body :is(ins,del){padding:1px 0;border-radius:3px;text-decoration:none}
.kode-audit .kode-memory-body ins{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 24%,transparent)}
.kode-audit .kode-memory-body del{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f25a5a) 18%,transparent);color:var(--dsw-alias-label-tertiary);text-decoration:line-through;text-decoration-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f25a5a) 70%,transparent)}
.kode-audit .kode-memory-card-head>.kode-memory-title{flex:1 1 10em;min-width:0;font-size:14px;line-height:20px}
.kode-audit .kode-memory-card-head>input[type=checkbox]{flex:none;width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-state-business-primary)}
.kode-memory-id{flex:none;display:inline-flex;align-items:center;max-width:100%;margin:0 -5px 0 0;padding:0 5px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-caption);font:inherit;font-size:11px;line-height:18px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;cursor:copy}
.kode-memory-id:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.kode-memory-id:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-1px}
.kode-memory-id[data-copied]{color:var(--dsw-alias-state-success-primary);cursor:default}
.kode-memory-expand{align-self:flex-start;margin-top:-2px;color:var(--dsw-alias-state-business-primary,#3d6ff5);font-size:11.5px;font-weight:600}
/* Destructive actions keep their red reading on top of the outline button's own label colour. */
.kode-audit .kode-memory-actions .kode-delete,.kode-memory-page .kode-audit-select-bar .kode-delete{color:var(--dsw-alias-state-error-primary)}
/* Audit: aligned toolbar, segmented filters and findings separated by spacing rather than nested boxes. */
.kode-audit{gap:16px}
.kode-audit summary,.kode-audit label{cursor:pointer}
.kode-audit-toolbar{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap}
.kode-audit-toolbar select{flex:0 1 260px;min-width:180px;max-width:100%;height:36px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px}
.kode-audit-switch{display:inline-flex;align-items:center;gap:10px;margin-inline-start:auto;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary);white-space:nowrap;cursor:pointer}
.kode-audit-switch input{position:absolute;width:1px;height:1px;margin:0;opacity:0}
.kode-audit-switch-track{position:relative;flex:none;width:34px;height:20px;border-radius:10px;background:var(--dsw-alias-border-l3);transition:background-color 160ms ease}
.kode-audit-switch-track::after{content:"";position:absolute;left:2px;top:2px;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-bg-base);box-shadow:0 1px 2px rgb(0 0 0 / 25%);transition:transform 160ms ease}
.kode-audit-switch input:checked+.kode-audit-switch-track{background:var(--dsw-alias-state-business-primary)}
.kode-audit-switch input:checked+.kode-audit-switch-track::after{transform:translateX(14px)}
.kode-audit-switch input:focus-visible+.kode-audit-switch-track{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
.kode-audit-summary{display:flex;align-items:baseline;flex-wrap:wrap;gap:2px 8px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.kode-audit-summary>strong{color:var(--dsw-alias-label-primary);font-weight:600;font-variant-numeric:tabular-nums}
.kode-audit-note{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary,#dd8629))}
.kode-audit-filter{display:inline-flex;flex-wrap:wrap;align-items:center;align-self:flex-start;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-settings-card-fill)}
.kode-audit-filter button{display:inline-flex;align-items:center;gap:6px;min-height:30px;margin:0;padding:4px 10px;border:0;border-radius:7px;font:inherit;font-size:13px;color:var(--dsw-alias-label-secondary);background:transparent;cursor:pointer;white-space:nowrap}
.kode-audit-filter button:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-audit-filter button[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);box-shadow:0 1px 4px #101c3514;font-weight:550}
.kode-audit-filter button[data-empty]{opacity:.55}
.kode-audit-filter button[aria-pressed=true][data-empty]{opacity:1}
.kode-audit-filter button:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-2px}
.kode-audit-count{min-width:18px;padding:0 6px;border-radius:999px;font-size:11px;line-height:18px;text-align:center;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-tertiary);background:var(--dsw-alias-interactive-bg-hover)}
.kode-audit-count[data-tone=info]{color:var(--dsw-alias-state-business-primary);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#7aaaff) 14%,transparent)}
.kode-audit-count[data-tone=warning]{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary,#dd8629));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#f59e0b) 16%,transparent)}
.kode-audit-count[data-tone=danger]{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f25a5a) 14%,transparent)}
.kode-audit-details{align-self:flex-start;max-width:100%;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.kode-audit-details>summary{display:inline-flex;align-items:center;gap:7px;margin-left:-8px;padding:4px 8px;border-radius:6px;list-style:none;cursor:pointer;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-audit-details>summary::-webkit-details-marker{display:none}
.kode-audit-details>summary::before{content:"";width:6px;height:6px;margin-left:2px;border-top:1.5px solid currentColor;border-right:1.5px solid currentColor;transform:rotate(45deg);transition:transform 140ms ease}
.kode-audit-details[open]>summary::before{transform:rotate(135deg)}
.kode-audit-details>summary:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-audit-details>summary:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-2px}
.kode-audit-details-body{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:12px 28px;padding:10px 0 4px 14px}
.kode-audit-rules{margin:0;padding-left:16px}
.kode-audit-history-title{display:block;margin-bottom:4px;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.kode-audit-history{display:flex;flex-direction:column;gap:3px;margin:0;padding:0;list-style:none;font-variant-numeric:tabular-nums}
.kode-audit-message{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-audit-message[data-tone=success]{color:var(--dsw-alias-state-success-primary)}
.kode-audit-message[data-tone=error]{color:var(--dsw-alias-state-error-primary)}
.kode-audit-select-bar{position:sticky;bottom:12px;z-index:2;display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;padding:8px 8px 8px 14px;border-radius:12px;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-settings-card-fill));box-shadow:0 0 0 .5px var(--dsw-alias-settings-card-stroke),0 6px 20px rgb(0 0 0 / 25%);font-size:13px}
.kode-audit-select-text{flex:1 1 auto;min-width:0}
.kode-audit-groups{display:flex;flex-direction:column;gap:24px}
.kode-audit-group{display:flex;flex-direction:column;gap:10px;padding-top:24px;border-top:1px solid var(--dsw-alias-border-l2);transition:opacity 220ms ease,transform 220ms ease}
.kode-audit-group:first-child{padding-top:0;border-top:0}
.kode-audit-head{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap}
.kode-audit-kind{display:inline-flex;align-items:center;gap:7px;flex:none;font-size:13px;font-weight:600;line-height:28px;color:var(--dsw-alias-state-business-primary)}
.kode-audit-kind::before{content:"";width:8px;height:8px;border-radius:50%;background:currentColor}
.kode-audit-group[data-type=conflict] .kode-audit-kind{color:var(--dsw-alias-state-error-primary)}
.kode-audit-group[data-type=review] .kode-audit-kind{color:var(--dsw-alias-state-warn-label,var(--dsw-alias-state-warn-primary,#dd8629))}
.kode-audit-group[data-type=idle] .kode-audit-kind{color:var(--dsw-alias-label-secondary)}
.kode-audit-reason{flex:1 1 240px;min-width:0;margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}
.kode-audit-copy{flex:none}
.kode-audit-copy-icon{position:relative;display:inline-block;flex:none;width:13px;height:13px;margin-right:7px}
.kode-audit-copy-icon::before{content:"";position:absolute;right:0;top:0;width:8px;height:8px;border-top:1.5px solid currentColor;border-right:1.5px solid currentColor;border-radius:0 3px 0 0}
.kode-audit-copy-icon::after{content:"";position:absolute;left:0;bottom:0;width:9px;height:9px;border:1.5px solid currentColor;border-radius:2px}
.kode-audit-copy[data-copied]{color:var(--dsw-alias-state-success-primary)}
.kode-audit-copy[data-copied] .kode-audit-copy-icon::before{left:1px;top:4px;right:auto;width:8px;height:5px;border:0;border-left:1.5px solid currentColor;border-bottom:1.5px solid currentColor;border-radius:0;transform:rotate(-45deg)}
.kode-audit-copy[data-copied] .kode-audit-copy-icon::after{display:none}
.kode-audit-compare{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:12px;align-items:start}
.kode-audit-pane{min-width:0;transition:opacity 220ms ease,transform 220ms ease}
.kode-audit-pane[data-keep]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 60%,transparent)}
.kode-audit-pane[data-selected]{box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--dsw-alias-state-error-primary,#f25a5a) 70%,transparent)}
.kode-audit-pane[data-resolving],.kode-audit-group[data-resolving]{opacity:0;transform:translateY(-4px)}
.kode-audit-pane-bar{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;padding-bottom:10px;margin-bottom:12px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.kode-memory-page .kode-audit-pane>.kode-audit-pane-bar{padding:10px 14px 8px 16px;margin-bottom:0}
.kode-audit-pane-actions{display:inline-flex;align-items:center;gap:6px;margin-inline-start:auto}
.kode-audit-pane-label{display:inline-flex;align-items:center;gap:6px;font-weight:500;color:var(--dsw-alias-label-secondary)}
.kode-audit-pane-label>span[data-age]{padding:0 7px;border-radius:999px;font-size:11px;line-height:18px;font-weight:400;background:var(--dsw-alias-interactive-bg-hover)}
.kode-audit-check{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-audit-check input{width:15px;height:15px;margin:0;accent-color:var(--dsw-alias-state-business-primary)}
.kode-audit-kept{display:inline-flex;align-items:center;gap:6px;padding:0 8px;border-radius:999px;font-size:11px;line-height:18px;color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 14%,transparent)}
.kode-audit-kept::before{content:"";width:6px;height:6px;border-radius:50%;background:currentColor}
.kode-audit-diff{width:100%;border-collapse:collapse;padding:0;font-size:12px;line-height:18px}
.kode-audit-diff caption{margin-bottom:6px;padding:0;text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary)}
.kode-audit-diff :is(th,td){padding:5px 12px 5px 0;text-align:left;vertical-align:top;font-weight:400;overflow-wrap:anywhere}
.kode-audit-diff thead th{color:var(--dsw-alias-label-tertiary);font-weight:500}
.kode-audit-diff tbody th{width:1%;white-space:nowrap;color:var(--dsw-alias-label-tertiary)}
.kode-audit-diff tbody tr{border-top:1px solid var(--dsw-alias-border-l2)}
.kode-audit-diff td{color:var(--dsw-alias-label-primary)}
.kode-audit-legend{display:flex;flex-wrap:wrap;gap:4px 18px;margin:-2px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.kode-audit-legend>span{display:inline-flex;align-items:center;gap:6px}
.kode-audit-legend>span::before{content:"";width:14px;height:10px;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#f25a5a) 18%,transparent)}
.kode-audit-legend>span:last-child::before{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 24%,transparent)}
.kode-audit-same{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.kode-audit-group-note{color:var(--dsw-alias-label-secondary)}
.kode-audit-loading{display:flex;flex-direction:column;gap:14px;padding:4px 0}
.kode-audit-loading .kode-audit-pane-bar{color:inherit}
.kode-audit-empty{display:flex;align-items:center;gap:10px;padding:22px 4px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary)}
.kode-audit-empty::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-border-l3)}
.kode-audit-spinner{display:inline-block;flex:none;width:13px;height:13px;margin-right:7px;border:2px solid currentColor;border-right-color:transparent;border-radius:50%;animation:kode-audit-spin 700ms linear infinite}
@keyframes kode-audit-spin{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.kode-audit-spinner{animation:none}.kode-audit-pane,.kode-audit-group,.kode-audit-switch-track,.kode-audit-switch-track::after{transition:none}}

.kode-settings-main .kode-settings-page.kode-memory-page{max-width:1140px}
.kode-memory-page .kode-memory-toolbar>.kode-settings-nav{margin:0;width:auto;flex:0 1 auto}
.kode-memory-page .kode-settings-layout{margin-top:10px}
.kode-memory-page .kode-memory-header-actions{margin-inline-start:auto}
.kode-memory-page .kode-settings-brand-meta{flex:1 1 200px;min-width:0}
.kode-memory-page .kode-digest-trigger{min-height:28px;height:28px;padding:0 9px;gap:6px;font-size:11.5px}
.kode-memory-page .kode-memory-modes{display:inline-flex;align-items:center;gap:2px;padding:2px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-settings-card-fill)}
.kode-memory-modes button,.kode-memory-tools button,.kode-memory-inspector-heading button,.kode-memory-neighbors button{display:inline-flex;align-items:center;justify-content:center;gap:6px;margin:0;font:inherit;font-size:12px;border:0;border-radius:6px;color:var(--dsw-alias-label-secondary);background:transparent;cursor:pointer}
.kode-memory-modes button{min-height:24px;padding:2px 10px;white-space:nowrap}
.kode-memory-modes button[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);box-shadow:0 1px 4px #101c3514;font-weight:600}
.kode-memory-orbit button:focus-visible,.kode-memory-modes button:focus-visible,.kode-memory-sphere:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-2px}
.kode-memory-git-anchor{position:relative;display:inline-flex;max-width:100%}
.kode-memory-git-capsule{display:inline-flex;align-items:center;height:28px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);overflow:hidden;max-width:100%;transition:border-color 120ms ease,background-color 120ms ease}
.kode-memory-git-capsule[data-state=syncing]{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 45%,var(--dsw-alias-border-l2));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 10%,var(--dsw-alias-bg-module-platform))}
.kode-memory-git-capsule[data-state=error]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 12%,var(--dsw-alias-bg-module-platform))}
.kode-memory-git-main{display:inline-flex;align-items:center;gap:5px;height:100%;padding:0 8px 0 9px;border:0;background:transparent;font:inherit;font-size:11.5px;color:var(--dsw-alias-label-primary);white-space:nowrap;cursor:pointer}
.kode-memory-git-main:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.kode-memory-git-main:disabled{opacity:.65;cursor:default}
.kode-memory-git-capsule[data-state=error] .kode-memory-git-main{color:var(--dsw-alias-state-error-primary,#e5484d);font-weight:600}
.kode-memory-git-branch{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;font-weight:600}
.kode-memory-git-meta{color:var(--dsw-alias-label-secondary);font-size:11px}
.kode-memory-git-capsule[data-state=error] .kode-memory-git-meta{color:var(--dsw-alias-state-error-primary,#e5484d)}
.kode-memory-git-sync{display:inline-flex;align-items:center;justify-content:center;width:26px;height:100%;border:0;border-inline-start:1px solid var(--dsw-alias-border-l3);background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-memory-git-sync:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-memory-git-sync:disabled{opacity:.5;cursor:default}
.kode-memory-git-main:focus-visible,.kode-memory-git-sync:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-2px}
.kode-memory-spin{animation:kode-audit-spin 1s linear infinite}
@media(prefers-reduced-motion:reduce){.kode-memory-spin{animation:none}}
.kode-scope-popover.kode-memory-git-popover{box-sizing:border-box;top:calc(100% + 6px);right:0;z-index:42;width:min(360px,calc(100vw - 32px));max-height:min(520px,70dvh);overflow:auto;display:flex;flex-direction:column;gap:10px;padding:12px 14px;background:var(--kode-mem-elevated,var(--dsw-alias-bg-base));border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l2));box-shadow:0 12px 32px rgba(16,28,53,.18)}
body[data-ds-dark-theme] .kode-scope-popover.kode-memory-git-popover{box-shadow:0 14px 36px rgba(0,0,0,.52)}
.kode-memory-git-pop-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding-bottom:8px;border-bottom:1px solid var(--dsw-alias-border-l3)}
.kode-memory-git-pop-head strong{font-size:12.5px;font-weight:650;color:var(--dsw-alias-label-primary)}
.kode-memory-git-badge{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--kode-mem-green-soft);color:var(--kode-mem-green)}
.kode-memory-git-badge[data-state=syncing]{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 14%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-memory-git-badge[data-state=error]{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 14%,transparent);color:var(--dsw-alias-state-error-primary,#e5484d)}
.kode-memory-git-badge[data-state=unconfigured]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.kode-memory-git-binding{display:flex;flex-direction:column;gap:3px;min-width:0;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);border:1px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-secondary);font-size:11.5px;overflow-wrap:anywhere}
.kode-memory-git-pop-error{margin:0;font-size:12px}
.kode-memory-git-options fieldset{display:grid;gap:8px;min-width:0;padding:0;margin:0;border:0}
.kode-memory-git-options label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-memory-git-options input[type=text]{display:block;box-sizing:border-box;width:100%;min-width:0;margin-top:4px;padding:6px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;text-overflow:ellipsis}
.kode-memory-git-check{display:flex;align-items:center;gap:6px;color:var(--dsw-alias-label-primary);cursor:pointer}
.kode-memory-git-actions{display:flex;align-items:center;justify-content:flex-end;flex-wrap:wrap;gap:6px;padding-top:4px}
.kode-memory-git-popover .kode-config-note{margin:0;font-size:11.5px}
.kode-memory-git-alert{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;margin-bottom:10px;padding:7px 11px;border-radius:9px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 11%,var(--dsw-alias-bg-base));font-size:12px;color:var(--dsw-alias-label-primary)}
.kode-memory-git-alert-copy{display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;flex:1 1 240px}
.kode-memory-git-alert-copy strong{color:var(--dsw-alias-state-error-primary,#e5484d);white-space:nowrap}
.kode-memory-git-alert-text{color:var(--dsw-alias-label-secondary);font-size:11.5px;overflow-wrap:anywhere}
.kode-memory-git-alert-actions{display:inline-flex;align-items:center;gap:6px;flex:none}
.kode-memory-git-retry{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 40%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e5484d) 12%,transparent);color:var(--dsw-alias-state-error-primary,#e5484d)}
.kode-memory-orbit{--memory-dark:0;--memory-line:var(--dsw-alias-border-l2);--memory-secondary:var(--dsw-alias-label-secondary);--memory-panel:var(--dsw-alias-settings-card-fill);--memory-accent:#415dca;box-sizing:border-box;display:flex;position:relative;min-width:0;height:clamp(430px,100dvh - 230px,960px);overflow:hidden;border:1px solid var(--memory-line);border-radius:12px;background:radial-gradient(circle at 38% 45%,color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 7%,transparent),transparent 62%),var(--memory-panel);isolation:isolate;container-type:inline-size}
body[data-ds-dark-theme] .kode-memory-orbit{--memory-dark:1;--memory-accent:#a7c0ff;background:radial-gradient(circle at 38% 45%,rgba(83,137,250,.10),transparent 60%),var(--memory-panel)}
.kode-memory-orbit[data-expanded]{position:fixed;inset:0;height:auto;z-index:1000;border:0;border-radius:0;padding-inline:clamp(14px,2vw,32px);background:var(--dsw-alias-bg-base)}
.kode-memory-stage{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:0;position:relative}
.kode-memory-sphere{box-sizing:border-box;display:block;flex:1 1 0;width:100%;min-height:0;height:0;cursor:grab;touch-action:none;outline:none;user-select:none}
.kode-memory-map-top,.kode-memory-map-bottom,.kode-memory-map-caption{display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:12px 14px 0;color:var(--memory-secondary);font-size:12px;line-height:18px}
.kode-memory-map-stat,.kode-memory-tools,.kode-memory-kind-key,.kode-memory-edge-key,.kode-memory-kind-key span,.kode-memory-edge-key :is(span,label){display:flex;align-items:center;gap:6px}
.kode-memory-map-stat{font-variant-numeric:tabular-nums;font-weight:500;flex-wrap:wrap;row-gap:0}
.kode-memory-tools{gap:2px;margin-inline-start:auto;background:var(--dsw-alias-bg-base,var(--memory-panel));padding:3px;border-radius:9px;box-shadow:0 2px 8px rgba(16,28,53,.08);border:1px solid var(--memory-line)}
.kode-memory-tools button,.kode-memory-inspector-heading button{padding:0;width:28px;height:27px;color:var(--memory-secondary)}
.kode-memory-tools button:hover,.kode-memory-inspector-heading button:hover,.kode-memory-modes button:not([aria-pressed=true]):hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-memory-map-bottom{padding:0 14px}
.kode-memory-kind-key,.kode-memory-edge-key{flex-wrap:wrap;gap:4px 14px}
.kode-memory-kind-key i{width:8px;height:8px;border-radius:50%;background:#cc7919}
.kode-memory-kind-key i[data-kind=invariant]{background:#6557d3}
.kode-memory-kind-key i[data-kind=recipe]{background:#008978}
.kode-memory-kind-key i[data-kind=dead_end]{background:#c5516d}
.kode-memory-kind-key i[data-kind=preference]{background:#327ad5}
body[data-ds-dark-theme] .kode-memory-kind-key i{background:#ffb859}
body[data-ds-dark-theme] .kode-memory-kind-key i[data-kind=invariant]{background:#ab9aff}
body[data-ds-dark-theme] .kode-memory-kind-key i[data-kind=recipe]{background:#4dd9bd}
body[data-ds-dark-theme] .kode-memory-kind-key i[data-kind=dead_end]{background:#ff809a}
body[data-ds-dark-theme] .kode-memory-kind-key i[data-kind=preference]{background:#70b6ff}
.kode-memory-edge-key label{cursor:pointer;user-select:none}
.kode-memory-edge-key input{margin:0;accent-color:var(--memory-accent)}
.kode-memory-link-mark{display:inline-block;width:18px;border-top:1.5px solid currentColor;flex:none;color:var(--memory-secondary)}
.kode-memory-link-mark[data-link=tag]{border-top-style:dashed;opacity:.72}
.kode-memory-link-mark[data-link=contradicts]{color:#de6681;border-top-style:dashed}
.kode-memory-link-mark[data-link=supersedes]{position:relative;color:#1ab297}
.kode-memory-link-mark[data-link=supersedes]::after{content:"";position:absolute;right:0;top:-3.4px;width:5px;height:5px;transform:rotate(45deg);border-right:1.5px solid;border-top:1.5px solid}
.kode-memory-map-caption{font-size:11px;gap:0 10px;padding:6px 14px 12px;opacity:.9}
.kode-memory-inspector{width:clamp(290px,30%,352px);min-width:0;flex:none;box-sizing:border-box;overflow:auto;overscroll-behavior:contain;background:var(--dsw-alias-bg-base,var(--memory-panel));border-inline-start:1px solid var(--memory-line);padding:0 16px 16px}
.kode-memory-inspector-heading{position:sticky;top:0;z-index:2;display:flex;justify-content:space-between;align-items:center;padding:12px 0;border-bottom:1px solid var(--memory-line);background:var(--dsw-alias-bg-base,var(--memory-panel));font-size:13.5px}
.kode-memory-page .kode-memory-inspector .kode-memory-card{display:flex;flex-direction:column;align-items:stretch;padding:10px 0 14px;gap:0;background:none;border:0;border-radius:0;box-shadow:none}
.kode-memory-page .kode-memory-inspector .kode-memory-card::before{display:none}
.kode-memory-page .kode-memory-inspector .kode-memory-card-head,.kode-memory-page .kode-memory-inspector .kode-memory-card-stage,.kode-memory-page .kode-memory-inspector .kode-memory-meta-strip,.kode-memory-page .kode-memory-inspector .kode-memory-detail-box,.kode-memory-page .kode-memory-inspector .kode-memory-card-footer{padding-inline:0}
.kode-memory-page .kode-memory-inspector .kode-memory-sources{background:transparent}
.kode-memory-inspector .kode-memory-card-head{display:flex;gap:6px;flex-wrap:wrap}
.kode-memory-inspector .kode-memory-title{line-height:1.48;font-size:15px}
.kode-memory-inspector .kode-memory-meta{margin:0;overflow-wrap:anywhere;line-height:1.55}
.kode-memory-inspector .kode-memory-body{padding:8px 10px;max-height:none}
.kode-memory-inspector .kode-agent-tag{white-space:normal;overflow-wrap:anywhere;max-width:100%}
.kode-memory-neighbors{display:flex;flex-direction:column;gap:5px;border-top:1px solid var(--memory-line);padding-top:12px}
.kode-memory-neighbors strong{font-size:12.5px;padding-bottom:4px}
.kode-memory-neighbors-empty{font-size:12px;color:var(--dsw-alias-label-tertiary)}
.kode-memory-neighbors button{width:100%;gap:7px;padding:7px 9px;justify-content:flex-start;color:var(--dsw-alias-label-primary);background:var(--memory-panel);border:1px solid transparent;border-radius:8px;transition:border-color 120ms ease,background-color 120ms ease}
.kode-memory-neighbors button:hover{border-color:var(--memory-line);background:var(--dsw-alias-interactive-bg-hover)}
.kode-memory-neighbors button small{color:var(--memory-secondary);font-size:10.5px;white-space:nowrap;min-width:34px;text-align:start}
.kode-memory-neighbors button span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:start;flex:1}
@container (max-width:740px){
  .kode-memory-stage:has(+.kode-memory-inspector){height:52%}
  .kode-memory-stage:has(+.kode-memory-inspector) :is(.kode-memory-map-bottom,.kode-memory-map-caption){display:none}
  .kode-memory-inspector{position:absolute;inset:auto 0 0;width:100%;height:48%;border:0;border-top:1px solid var(--memory-line);box-shadow:0 -6px 26px #08112312;border-radius:14px 14px 0 0}
  .kode-memory-kind-key,.kode-memory-edge-key{gap:5px 10px}
}
@container (max-width:500px){
  .kode-memory-tools{gap:0}
  .kode-memory-tools button{width:26px}
  .kode-memory-map-top,.kode-memory-map-bottom{font-size:11px;gap:6px}
  .kode-memory-map-top{padding:10px 10px 0}
  .kode-memory-map-bottom{padding:0 10px}
  .kode-memory-map-caption{padding:6px 10px 10px}
}
@media(max-width:620px){
  .kode-memory-modes button{padding:3px 8px}
  .kode-memory-page .kode-memory-search-bar .kode-memory-search-input-wrap{flex-basis:100%}
  .kode-memory-page .kode-memory-search-bar select{flex:1}
  .kode-memory-orbit:not([data-expanded]){height:clamp(410px,100dvh - 251px,760px)}
}
@media(prefers-contrast:more){
  .kode-audit-select-bar,.kode-digest-trigger,.kode-digest-choices,.kode-digest-select,.kode-digest-capsule,.kode-audit-filter,.kode-memory-tools{border:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,color-mix(in srgb,var(--dsw-alias-label-primary) 46%,var(--dsw-alias-bg-base))));box-shadow:none}
  .kode-host-memory-children .kode-digest-group,.kode-host-memory-children .kode-digest-language,.kode-host-memory-children+.kode-memory-approval-row{border-top:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border))}
  :is(.kode-digest-row-copy .kode-config-note,.kode-audit-summary,.kode-audit-count,.kode-audit-details,.kode-memory-neighbors-empty){color:var(--dsw-alias-label-secondary)}
}
`
    document.head.append(memoryGraphStyle)
    ctx.effect(() => () => memoryGraphStyle.remove(), 'kode.memory-graph-styles')
