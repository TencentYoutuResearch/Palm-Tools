;(() => {
  const style = document.createElement('style')
  style.textContent = `
.kode-settings-main.kode-activity-main{padding:0;overflow:hidden;scrollbar-gutter:auto}
.kode-activity-viewport{position:relative;display:flex;flex-direction:column;width:100%;height:100%;min-height:0;overflow:hidden;container-type:inline-size;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary)}
.kode-activity-scroll{flex:1 1 auto;min-height:0;overflow-y:auto;scrollbar-gutter:stable;box-sizing:border-box;padding:24px clamp(16px,4vw,48px) 32px}
.kode-activity-scroll[data-drawer-open=true]{pointer-events:none}
.kode-activity-page{box-sizing:border-box;width:100%;max-width:1140px;margin:0 auto;padding:0;color:var(--dsw-alias-label-primary)}
.kode-activity-head{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px;padding-bottom:12px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-title{display:flex;align-items:center;gap:12px;min-width:0}
.kode-activity-title-icon{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:none;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 12%,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-title h1{margin:0;font-size:16px;line-height:24px;font-weight:650;letter-spacing:0}
.kode-activity-title p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-activity-tools{display:flex;align-items:center;gap:8px;flex:none;margin-inline-start:auto}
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
.kode-activity-grid .kode-memory-card-head{display:flex;align-items:center;justify-content:flex-start;gap:4px 7px;flex-wrap:wrap;min-width:0;padding:0;border-bottom:0;font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.kode-activity-grid .kode-memory-scope{display:inline-flex;align-items:center;gap:5px;min-width:0;padding:1px 6px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:5px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:16px}
.kode-activity-grid .kode-memory-scope>span:last-child{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.kode-activity-grid .kode-memory-kind-pill,.kode-activity-grid .kode-memory-health-pill{display:inline-flex;align-items:center;min-height:18px;padding:1px 6px;border:1px solid transparent;border-radius:5px;font-size:11px;line-height:16px;font-weight:650;white-space:nowrap;flex:none}
.kode-activity-grid .kode-memory-meta{margin-inline-start:auto;flex:none;font-size:11.5px;color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums;white-space:nowrap}
.kode-activity-grid .kode-memory-title{display:block;margin:0;font-size:14px;font-weight:650;line-height:1.42;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-activity-grid .kode-memory-body{box-sizing:border-box;margin:0;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12.8px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:none;overflow:visible}
.kode-activity-grid .kode-activity-body-block{white-space:normal;max-height:none;overflow:visible}
.kode-activity-grid .kode-activity-body-text{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-grid .kode-activity-body-text+.kode-activity-body-text,.kode-activity-grid .kode-activity-body-text+.kode-activity-inline-steps,.kode-activity-grid .kode-activity-inline-steps+.kode-activity-body-text{margin-top:7px}
.kode-activity-grid .kode-activity-inline-steps{margin:0;padding-inline-start:18px;display:flex;flex-direction:column;gap:3px;font-size:12.5px;line-height:1.5;color:var(--dsw-alias-label-primary)}
.kode-activity-grid .kode-memory-rationale{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-grid .kode-memory-rationale strong{color:var(--dsw-alias-label-primary);font-weight:600}
.kode-activity-grid .kode-memory-card-footer{display:flex;align-items:center;justify-content:space-between;gap:8px 10px;flex-wrap:wrap;padding:2px 0 0;border-top:0;margin-top:auto}
.kode-activity-grid .kode-memory-tags{display:flex;align-items:center;gap:5px;flex-wrap:wrap;min-width:0}
.kode-activity-grid .kode-memory-tag{padding:1px 8px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:999px;background:transparent;color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:500;line-height:16px}
.kode-activity-grid .kode-memory-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-inline-start:auto;padding-top:0}
.kode-activity-grid .kode-memory-actions button,.kode-activity-drawer .kode-activity-drawer-actions button,.kode-activity-drawer .kode-activity-detail-actions button,.kode-activity-drawer .kode-activity-wecom-foot-actions button,.kode-activity-detail-close{box-sizing:border-box;height:28px;min-height:28px;padding-block:0;line-height:18px}
.kode-activity-action-blue.kode-activity-action-blue{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 50%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 12%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-action-blue.kode-activity-action-blue:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 18%,transparent)}
.kode-activity-body-block .kode-inbox-text{display:block;margin:0;padding:0;border:0;background:transparent;color:inherit;font-size:inherit;line-height:inherit;-webkit-line-clamp:unset;line-clamp:unset;overflow:visible;max-height:none;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-body-block .kode-inbox-text>strong{display:block;color:var(--dsw-alias-label-primary);font-size:12.8px;line-height:1.45}
.kode-activity-body-block .kode-inbox-text p{margin:4px 0 0}
.kode-activity-body-block .kode-inbox-text ul{margin:4px 0 0;padding-inline-start:18px}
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
.kode-activity-badge{display:inline-flex;align-items:center;justify-content:center;min-width:18px;height:18px;padding:0 5px;border-radius:999px;font-size:10.5px;font-weight:700;line-height:18px}
.kode-activity-badge.is-warning{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 24%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232);border:1px solid color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 48%,transparent)}
.kode-activity-badge.is-danger{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 24%,transparent);color:var(--dsw-alias-state-error-primary,#e06c75);border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 48%,transparent)}
.kode-activity-pill{display:inline-flex;align-items:center;min-height:20px;padding:1px 7px;border-radius:9px;font-size:10.5px;font-weight:700;line-height:18px;white-space:nowrap}
.kode-activity-pill.is-amber{background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 16%,transparent);color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-pill.is-blue{background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3d6ff5) 16%,transparent);color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-pill.is-violet{background:color-mix(in srgb,#a970ff 16%,transparent);color:#b98aff}
.kode-activity-pill.is-neutral{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.kode-activity-pill.is-green{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#22c55e) 16%,transparent);color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-pill.is-rose{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 16%,transparent);color:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-drawer-layer{position:absolute;inset:0;z-index:40;display:flex;justify-content:flex-end;pointer-events:none}
.kode-activity-scrim{position:absolute;inset:0;z-index:0;background:rgba(0,0,0,.48);pointer-events:auto}
.kode-activity-drawer{position:relative;z-index:1;box-sizing:border-box;width:min(600px,100%);max-width:100%;height:100%;min-height:0;display:flex;flex-direction:column;pointer-events:auto;background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-module-platform,#111612));color:var(--dsw-alias-label-primary);border-left:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));box-shadow:-18px 0 44px rgba(0,0,0,.36);animation:kode-activity-drawer-in 180ms cubic-bezier(.2,0,0,1)}
@keyframes kode-activity-drawer-in{from{opacity:.65;transform:translateX(18px)}to{opacity:1;transform:translateX(0)}}
.kode-activity-drawer-head{flex:none;display:flex;align-items:flex-start;justify-content:space-between;gap:12px;padding:20px 22px 16px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-drawer-copy{min-width:0;flex:1 1 auto}
.kode-activity-drawer-eyebrow{font-size:11px;font-weight:650;letter-spacing:0;line-height:16px;color:var(--dsw-alias-label-secondary)}
.kode-activity-drawer-title{margin:4px 0 0;font-size:20px;line-height:1.3;font-weight:700;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-activity-drawer-meta{margin:5px 0 0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-drawer-actions{display:inline-flex;align-items:center;gap:8px;flex:none}
.kode-activity-drawer-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;display:flex;flex-direction:column;gap:16px;padding:18px 22px 24px;box-sizing:border-box}
.kode-activity-drawer-foot{flex:none;display:flex;align-items:center;justify-content:space-between;gap:8px 12px;flex-wrap:wrap;padding:14px 22px 16px;border-top:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));background:var(--dsw-alias-bg-layer-2,var(--dsw-alias-bg-module-platform,#111612))}
.kode-activity-task-body{display:flex;flex-direction:column;gap:16px;min-width:0}
.kode-activity-detail-actions{display:inline-flex;align-items:center;justify-content:flex-end;gap:8px;flex-wrap:wrap;margin-inline-start:auto}
.kode-activity-detail-foot-note{font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.kode-activity-detail-section{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-detail-section>h3{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}
.kode-activity-detail-summary{margin:0;font-size:12.8px;line-height:1.6;font-weight:500;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-detail-support{margin:0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-detail-support strong{color:var(--dsw-alias-label-primary);font-weight:600}
.kode-activity-detail-context{box-sizing:border-box;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:none;overflow:visible}
.kode-activity-detail-steps{box-sizing:border-box;margin:0;padding:9px 10px 9px 28px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);max-height:none;overflow:visible}
.kode-activity-detail-block{font-size:12.5px;line-height:1.6}
.kode-activity-wecom-body{display:flex;flex-direction:column;gap:14px;min-width:0}
.kode-activity-detail-close{display:inline-flex;align-items:center;justify-content:center;flex:none;width:28px;height:28px;padding:0;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary);cursor:pointer}
.kode-activity-detail-close:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.kode-activity-wecom-banner{display:flex;flex-direction:column;gap:3px;margin:0;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-left-width:3px;border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12px;line-height:1.5}
.kode-activity-wecom-banner strong{font-size:12.5px;font-weight:650}
.kode-activity-wecom-banner span{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-banner.is-warning{border-left-color:var(--dsw-alias-state-warning-primary,#f0b232);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 7%,var(--dsw-alias-bg-module-platform))}
.kode-activity-wecom-banner.is-info{border-left-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-wecom-banner.is-success{border-left-color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-wecom-banner.is-neutral{border-left-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l))}
.kode-activity-wecom-banner.is-error{border-left-color:var(--dsw-alias-state-error-primary,#e06c75);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 7%,var(--dsw-alias-bg-module-platform))}
.kode-activity-wecom-section{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-wecom-section>h3{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}
.kode-activity-wecom-summary{margin:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-wecom-summary.is-detail{padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform)}
.kode-activity-wecom-support{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-steps{margin:0;padding-inline-start:18px;display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-note-text{margin:0;font-size:11.5px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-wecom-context{box-sizing:border-box;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);font-size:12.5px;line-height:1.6;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:none;overflow:visible}
.kode-activity-wecom-textarea{box-sizing:border-box;width:100%;min-height:132px;max-height:320px;resize:vertical;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.kode-activity-wecom-textarea:disabled{opacity:.72;cursor:not-allowed}
.kode-activity-wecom-textarea:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-activity-wecom-draft-foot{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary)}
.kode-activity-wecom-draft-count{font-variant-numeric:tabular-nums}
.kode-activity-wecom-save-state{font-weight:600;color:var(--dsw-alias-label-secondary)}
.kode-activity-wecom-save-state.is-error{color:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-wecom-save-state.is-dirty{color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-wecom-error{padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 34%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.kode-activity-wecom-foot-note{flex:1 1 240px;min-width:0;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.kode-activity-wecom-foot-actions{display:inline-flex;align-items:center;flex-wrap:wrap;gap:8px;margin-inline-start:auto}
.kode-activity-wecom-foot-spacer{flex:1 1 auto}
.kode-activity-page :is(button,[role=button],textarea,input,select):focus-visible,.kode-activity-drawer :is(button,[role=button],textarea,input,select):focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
@container (max-width:720px){.kode-activity-grid{grid-template-columns:minmax(0,1fr)}.kode-activity-drawer{width:100%;max-width:100%}}
@media(max-width:720px){.kode-activity-scroll{padding:16px 14px 32px}.kode-activity-head{flex-direction:column;align-items:flex-start}.kode-activity-tools{width:100%;justify-content:flex-end}.kode-activity-grid{grid-template-columns:minmax(0,1fr)}.kode-activity-drawer{width:100%;max-width:100%}.kode-activity-drawer-head{padding:16px 16px 12px}.kode-activity-drawer-body{padding:14px 16px 20px}.kode-activity-drawer-foot{padding:12px 16px 14px}.kode-activity-wecom-foot-note{flex-basis:100%}.kode-activity-wecom-foot-actions{width:100%;margin-inline-start:0;justify-content:flex-end}.kode-activity-drawer-actions{flex-wrap:wrap;justify-content:flex-end}}
@media(prefers-reduced-motion:reduce){.kode-activity-page *,.kode-activity-drawer,.kode-activity-scrim{animation:none!important;transition:none!important}}
`
  document.head.append(style)
  ctx.effect(() => () => style.remove(), 'kode.activity-styles')
})()
