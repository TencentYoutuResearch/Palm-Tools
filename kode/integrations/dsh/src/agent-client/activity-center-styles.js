;(() => {
  const style = document.createElement('style')
  style.textContent = `
.kode-activity-page{box-sizing:border-box;width:100%;max-width:1140px;margin:0 auto;padding:22px 28px 48px;color:var(--dsw-alias-label-primary)}
.kode-activity-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px;padding-bottom:10px;border-bottom:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l))}
.kode-activity-title{display:flex;align-items:center;gap:12px;min-width:0}
.kode-activity-title-icon{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:none;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:10px;background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 12%,var(--dsw-alias-settings-card-fill));color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-title h1{margin:0;font-size:16px;line-height:24px;font-weight:650;letter-spacing:0}
.kode-activity-title p{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.kode-activity-tools{display:flex;align-items:center;gap:8px;flex:none;margin-inline-start:auto}
.kode-activity-panel{min-height:120px}
.kode-activity-grid{margin:0;padding:0;list-style:none}
.kode-activity-grid>.kode-memory-card,.kode-activity-grid>.kode-activity-kanban-card{cursor:pointer}
.kode-activity-grid>.kode-memory-card:focus-visible,.kode-activity-grid>.kode-activity-kanban-card:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
.kode-activity-grid>.kode-activity-kanban-card{box-shadow:none}
.kode-activity-kanban-card .kode-kanban-title{display:block;font-size:14px;font-weight:650;line-height:1.42;color:var(--dsw-alias-label-primary);overflow-wrap:anywhere}
.kode-activity-kanban-card .kode-kanban-desc{margin:0;padding:8px 10px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:12.8px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto;display:block;-webkit-line-clamp:unset}
.kode-activity-kanban-card .kode-kanban-support{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-kanban-card .kode-kanban-background{border-top:1px solid var(--dsw-alias-border-l3,var(--dsw-alias-border-l2));padding-top:7px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.kode-activity-kanban-card .kode-kanban-background>summary{cursor:pointer;font-weight:600;overflow-wrap:anywhere}
.kode-activity-kanban-card .kode-kanban-background-body{margin-top:6px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-kanban-card .kode-kanban-steps{margin:0;padding:8px 10px 8px 28px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:1.5;max-height:160px;overflow:auto}
.kode-activity-kanban-card .kode-inbox-note{box-sizing:border-box;width:100%;min-height:30px;padding:5px 9px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:7px;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font:inherit;font-size:12px}
.kode-activity-kanban-card .kode-inbox-note:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-activity-kanban-card .kode-inbox-draft{box-sizing:border-box;width:100%;min-height:68px;max-height:240px;resize:vertical;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.8px;line-height:1.55}
.kode-activity-kanban-card .kode-inbox-draft:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-activity-kanban-card .kode-inbox-text{padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.kode-activity-kanban-card .kode-inbox-text>strong{display:block;color:var(--dsw-alias-label-primary);font-size:12.8px;line-height:1.45}
.kode-activity-kanban-card .kode-inbox-text p{margin:4px 0 0}
.kode-activity-kanban-card .kode-inbox-text ul{margin:4px 0 0;padding-inline-start:18px}
.kode-activity-kanban-card .kode-agent-tag{padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));color:var(--dsw-alias-label-tertiary);font-size:11px}
.kode-activity-kanban-card .kode-memory-card-footer>.kode-field{flex:0 1 150px;min-width:110px;margin:0}
.kode-activity-kanban-card .kode-memory-card-footer .kode-field>span:first-child{display:none}
.kode-activity-card-error{margin:0;padding:6px 8px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 32%,transparent);border-radius:7px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:11.5px;line-height:1.45;overflow-wrap:anywhere}
.kode-activity-empty{display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:260px;padding:36px 20px;text-align:center}
.kode-activity-empty-icon{display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;margin-bottom:10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:12px;background:var(--dsw-alias-settings-card-fill);color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-empty strong{font-size:13.5px;font-weight:650}
.kode-activity-empty p{max-width:360px;margin:5px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.5}
.kode-activity-skeleton{display:flex;flex-direction:column;gap:12px}
.kode-activity-skeleton-card{min-height:132px;gap:10px;cursor:default}
.kode-activity-skeleton .kode-memory-grid{width:100%}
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
.kode-activity-task-dialog{--kode-dialog-min:520px;--kode-dialog-max:680px;width:min(680px,calc(100vw - 32px));max-height:min(780px,calc(100dvh - 48px))}
.kode-activity-task-dialog>:first-child{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.kode-activity-task-dialog>:first-child>:last-child:not(:first-child){min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding-bottom:2px}
.kode-activity-task-dialog>:last-child:not(:first-child){flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.kode-activity-task-body{display:flex;flex-direction:column;gap:14px;min-width:0}
.kode-activity-detail-head{min-width:0}
.kode-activity-detail-section{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-detail-section>h3{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}
.kode-activity-detail-context{padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto}
.kode-activity-detail-context .kode-inbox-text{padding:0;border:0;background:transparent;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:normal}
.kode-activity-detail-context .kode-inbox-text>strong{display:block;color:var(--dsw-alias-label-primary);font-size:12.5px}
.kode-activity-detail-context .kode-inbox-text p{margin:4px 0 0}
.kode-activity-detail-context .kode-inbox-text ul{margin:4px 0 0;padding-inline-start:18px}
.kode-activity-detail-steps{margin:0;padding:8px 10px 8px 28px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-base);font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);max-height:220px;overflow:auto}
.kode-activity-wecom-dialog{--kode-dialog-min:560px;--kode-dialog-max:640px;width:min(640px,calc(100vw - 32px));max-height:min(780px,calc(100dvh - 48px))}
.kode-activity-wecom-dialog>:first-child{display:flex;flex-direction:column;flex:1 1 auto;min-height:0}
.kode-activity-wecom-dialog>:first-child>:last-child:not(:first-child){min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;padding-bottom:2px}
.kode-activity-wecom-dialog>:last-child:not(:first-child){flex:none;display:flex;flex-wrap:wrap;align-items:center;gap:8px 12px}
.kode-activity-wecom-body{display:flex;flex-direction:column;gap:14px;min-width:0}
.kode-activity-wecom-detail-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;min-width:0}
.kode-activity-wecom-detail-head>div{min-width:0}
.kode-activity-wecom-eyebrow{font-size:11px;font-weight:650;letter-spacing:.02em;color:var(--dsw-alias-label-secondary)}
.kode-activity-wecom-detail-title{margin:4px 0 0;font-size:19px;line-height:1.3;font-weight:700;overflow-wrap:anywhere}
.kode-activity-wecom-detail-meta{margin:5px 0 0;font-size:12px;line-height:1.45;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-banner{display:flex;flex-direction:column;gap:3px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-left-width:3px;border-radius:8px;background:var(--dsw-alias-bg-module-platform,#181b19);font-size:12px;line-height:1.5}
.kode-activity-wecom-banner strong{font-size:12.5px;font-weight:650}
.kode-activity-wecom-banner span{color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-banner.is-warning{border-left-color:var(--dsw-alias-state-warning-primary,#f0b232);background:color-mix(in srgb,var(--dsw-alias-state-warning-primary,#f0b232) 7%,var(--dsw-alias-bg-module-platform,#181b19))}
.kode-activity-wecom-banner.is-info{border-left-color:var(--dsw-alias-state-business-primary,#3d6ff5)}
.kode-activity-wecom-banner.is-success{border-left-color:var(--dsw-alias-state-success-primary,#22c55e)}
.kode-activity-wecom-banner.is-neutral{border-left-color:var(--dsw-alias-border-l1,var(--dsw-alias-border-l))}
.kode-activity-wecom-banner.is-error{border-left-color:var(--dsw-alias-state-error-primary,#e06c75);background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 7%,var(--dsw-alias-bg-module-platform,#181b19))}
.kode-activity-wecom-section{display:flex;flex-direction:column;gap:7px;min-width:0}
.kode-activity-wecom-section>h3{margin:0;font-size:12px;font-weight:700;color:var(--dsw-alias-label-secondary)}
.kode-activity-wecom-section-head{display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap}
.kode-activity-wecom-summary{margin:0;font-size:12.5px;line-height:1.55;color:var(--dsw-alias-label-primary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-wecom-summary.is-detail{padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-base,#0d0f0e)}
.kode-activity-wecom-support{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-steps{margin:0;padding-inline-start:18px;display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.kode-activity-wecom-note-text{margin:0;font-size:12px;line-height:1.5;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-wecom-context{max-height:190px;overflow:auto;overscroll-behavior:contain;padding:9px 10px;border:1px solid var(--dsw-alias-border-l2,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-base,#0d0f0e);font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);white-space:pre-wrap;overflow-wrap:anywhere}
.kode-activity-wecom-textarea{box-sizing:border-box;width:100%;min-height:118px;max-height:260px;resize:vertical;padding:10px 11px;border:1px solid var(--dsw-alias-border-l1,var(--dsw-alias-border-l));border-radius:8px;background:var(--dsw-alias-bg-base,#0d0f0e);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:1.55;overflow-wrap:anywhere}
.kode-activity-wecom-textarea:disabled{opacity:.72;cursor:not-allowed}
.kode-activity-wecom-textarea:focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:1px}
.kode-activity-wecom-draft-foot{display:flex;flex-wrap:wrap;align-items:center;gap:4px 10px;font-size:11px;line-height:1.45;color:var(--dsw-alias-label-tertiary)}
.kode-activity-wecom-draft-meta{display:inline-flex;align-items:center;gap:6px;font-size:11px;color:var(--dsw-alias-label-caption,var(--dsw-alias-label-tertiary));font-variant-numeric:tabular-nums}
.kode-activity-wecom-save-state{font-weight:600;color:var(--dsw-alias-label-secondary)}
.kode-activity-wecom-save-state.is-error{color:var(--dsw-alias-state-error-primary,#e06c75)}
.kode-activity-wecom-save-state.is-dirty{color:var(--dsw-alias-state-warning-primary,#f0b232)}
.kode-activity-wecom-error{padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 34%,transparent);border-radius:8px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#e06c75) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.5;overflow-wrap:anywhere}
.kode-activity-wecom-link{align-self:flex-start;padding:2px 0;border:0;background:transparent;color:var(--dsw-alias-state-business-primary,#3d6ff5);font:inherit;font-size:12px;font-weight:600;cursor:pointer}
.kode-activity-wecom-link:hover{text-decoration:underline}
.kode-activity-wecom-foot-note{flex:1 1 240px;min-width:0;font-size:11px;line-height:1.4;color:var(--dsw-alias-label-tertiary)}
.kode-activity-wecom-foot-actions{display:inline-flex;align-items:center;flex-wrap:wrap;gap:8px;margin-inline-start:auto}
.kode-activity-wecom-foot-spacer{flex:1 1 auto}
.kode-activity-page :is(button,[role=button],textarea,input,select):focus-visible{outline:2px solid var(--dsw-focus-ring-color,#508aff);outline-offset:2px}
@media(max-width:720px){.kode-activity-page{padding:16px 14px 32px}.kode-activity-head{flex-direction:column}.kode-activity-tools{width:100%;justify-content:flex-end}.kode-activity-wecom-dialog.kode-activity-wecom-dialog,.kode-activity-task-dialog.kode-activity-task-dialog{width:100%;max-height:calc(100dvh - 24px)}.kode-activity-wecom-detail-head{flex-direction:column}.kode-activity-wecom-foot-note{flex-basis:100%}.kode-activity-wecom-foot-actions{width:100%;margin-inline-start:0;justify-content:flex-end}}
@media(prefers-reduced-motion:reduce){.kode-activity-page *{animation:none!important;transition:none!important}}
`
  document.head.append(style)
  ctx.effect(() => () => style.remove(), 'kode.activity-styles')
})()
