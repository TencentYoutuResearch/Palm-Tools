;(() => {
  const style = document.createElement('style')
  style.textContent = `
.kode-unified-grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fit,minmax(min(100%,380px),1fr));align-items:start;margin-top:12px}
.kode-unified-card{display:grid;gap:9px;padding:14px;min-width:0;overflow-wrap:anywhere;border:1px solid color-mix(in srgb,currentColor 14%,transparent);border-inline-start:3px solid var(--bar);border-radius:12px;background:color-mix(in srgb,currentColor 4%,transparent);font-size:13px}
.kode-unified-card header,.kode-unified-card footer{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.kode-unified-card header{justify-content:space-between;color:var(--bar);font-size:12px}
.kode-unified-card p{margin:0;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;opacity:.8}
.kode-unified-detail{position:fixed;inset:0 0 0 auto;width:min(440px,95vw);box-sizing:border-box;overflow:auto;padding:22px;background:var(--kode-modal-panel,rgba(250,252,255,.84));backdrop-filter:blur(28px) saturate(185%);-webkit-backdrop-filter:blur(28px) saturate(185%);border-left:1px solid var(--kode-float-border,rgba(15,23,42,.12));z-index:110;box-shadow:-18px 0 44px rgba(15,23,42,.18),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.94))}
body[data-ds-dark-theme] .kode-unified-detail{background:var(--kode-modal-panel,rgba(18,22,34,.80));border-left-color:var(--kode-float-border,rgba(255,255,255,.16));box-shadow:-18px 0 44px rgba(0,0,0,.44),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.22))}
body[data-kode-scene-motion] .kode-unified-detail{background:var(--kode-modal-panel-motion,rgba(250,252,255,.94));backdrop-filter:none;-webkit-backdrop-filter:none}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-unified-detail{background:var(--kode-modal-panel-motion,rgba(18,22,34,.92))}
.kode-unified-detail pre{white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-collab-pill{display:inline-flex;align-items:center;height:18px;padding:0 6px;border-radius:6px;background:color-mix(in srgb,var(--bar) 16%,transparent);color:var(--bar);font-size:10.5px;font-weight:600;white-space:nowrap}
.kode-unified-card header .kode-activity-collab-pill{margin-inline-end:auto}
.kode-activity-collab-detail{display:grid;gap:12px;margin:12px 0}
.kode-activity-collab-detail section{padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:10px}
.kode-activity-collab-detail h4{margin:0 0 4px;font-size:11.5px;font-weight:650;color:var(--bar)}
.kode-activity-collab-detail p{margin:0;display:block;white-space:pre-wrap;overflow-wrap:anywhere;font-size:12px}
.kode-partner-pa-wrap{position:relative;display:inline-flex;min-width:0}
.kode-activity-collab-filter{display:flex;gap:6px;flex-wrap:wrap}
.kode-activity-collab-filter button{border-radius:999px}
.kode-activity-collab-filter button[aria-pressed=true]{background:var(--dsw-alias-state-business-primary,#3d6ff5);color:white}
.kode-partner-pa-pill{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-module-platform));color:var(--dsw-alias-label-secondary);font-size:11.5px;font-weight:600;font-variant-numeric:tabular-nums;cursor:pointer;white-space:nowrap}
.kode-partner-pa-pill[data-tone=active]{color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-partner-pa-pill[data-tone=returned]{color:var(--pa-dot-amber,#d97706)}
.kode-partner-pa-popover{position:absolute;top:calc(100% + 6px);inset-inline-end:0;z-index:90;box-sizing:border-box;width:340px;height:280px;overflow:auto;padding:10px;border:1px solid var(--kode-float-border,var(--dsw-alias-border-l2,var(--dsw-alias-border-l)));border-radius:var(--kode-float-radius-card,16px);background:var(--kode-modal-panel,rgba(250,252,255,.84));backdrop-filter:blur(26px) saturate(185%);-webkit-backdrop-filter:blur(26px) saturate(185%);box-shadow:var(--kode-float-card-shadow,0 14px 36px rgba(15,23,42,.14))}
body[data-ds-dark-theme] .kode-partner-pa-popover{background:var(--kode-modal-panel,rgba(18,22,34,.80));border-color:var(--kode-float-border,rgba(255,255,255,.16))}
body[data-kode-scene-motion] .kode-partner-pa-popover{background:var(--kode-modal-panel-motion,rgba(250,252,255,.94));backdrop-filter:none;-webkit-backdrop-filter:none}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-partner-pa-popover{background:var(--kode-modal-panel-motion,rgba(18,22,34,.92))}
.kode-partner-pa-popover-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 6px 6px;font-size:12px}
.kode-partner-pa-popover-head button{border:0;background:transparent;color:inherit;font-size:16px;cursor:pointer}
.kode-bot-pa-collab .kode-pa-collab-row{cursor:default}

.kode-settings-main.kode-activity-main{padding:0;overflow:hidden;scrollbar-gutter:auto}
.kode-activity-viewport{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;overflow:hidden;container-type:inline-size;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.kode-activity-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable;box-sizing:border-box;padding:24px clamp(16px,4vw,48px) 32px}
.kode-activity-scroll[data-drawer-open=true]{pointer-events:none}
.kode-activity-page{box-sizing:border-box;width:100%;max-width:1140px;margin:0 auto;padding:0;color:var(--dsw-alias-label-primary)}
.kode-activity-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:0;padding-bottom:12px;border-bottom:0}
.kode-activity-title{display:flex;align-items:center;gap:12px;min-width:0}
.kode-activity-title-icon{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:none;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 12%,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-title h1{margin:0;font-size:16px;line-height:24px;font-weight:650;letter-spacing:0}
.kode-activity-title p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-activity-tools{display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:none;margin-inline-start:auto}
.kode-activity-tool-btn.is-confirming{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 55%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-tabs{display:flex;align-items:flex-end;gap:18px;margin:0 0 16px;padding:0;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-tab{box-sizing:border-box;position:relative;display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 2px;border:0;border-bottom:2px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;white-space:nowrap}
.kode-activity-tab:hover{color:var(--dsw-alias-label-primary)}
.kode-activity-tab.is-active{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-label-primary)}
.kode-activity-tab-count{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary);font-size:10.5px;font-weight:700;font-variant-numeric:tabular-nums}
.kode-activity-tab.is-active .kode-activity-tab-count{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 20%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-panel{min-height:120px}
.kode-activity-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start;margin:0;padding:0;list-style:none}
.kode-activity-page .kode-activity-grid>.kode-memory-card{box-sizing:border-box;position:relative;display:flex;flex-direction:column;align-items:stretch;gap:9px;min-width:0;padding:13px 15px 12px 17px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:12px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-module-platform));box-shadow:none;overflow:visible;cursor:pointer;transition:border-color 140ms ease,background-color 140ms ease}
.kode-activity-page .kode-activity-grid>.kode-memory-card:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 20%,var(--dsw-alias-border-l2,var(--dsw-alias-border-l)))}
.kode-activity-page .kode-activity-grid>.kode-memory-card::before{content:"";position:absolute;left:0;top:10px;bottom:10px;width:3px;border-radius:0 3px 3px 0;background:var(--dsw-alias-state-business-primary,#3d6ff5);pointer-events:none}
.kode-activity-page .kode-activity-grid>.kode-memory-card[data-kind=invariant]::before{background:var(--kode-mem-purple)}
.kode-activity-page .kode-activity-grid>.kode-memory-card[data-kind=recipe]::before{background:var(--kode-mem-cyan)}
.kode-activity-page .kode-activity-grid>.kode-memory-card[data-kind=dead_end]::before{background:var(--kode-mem-rose)}
.kode-activity-page .kode-activity-grid>.kode-memory-card[data-kind=preference]::before{background:var(--kode-mem-blue)}
.kode-activity-page .kode-activity-grid>.kode-memory-card[data-kind=gotcha]::before{background:var(--kode-mem-amber)}
.kode-activity-page .kode-activity-grid>.kode-memory-card:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
.kode-activity-page .kode-activity-session-item.is-blocking{border-color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 40%,var(--dsw-alias-border-l2,var(--dsw-alias-border-l)))}
.kode-activity-page .kode-activity-session-item.is-blocking::before{background:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-page .kode-activity-plugin-card[data-plugin-status=needs-review]{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 42%,var(--dsw-alias-border-l2,var(--dsw-alias-border-l)))}
.kode-activity-page .kode-activity-plugin-card[data-plugin-status=needs-review]::before{background:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-page .kode-activity-plugin-card[data-plugin-status=expired]{border-color:var(--dsw-alias-border-l2,var(--dsw-alias-border-l));background:color-mix(in srgb,var(--dsw-alias-label-tertiary) 4%,var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-module-platform)))}
.kode-activity-page .kode-activity-plugin-card[data-plugin-status=expired]::before{background:var(--dsw-alias-label-tertiary)}
.kode-activity-section-heading{display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;margin:0 0 10px}
.kode-activity-section-heading.is-blocking{color:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 28%,var(--dsw-alias-label-primary))}
.kode-activity-section-heading.async{margin-top:0}
.kode-activity-section-heading.async.has-divider{margin-top:20px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-section-heading h2{margin:0;font-size:13px;line-height:20px;font-weight:650;color:inherit}
.kode-activity-section-icon{display:inline-flex;align-items:center;color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-section-count{display:inline-flex;align-items:center;min-height:18px;padding:1px 6px;border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 14%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232);font-size:10.5px;font-weight:700;white-space:nowrap}
.kode-activity-section-count.is-neutral{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.kode-activity-section-desc{min-width:0;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:1.45;overflow-wrap:anywhere}
.kode-activity-grid .kode-memory-card-head{display:flex;align-items:center;justify-content:flex-start;gap:4px 7px;flex-wrap:wrap;min-width:0;padding:0;border-bottom:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kode-activity-grid .kode-memory-scope{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;padding:1px 6px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:5px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.kode-activity-grid .kode-memory-scope>span:last-child{min-width:0;overflow-wrap:anywhere}
.kode-activity-plugin-mark{display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:none}
.kode-activity-grid .kode-memory-kind-pill,.kode-activity-grid .kode-memory-health-pill{display:inline-flex;align-items:center;min-height:18px;padding:1px 6px;border:1px solid transparent;border-radius:5px;font-size:11px;line-height:16px;font-weight:650;white-space:nowrap;flex:none}
.kode-activity-grid .kode-activity-pill,.kode-activity-drawer-eyebrow .kode-activity-pill{display:inline-flex;align-items:center;min-height:18px;padding:1px 6px;border:1px solid transparent;border-radius:5px;font-size:10.5px;line-height:16px;font-weight:700;white-space:nowrap;flex:none}
.kode-activity-grid .kode-memory-meta{margin-inline-start:auto;flex:none;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-activity-blocking-pill{display:inline-flex;align-items:center;gap:4px;min-height:18px;padding:1px 6px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 40%,transparent);border-radius:5px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 14%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232);font-size:10.5px;line-height:16px;font-weight:700;white-space:nowrap;flex:none}
.kode-activity-grid .kode-memory-title{display:block;margin:0;font-size:14px;font-weight:650;line-height:1.42;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-activity-grid .kode-activity-plugin-card-meta{margin:0;font-size:11.5px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-grid .kode-memory-body{box-sizing:border-box;margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12.8px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:none;overflow:visible}
.kode-activity-grid .kode-activity-body-block{white-space:normal;max-height:none;overflow:visible}
.kode-activity-grid .kode-activity-plugin-body{display:flex;flex-direction:column;gap:7px}
.kode-activity-grid .kode-activity-body-text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-field-label{color:var(--dsw-alias-label-secondary);font-weight:650}
.kode-activity-plugin-draft-preview{display:block;padding-top:7px;border-top:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-plugin-draft-preview:first-child{padding-top:0;border-top:0}
.kode-activity-grid .kode-activity-inline-steps{margin:0;padding-inline-start:18px;display:flex;flex-direction:column;gap:3px;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.kode-activity-grid .kode-memory-rationale{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-grid .kode-memory-rationale strong{color:var(--dsw-alias-label-primary);font-weight:600}
.kode-activity-grid .kode-memory-card-footer{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:2px 0 0;border-top:0;margin-top:auto}
.kode-activity-grid .kode-memory-tags{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.kode-activity-grid .kode-memory-tag{padding:1px 8px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:500;line-height:16px}
.kode-activity-grid .kode-memory-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-inline-start:auto;padding-top:0}
.kode-activity-grid .kode-memory-actions button,.kode-activity-drawer .kode-activity-drawer-actions button,.kode-activity-drawer .kode-activity-detail-actions button,.kode-activity-drawer .kode-activity-draft-foot button,.kode-activity-detail-close{box-sizing:border-box;height:28px;min-height:28px;padding-block:0;line-height:18px}
.kode-activity-action-blue.kode-activity-action-blue{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 12%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-action-blue.kode-activity-action-blue:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,transparent)}
.kode-activity-action-blue svg{flex:none}
.kode-activity-body-block .kode-inbox-text{display:block;margin:0;padding:0;border:0;background:transparent;color:inherit;font-size:inherit;line-height:inherit;-webkit-line-clamp:unset;line-clamp:unset;overflow:visible;max-height:none;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-body-block .kode-inbox-text>strong{display:block;color:var(--dsw-alias-label-primary);font-size:12.8px;line-height:1.45}
.kode-activity-overflow-note{margin:7px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:1.45}
.kode-activity-notice,.kode-activity-plugin-banner{display:flex;flex-direction:column;gap:3px;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-left-width:3px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.kode-activity-notice strong,.kode-activity-plugin-banner strong{font-weight:650}
.kode-activity-notice span,.kode-activity-plugin-banner span{color:var(--dsw-alias-label-secondary)}
.kode-activity-notice.is-amber,.kode-activity-plugin-banner.is-amber{border-left-color:var(--dsw-alias-state-warning-primary,#f0b232);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 7%,var(--dsw-alias-bg-module-platform))}
.kode-activity-notice.is-rose,.kode-activity-plugin-banner.is-rose{border-left-color:var(--dsw-alias-state-error-primary,#e06c75);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 8%,var(--dsw-alias-bg-module-platform))}
.kode-activity-notice.is-blue,.kode-activity-plugin-banner.is-blue{border-left-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-notice.is-green,.kode-activity-plugin-banner.is-green{border-left-color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-card-error{margin:0;padding:6px 8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 32%,transparent);border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.kode-activity-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:260px;padding:36px 20px;text-align:center}
.kode-activity-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;margin-bottom:10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:12px;background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-empty strong{font-size:13.5px;font-weight:650}
.kode-activity-empty p{max-width:360px;margin:5px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.kode-activity-skeleton{display:flex;flex-direction:column;gap:12px}
.kode-activity-skeleton-card{min-height:132px;gap:10px;cursor:default}
.kode-activity-skeleton .kode-activity-grid{width:100%}
.kode-activity-banner,.kode-activity-error{display:flex;align-items:center;gap:8px;margin-bottom:12px;padding:9px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 30%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.45}
.kode-activity-banner>span,.kode-activity-error>div{min-width:0;flex:1;overflow-wrap:anywhere}
.kode-activity-error>div strong{display:block}
.kode-activity-error>div p{margin:3px 0 0;color:var(--dsw-alias-label-secondary)}
.kode-activity-banner>svg,.kode-activity-error>svg{flex:none;color:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-badge{display:inline-flex;align-items:center;justify-content:center;min-width:14px;height:16px;padding:0 2px;border-radius:999px;font-size:11px;font-weight:600;line-height:16px;font-variant-numeric:tabular-nums}
.kode-activity-badge.is-warning{background:transparent;color:var(--dsw-alias-label-secondary);border:0}
.kode-activity-pill{display:inline-flex;align-items:center;min-height:20px;padding:1px 7px;border-radius:9px;font-size:10.5px;font-weight:700;line-height:18px;white-space:nowrap}
.kode-activity-pill.is-amber{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 16%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-pill.is-blue{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 16%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-pill.is-violet{background:color-mix(in srgb,#a970ff 16%,transparent);color:#b98aff}
.kode-activity-pill.is-cyan{background:color-mix(in srgb,#22b8cf 16%,transparent);color:#37c7d8}
.kode-activity-pill.is-neutral{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.kode-activity-pill.is-green{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 16%,transparent);color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-pill.is-rose{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 16%,transparent);color:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-processed-intro{display:flex;align-items:center;justify-content:space-between;gap:10px 16px;flex-wrap:wrap;padding:9px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:9px;background:var(--dsw-alias-bg-module-platform)}
.kode-activity-processed-intro-main{display:flex;align-items:center;gap:8px 12px;flex-wrap:wrap;min-width:0}
.kode-activity-processed-intro-main strong{font-size:12px;font-weight:650;color:var(--dsw-alias-label-primary)}
.kode-activity-processed-intro-main span,.kode-activity-processed-intro-note{color:var(--dsw-alias-label-secondary);font-size:11.5px}
.kode-activity-processed-intro-note{white-space:nowrap}
.kode-activity-processed-list{list-style:none;margin:12px 0 0;padding:0;display:flex;flex-direction:column;gap:8px}
.kode-activity-processed-row{display:flex;align-items:center;justify-content:space-between;gap:12px 16px;padding:11px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:10px;background:var(--dsw-alias-bg-module-platform);transition:border-color 140ms ease,background-color 140ms ease}
.kode-activity-processed-row:hover{border-color:color-mix(in srgb,var(--dsw-alias-label-primary) 18%,var(--dsw-alias-border-l2,var(--dsw-alias-border-l)));background:var(--dsw-alias-interactive-bg-hover)}
.kode-activity-processed-main{display:flex;align-items:flex-start;gap:11px;min-width:0;flex:1 1 460px}
.kode-activity-processed-main>.kode-activity-pill{margin-top:2px}
.kode-activity-processed-copy{min-width:0;display:flex;flex-direction:column;gap:3px}
.kode-activity-processed-title{color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.45;font-weight:650;overflow-wrap:anywhere}
.kode-activity-processed-meta{display:flex;align-items:center;gap:6px;flex-wrap:wrap;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.kode-activity-processed-source{color:var(--dsw-alias-label-tertiary);font-weight:600}
.kode-activity-processed-dot{color:var(--dsw-alias-label-tertiary);user-select:none}
.kode-activity-processed-side{display:flex;align-items:center;gap:10px;flex:none;margin-inline-start:auto}
.kode-activity-processed-time{color:var(--dsw-alias-label-tertiary);font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-activity-processed-foot{display:flex;align-items:center;justify-content:center;gap:10px;flex-wrap:wrap;margin-top:14px}
.kode-activity-processed-count{color:var(--dsw-alias-label-tertiary);font-size:11.5px;font-variant-numeric:tabular-nums}
.kode-activity-processed-note{margin:12px 0 0;color:var(--dsw-alias-label-tertiary);font-size:11.5px;line-height:1.55;text-align:center}
.kode-activity-drawer-layer{position:absolute;inset:0;z-index:40;display:flex;justify-content:flex-end;pointer-events:none}
.kode-activity-scrim{position:absolute;inset:0;z-index:0;background:var(--kode-modal-mask,rgba(15,23,42,.28));backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);pointer-events:auto}
body[data-ds-dark-theme] .kode-activity-scrim{background:var(--kode-modal-mask,rgba(4,8,18,.52))}
body[data-kode-scene-motion] .kode-activity-scrim{backdrop-filter:none;-webkit-backdrop-filter:none}
.kode-activity-drawer{position:relative;z-index:1;box-sizing:border-box;width:min(600px,100%);max-width:100%;height:100%;min-height:0;display:flex;flex-direction:column;pointer-events:auto;background:var(--kode-modal-panel,rgba(250,252,255,.84));backdrop-filter:blur(28px) saturate(185%);-webkit-backdrop-filter:blur(28px) saturate(185%);color:var(--dsw-alias-label-primary);border-left:1px solid var(--kode-float-border,rgba(15,23,42,.12));box-shadow:-18px 0 44px rgba(15,23,42,.18),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.94));animation:kode-activity-drawer-in 180ms cubic-bezier(.2,0,0,1)}
body[data-ds-dark-theme] .kode-activity-drawer{background:var(--kode-modal-panel,rgba(18,22,34,.80));border-left-color:var(--kode-float-border,rgba(255,255,255,.16));box-shadow:-18px 0 44px rgba(0,0,0,.44),var(--kode-float-highlight,inset 0 1px 0 rgba(255,255,255,.22))}
body[data-kode-scene-motion] .kode-activity-drawer{background:var(--kode-modal-panel-motion,rgba(250,252,255,.94));backdrop-filter:none;-webkit-backdrop-filter:none}
body[data-ds-dark-theme][data-kode-scene-motion] .kode-activity-drawer{background:var(--kode-modal-panel-motion,rgba(18,22,34,.92))}
@keyframes kode-activity-drawer-in{from{opacity:.65;transform:translateX(18px)}to{opacity:1;transform:translateX(0)}}
.kode-activity-drawer-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 22px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-drawer-copy{min-width:0;flex:1 1 auto}
.kode-activity-drawer-eyebrow{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11px;font-weight:650;letter-spacing:0;line-height:16px;color:var(--dsw-alias-label-secondary)}
.kode-activity-drawer-title{margin:4px 0 0;font-size:20px;line-height:1.3;font-weight:700;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-activity-drawer-meta{margin:5px 0 0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-drawer-actions{display:inline-flex;align-items:center;gap:8px;flex:none}
.kode-activity-drawer-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;display:flex;flex-direction:column;gap:16px;padding:18px 22px 24px;box-sizing:border-box}
.kode-activity-drawer-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:14px 22px 16px;border-top:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));background:var(--kode-modal-rail,rgba(232,238,248,.52))}
body[data-ds-dark-theme] .kode-activity-drawer-foot{background:var(--kode-modal-rail,rgba(10,13,22,.46))}
.kode-activity-task-body,.kode-activity-plugin-drawer-body{display:flex;flex-direction:column;gap:16px;min-width:0}
.kode-activity-detail-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-inline-start:auto}
.kode-activity-detail-foot-note{flex:1 1 240px;min-width:0;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.kode-activity-detail-section{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-detail-section>h3,.kode-activity-draft-block>h3{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}
.kode-activity-detail-summary{margin:0;font-size:12.8px;line-height:1.6;font-weight:500;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-detail-support{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-detail-support strong{color:var(--dsw-alias-label-primary);font-weight:600}
.kode-activity-detail-context{box-sizing:border-box;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:none;overflow:visible}
.kode-activity-detail-steps{box-sizing:border-box;margin:0;padding:9px 10px 9px 28px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);max-height:none;overflow:visible}
.kode-activity-detail-block{font-size:12.5px;line-height:1.6}
.kode-activity-draft-block{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-textarea{box-sizing:border-box;width:100%;min-height:132px;max-height:320px;resize:vertical;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.kode-activity-textarea:disabled{opacity:.72;cursor:not-allowed}
.kode-activity-textarea:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-activity-draft-foot{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary)}
.kode-activity-draft-count{font-variant-numeric:tabular-nums}
.kode-activity-note-text{margin:0;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-detail-close{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;padding:0;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-activity-detail-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-activity-page :is(button,[role=button],textarea,input,select):focus-visible,.kode-activity-drawer :is(button,[role=button],textarea,input,select):focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
@container (max-width:720px){.kode-activity-grid{grid-template-columns:minmax(0,1fr)}.kode-activity-drawer{width:100%;max-width:100%}}
@media(max-width:720px){.kode-activity-scroll{padding:16px 14px 32px}.kode-activity-head{flex-direction:column;align-items:flex-start}.kode-activity-tools{width:100%;justify-content:flex-end}.kode-activity-grid{grid-template-columns:minmax(0,1fr)}.kode-activity-drawer{width:100%;max-width:100%}.kode-activity-drawer-head{padding:16px 16px 12px}.kode-activity-drawer-body{padding:14px 16px 20px}.kode-activity-drawer-foot{padding:12px 16px 14px}.kode-activity-detail-foot-note{flex-basis:100%}.kode-activity-detail-actions{width:100%;margin-inline-start:0;justify-content:flex-end}.kode-activity-drawer-actions{flex-wrap:wrap;justify-content:flex-end}.kode-activity-processed-row{align-items:flex-start}.kode-activity-processed-side{width:100%;justify-content:space-between;margin-inline-start:0}}
@media(prefers-reduced-motion:reduce){.kode-activity-page *,.kode-activity-drawer,.kode-activity-scrim{animation:none!important;transition:none!important}}
@media(prefers-reduced-transparency:reduce){
  .kode-unified-detail,.kode-partner-pa-popover,.kode-activity-drawer{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-activity-scrim{backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-activity-drawer-foot{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base))}
}
@media(prefers-contrast:more){
  .kode-unified-detail,.kode-partner-pa-popover,.kode-activity-drawer{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base));background-image:none;backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-activity-scrim{backdrop-filter:none;-webkit-backdrop-filter:none}
  .kode-activity-drawer-foot{background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-base))}
  .kode-unified-detail,.kode-activity-drawer{border-inline-start:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border,color-mix(in srgb,var(--dsw-alias-label-primary) 46%,var(--dsw-alias-bg-base))))}
  .kode-activity-drawer-head,.kode-activity-tabs{border-bottom:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border))}
  .kode-activity-drawer-foot{border-top:1px solid var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border))}
  .kode-activity-page .kode-activity-grid>.kode-memory-card,.kode-activity-processed-row,.kode-activity-detail-close,.kode-activity-textarea{border-color:var(--kode-a11y-border,var(--dsw-alias-appearance-selected-border))}
  :is(.kode-activity-section-desc,.kode-activity-grid .kode-memory-meta,.kode-activity-grid .kode-memory-tag,.kode-activity-processed-source,.kode-activity-processed-time,.kode-activity-processed-count,.kode-activity-processed-note,.kode-activity-detail-foot-note,.kode-activity-draft-foot){color:var(--dsw-alias-label-secondary)}
  .kode-activity-badge.is-warning{color:var(--dsw-alias-label-primary)}
}
`
  document.head.append(style)
  ctx.effect(() => () => style.remove(), 'kode.activity-styles')
})()
