    // Keep graph styles scoped to the memory browser and its zoomed view.
    const memoryGraphStyle = document.createElement('style')
    memoryGraphStyle.textContent = `
.kode-memory-page .kode-audit .kode-memory-modes{flex-wrap:wrap;align-self:flex-start}
.kode-audit .kode-memory-search-bar{display:flex;flex-wrap:wrap;align-items:center}
.kode-audit .kode-memory-search-bar select{min-width:0;max-width:100%;flex:1}
.kode-audit summary,.kode-audit label{cursor:pointer}
.kode-audit details,.kode-audit-group{font-size:13px;line-height:1.6;overflow-wrap:anywhere}
.kode-audit-group{display:flex;flex-direction:column;gap:12px;padding:14px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-settings-card-fill)}
.kode-audit-group .kode-memory-card{display:flex;flex-direction:column;align-items:stretch;min-width:0;padding:12px;border-radius:8px;background:var(--dsw-alias-bg-base)}
.kode-audit-group .kode-memory-body{max-height:240px;overflow:auto;white-space:pre-wrap}
.kode-audit-group>.kode-memory-card-head>strong{color:var(--dsw-alias-state-business-primary,#5078df)}
.kode-settings-main .kode-settings-page.kode-memory-page{max-width:1140px}
.kode-memory-page .kode-memory-toolbar>.kode-settings-nav{margin:0;width:auto;flex:0 1 auto}
.kode-memory-page .kode-settings-layout{margin-top:14px}
.kode-memory-page .kode-memory-header-actions{margin-inline-start:auto}
.kode-memory-page .kode-settings-brand-meta{flex:1;min-width:0}
.kode-memory-page .kode-memory-modes{display:inline-flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-settings-card-fill)}
.kode-memory-modes button,.kode-memory-tools button,.kode-memory-inspector-heading button,.kode-memory-neighbors button{display:inline-flex;align-items:center;justify-content:center;gap:6px;margin:0;font:inherit;font-size:12.5px;border:0;border-radius:7px;color:var(--dsw-alias-label-secondary);background:transparent;cursor:pointer}
.kode-memory-modes button{min-height:30px;padding:4px 12px;white-space:nowrap}
.kode-memory-modes button[aria-pressed=true]{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);box-shadow:0 1px 4px #101c3514;font-weight:600}
.kode-memory-orbit button:focus-visible,.kode-memory-modes button:focus-visible,.kode-memory-sphere:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:-2px}
.kode-memory-git{min-width:0;margin-bottom:12px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-settings-card-fill);overflow-wrap:anywhere}
.kode-memory-git-row,.kode-memory-git-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}
.kode-memory-git-binding{flex:1 1 12em;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary);font-size:12px}
.kode-memory-git-options fieldset{display:grid;gap:8px;min-width:0;max-width:38rem;padding:0;margin:10px 0 0;border:0}
.kode-memory-git-options input[type=text]{display:block;box-sizing:border-box;width:100%;min-width:0;margin-top:4px;padding:7px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;background:var(--dsw-alias-bg-base);color:inherit;text-overflow:ellipsis}
.kode-memory-git-check{display:flex;align-items:center;gap:6px}
.kode-memory-git .kode-config-note{margin:4px 0}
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
.kode-memory-page .kode-memory-inspector .kode-memory-card{display:flex;flex-direction:column;align-items:stretch;padding:14px 0 16px;gap:10px;background:none;border:0;border-radius:0;box-shadow:none}
.kode-memory-page .kode-memory-inspector .kode-memory-card::before{display:none}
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
`
    document.head.append(memoryGraphStyle)
    ctx.effect(() => () => memoryGraphStyle.remove(), 'kode.memory-graph-styles')
